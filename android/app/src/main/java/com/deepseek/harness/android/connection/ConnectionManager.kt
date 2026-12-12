package com.deepseek.harness.android.connection

import com.deepseek.harness.android.data.AuthKey
import com.deepseek.harness.android.data.ConnectionMode
import com.deepseek.harness.android.data.Device
import com.deepseek.harness.android.data.DeviceStore
import com.deepseek.harness.android.net.HttpProbe
import com.deepseek.harness.android.ssh.LocalNet
import com.deepseek.harness.android.ssh.RemoteService
import com.deepseek.harness.android.ssh.RemoteShell
import com.deepseek.harness.android.ssh.Shell
import com.deepseek.harness.android.ssh.SshConnector
import com.jcraft.jsch.Session
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

/**
 * Owns one device connection: SSH session, port forward, the remote service it
 * adopts or launches, and the health watchdog.
 *
 * Two behavioural rules are inherited from the desktop shell because they are
 * what makes a reconnect invisible to the user:
 *
 * 1. **Adopt before launching.** A healthy service whose version matches the
 *    active runtime is reused. Launching unconditionally would churn the remote
 *    and invalidate every launch token, so every reconnect would open an
 *    unauthenticated page.
 * 2. **Republish after restart.** A restarted service is started with
 *    `--port 0`, so it comes back on a NEW port; the ready state must carry the
 *    new URL, or a window would sit on a dead endpoint forever.
 */
class ConnectionManager(
    private val scope: CoroutineScope,
    private val store: DeviceStore,
    /** Only used to read res/raw assets (the remote sweep script). */
    private val context: android.content.Context,
) {
    private val _state = MutableStateFlow<ConnectionState>(ConnectionState.Idle)
    val state: StateFlow<ConnectionState> = _state.asStateFlow()

    val log = LogRing()

    @Volatile private var session: Session? = null
    @Volatile private var localPort: Int = 0

    /** Bumped on every connect/stop; stale callbacks compare against it. */
    @Volatile private var epoch: Int = 0
    private var healthJob: Job? = null
    private var connectJob: Job? = null

    private fun emit(text: String) = log.add(text)

    /** Selecting the live terminal just reveals its existing page. */
    fun open(target: Device) {
        if (!_state.value.canReuseFor(target.id)) connect(target)
    }

    fun connect(target: Device) {
        disconnect(silent = true)
        epoch += 1
        val myEpoch = epoch
        _state.value = ConnectionState.Connecting(target.id, "正在连接…")
        // Dispatchers.IO is load-bearing: this body opens sockets (the TCP probe
        // that waits for the forward, and the HTTP probes). On the Main dispatcher
        // Android throws NetworkOnMainThreadException, the probe swallows it as
        // "not up", and every tunnel looks like it timed out even though JSch had
        // already bound the local port.
        connectJob = scope.launch(Dispatchers.IO) {
            try {
                when (target.mode) {
                    ConnectionMode.SSH -> connectSsh(target, myEpoch)
                    ConnectionMode.URL -> connectUrl(target, myEpoch)
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                if (epoch != myEpoch) return@launch
                teardownQuietly()
                val message = error.message ?: error.toString()
                emit("连接失败：$message")
                val hint = (error as? ConnectionFailure)?.hint ?: hintFor(error)
                _state.value = ConnectionState.Failed(message, hint)
            }
        }
    }

    fun disconnect(silent: Boolean = false) {
        epoch += 1
        healthJob?.cancel()
        healthJob = null
        connectJob?.cancel()
        connectJob = null
        teardownQuietly()
        if (!silent) {
            emit("已断开")
            _state.value = ConnectionState.Stopped
        }
    }

    private fun teardownQuietly() {
        runCatching { session?.disconnect() }
        session = null
        localPort = 0
    }

    // ── ssh mode ────────────────────────────────────────────────────────────

    private suspend fun connectSsh(target: Device, myEpoch: Int) {
        _state.value = ConnectionState.Connecting(target.id, "正在建立 SSH 连接…")
        emit("连接 SSH ${target.displayTarget()} …")

        val keys = store.authKeys.value.filter { it.id == target.authKeyId }
            .ifEmpty { store.authKeys.value }
        val connector = SshConnector { key: AuthKey ->
            store.keyMaterial(key.id)?.let { bytes -> bytes to store.keyPassphrase(key.id) }
        }
        val (newSession, shell) = connector.connect(
            SshConnector.Options(
                host = target.host,
                port = target.port,
                user = target.user,
                keys = keys,
            )
        )
        if (epoch != myEpoch) {
            runCatching { newSession.disconnect() }
            return
        }
        session = newSession
        emit("SSH 已连接（登录 shell：${shell.loginShell}）")

        if (!target.manageService) {
            // Tunnel-only: the user runs the service themselves. Probe before
            // spending a forward on it so a dead recorded port fails as a
            // stated error instead of a tunnel that answers nothing.
            _state.value = ConnectionState.Connecting(target.id, "正在探测已有服务…")
            val unattended = RemoteService(shell, homeFor(target))
            val state = unattended.readState()
                ?: throw IllegalStateException("远端没有可复用的服务，且已关闭「托管服务」。请先在桌面端启动，或重新开启托管。")
            if (!unattended.probePort(state.port)) {
                throw IllegalStateException("远端记录的服务（端口 ${state.port}）没有响应，且已关闭「托管服务」。请先在桌面端启动，或重新开启托管。")
            }
            // A refused token is reported, not answered with a restart: the host
            // belongs to whoever started it (usually the desktop shell) and may
            // be serving other clients right now.
            val verdict = openTunnel(target, shell, state.port, state.url, myEpoch)
            if (verdict == false) {
                emit("启动令牌已失效；不重启服务，已改用裸地址（若显示认证页请在桌面端重新打开 dsh web 的 URL）。")
            }
            return
        }

        val service = RemoteService(shell, homeFor(target))
        _state.value = ConnectionState.Connecting(target.id, "正在检查远端运行时…")
        if (!service.hasRuntime()) {
            throw IllegalStateException("远端缺少 DSH 运行时（~/.dsh/runtime/current）。请先用桌面端连接一次以完成安装。")
        }
        val activeVersion = service.activeVersion()
        emit("远端运行时版本：$activeVersion")

        // Adopt ANY live service over this home: the recorded version is a
        // LABEL, not a gate.
        //
        // Requiring `existing.version == activeVersion` here is what made this
        // client kick the desktop off. A version mismatch fell through to the
        // clear-everything sweep, which killed the host the desktop window was
        // rendering and started a replacement on a new port with a new launch
        // token. One host per home stays the invariant; only a connect that
        // found NOTHING serving may rebuild it (see docs/android-parity.md #15).
        _state.value = ConnectionState.Connecting(target.id, "正在检查已有服务…")
        val existing = service.readState()
        if (existing != null && service.probePort(existing.port)) {
            _state.value = ConnectionState.Connecting(target.id, "正在复用已有服务…")
            val verdict = openTunnel(target, shell, existing.port, existing.url, myEpoch)
            emit("复用远端 dsh web（端口 ${existing.port}，版本 ${existing.version}）")
            if (existing.version != activeVersion) {
                emit("提示：该服务版本与本机运行时不一致，直接复用、不重启（升级请在桌面端执行）。")
            }
            if (verdict == false) {
                // The token was minted by a previous process. The host is alive
                // and may be serving other clients, so say so instead of
                // restarting it; the browser may still hold a valid cookie.
                emit("启动令牌已失效；不重启服务，已改用裸地址（若显示认证页请在桌面端重新打开 dsh web 的 URL）。")
            }
            reapStrays(target, service, existing.pid)
            return
        } else if (existing != null) {
            emit("远端服务已退出（端口 ${existing.port}），自动重启…")
        } else {
            // No state file at all. That is NOT proof that nothing is running:
            // the desktop shell keeps its own record, and this file is rewritten
            // by every client, so a half-written or partially-cleared one is
            // normal during a restart. Look for a live host by PORT before
            // concluding the home is empty — otherwise the only way forward is
            // to kill everything and start over, which is how a phone connect
            // used to take down the desktop.
            emit("未找到服务记录，正在探测本机是否有运行中的实例…")
            val found = service.findLiveHost()
            if (found != null) {
                emit("发现运行中的 dsh web（端口 ${found.port}），直接复用…")
                val verdict = openTunnel(target, shell, found.port, found.url, myEpoch)
                if (verdict == false) {
                    emit("启动令牌已失效；不重启服务，已改用裸地址。")
                }
                reapStrays(target, service, found.pid)
                return
            }
        }

        // Nobody is serving. Before spawning, give a PEER client a few seconds to
        // finish what it may have just started: two clients arriving here at the
        // same time would both sweep each other's half-built host and end up with
        // two hosts over one dsh home and one session store. Waiting for the peer
        // to publish is the only thing that closes that window — see
        // RemoteService.awaitPeerService for why a lock does not.
        _state.value = ConnectionState.Connecting(target.id, "正在确认其他终端是否在启动…")
        val peer = service.awaitPeerService(activeVersion)
        if (peer != null) {
            emit("跟随其他终端已启动的远端 dsh web（端口 ${peer.port}）")
            val verdict = openTunnel(target, shell, peer.port, peer.url, myEpoch)
            if (verdict == false) {
                emit("对端令牌已失效；不重启服务，已改用裸地址。")
            }
            reapStrays(target, service, peer.pid)
            return
        }

        // Before touching anything: can this client even STRAT a host here?
        //
        // Measured on macOS: the desktop shell starts its service from a GUI
        // process whose PATH includes nvm; this app starts it from an SSH
        // non-interactive login shell, which does NOT read ~/.zshrc, so
        // `exec node` fails with "node: not found" and the launch dies. The
        // old order (sweep-then-launch) meant that failure left the home with
        // NO host at all — the desktop window went dead — after the sweep had
        // already killed everything it could see.
        //
        // Checking first turns "my launch cannot work" into a stated error
        // instead of collateral damage on somebody else's running service.
        val toolchainProblem = service.checkToolchain()
        if (toolchainProblem != null) {
            throw ConnectionFailure(
                toolchainProblem,
                "在桌面端「设置 → 高级」里把 node 路径填成绝对路径，或在该账号的 ~/.zprofile 里导出 PATH；" +
                    "也可以改用「只建隧道」模式，由桌面端负责启动服务。",
            )
        }

        // Do NOT sweep before launching.
        //
        // This used to run `sweepHosts(keepPid = 0)` — kill every host over the
        // home — and only then start one. Measured consequence on a Mac that
        // the desktop shell was actively serving: the phone saw no usable
        // state, killed the desktop's host, started its own, and the desktop
        // window died. The log said only "清理残留远端 dsh web (1 个)".
        //
        // The sweep existed for one real case: a wedged host that still holds
        // the task-board ledger crash-loops every spawn. That is exactly what
        // `launch()` reports as a failure, so it is handled AFTER the attempt,
        // below. Killing first optimises the rare wedged case at the expense of
        // the common one — and the common one is another client's live window.
        _state.value = ConnectionState.Connecting(target.id, "正在启动远端服务…")
        val launched = try {
            service.launch()
        } catch (error: Exception) {
            // The only place a sweep is warranted: a host we could not reach is
            // still holding the ledger. Sweeping here is safe because nothing
            // is answering — we just failed to start against it.
            val note = service.takeoverHint()
            emit("启动失败（${error.message ?: error}），清理残留实例后重试…")
            val swept = service.sweepHosts(context, keepPid = 0)
            reportSweep(swept, prefix = "清理残留远端 dsh web")
            if (swept.killed > 0) delay(2000)
            try {
                service.launch()
            } catch (retry: Exception) {
                throw ConnectionFailure(
                    "清理后仍无法启动远端 dsh web：${retry.message ?: retry}",
                    note,
                )
            }
        }
        emit("远端 dsh web 已监听端口 ${launched.port}")
        if (epoch != myEpoch) return
        openTunnel(target, shell, launched.port, launched.url, myEpoch)
        // Sweep AFTER a successful launch too: if a peer lost the race it may have
        // left a host behind, and this is the last point in the connect that can
        // still evict it. keepPid protects the one we just started.
        reapStrays(target, service, launched.pid)
    }

    /**
     * Evict hosts that share our dsh home but are NOT the one the state file
     * names, and say so when the host cannot be scanned at all.
     *
     * This is the only place a stray can be removed on the healthy path, because
     * the adopt fast path returns before the clear-everything sweep is ever
     * reached. `keepPid` is the state file's pid, so two clients sweeping at the
     * same time agree on who to spare and cannot ping-pong.
     */
    private suspend fun reapStrays(target: Device, service: RemoteService, keepPid: Int) {
        if (keepPid <= 0) return
        val result = runCatching { service.sweepHosts(context, keepPid) }.getOrNull() ?: return
        reportSweep(result, prefix = "清理多余远端 dsh web")
    }

    /**
     * Surface what a sweep did — including "the scan itself is unavailable".
     *
     * A sweep that silently finds nothing is indistinguishable from a sweep that
     * cannot look, and treating the second as success is how two hosts sharing
     * one session store stay invisible until something corrupts.
     */
    private fun reportSweep(result: RemoteService.SweepResult, prefix: String) {
        when {
            result.killed > 0 -> emit("$prefix（${result.killed} 个）")
            result.note != null -> emit("跳过清理：${result.note}")
            result.candidates > 1 -> emit("检测到 ${result.candidates} 个实例，但未能清理")
        }
    }
    /**
     * Open the local forward and declare ready.
     *
     * Returns the token verdict when a token URL was supplied (true accepted /
     * false rejected / null unknown), or null when there was no token to judge.
     */
    private suspend fun openTunnel(
        target: Device,
        shell: RemoteShell,
        remotePort: Int,
        announcedUrl: String,
        myEpoch: Int,
    ): Boolean? {
        _state.value = ConnectionState.Connecting(target.id, "正在建立本地转发…")
        val active = session ?: throw IllegalStateException("SSH 会话已断开，无法建立转发。")
        // Ask JSch to bind a free loopback port itself and report which one it
        // got. Probing for a free port and then binding it is a race, and the
        // fixed (host, lport, rhost, rport) overload fails outright when that
        // port was taken in between.
        val port = active.setPortForwardingL("127.0.0.1", 0, "127.0.0.1", remotePort)
        localPort = port
        emit("隧道 127.0.0.1:$port → ${target.host}:$remotePort")
        if (!LocalNet.awaitTcp(port, timeoutMs = 15_000)) {
            throw IllegalStateException("隧道建立超时（本地端口 $port 未就绪）。请检查 SSH 配置后重试。")
        }
        val bareUrl = "http://127.0.0.1:$port/"
        val probe = HttpProbe.probe(bareUrl)
        if (epoch != myEpoch) return null
        if (!probe.up) {
            throw IllegalStateException("隧道已建立，但本地端口没有响应。")
        }
        if (!probe.isDsh) {
            throw IllegalStateException("隧道已建立，但该端口响应的不是 DeepSeek Harness。")
        }
        val launchUrl = HttpProbe.rehostUrl(announcedUrl, port)
        val verdict = if (launchUrl.isNotBlank()) HttpProbe.tokenAccepted(launchUrl) else null
        if (epoch != myEpoch) return verdict
        _state.value = ConnectionState.Ready(
            deviceId = target.id,
            url = if (verdict == false) bareUrl else launchUrl.ifBlank { bareUrl },
            localPort = port,
            remotePort = remotePort,
            detail = "已连接（${target.name}，隧道转发）",
        )
        startHealthMonitor(target, myEpoch)
        return verdict
    }

    // ── url mode ────────────────────────────────────────────────────────────

    private suspend fun connectUrl(target: Device, myEpoch: Int) {
        val url = target.url.trim().let { if (it.endsWith("/")) it else "$it/" }
        val probe = HttpProbe.probe(url)
        if (!probe.isDsh) {
            if (probe.up) {
                throw ConnectionFailure(
                    "该地址有响应，但它不是 DeepSeek Harness。",
                    "确认地址指向 harness 的根路径，而不是反向代理的登录页或另一个服务。",
                )
            }
            // A `dsh web` started without --host binds 127.0.0.1 only, so a LAN or
            // tailnet address answers nothing at all. Saying "check the network"
            // sends people to the wrong place; the common cause is the bind address.
            throw ConnectionFailure(
                "无法连接到 ${target.url}。",
                "该端口没有响应。若地址是另一台机器的局域网 IP，注意 dsh web 默认只监听" +
                    " 127.0.0.1：需要在远端用 --host 0.0.0.0 启动，或先建 SSH 隧道；" +
                    "也可以改用 SSH 模式由本应用自动完成隧道。",
            )
        }
        if (epoch != myEpoch) return
        emit("已连接 ${target.url}")
        _state.value = ConnectionState.Ready(
            deviceId = target.id,
            url = url,
            localPort = 0,
            remotePort = null,
            detail = "已连接（${target.name}）",
        )
    }

    // ── health ──────────────────────────────────────────────────────────────

    /**
     * Poll the service while ready, and reconnect after two consecutive
     * failures.
     *
     * There is no close event to listen to on the remote side (the service is
     * detached on purpose so it survives a dropped connection), so this is the
     * only way to notice an in-place restart — exactly the case where the port
     * changes and the WebView would otherwise sit on a dead endpoint.
     */
    private fun startHealthMonitor(target: Device, myEpoch: Int) {
        healthJob?.cancel()
        healthJob = scope.launch(Dispatchers.IO) {
            var failures = 0
            while (isActive && epoch == myEpoch) {
                delay(HEALTH_INTERVAL_MS)
                if (epoch != myEpoch) return@launch
                val ready = _state.value as? ConnectionState.Ready ?: return@launch
                // The unauthenticated login page is enough to prove the host
                // is alive. Health checks should leave the launch token to the
                // WebView instead of exchanging it for another cookie.
                val probe = HttpProbe.probe("http://127.0.0.1:${ready.localPort}/", timeoutMs = 3000)
                if (!isActive || epoch != myEpoch) return@launch
                if (probe.isDsh) {
                    failures = 0
                } else {
                    failures += 1
                    emit("健康检查失败（$failures/$HEALTH_FAILURE_THRESHOLD）")
                    if (failures >= HEALTH_FAILURE_THRESHOLD) {
                        emit("服务不可用，正在自动重连…")
                        connect(target)
                        return@launch
                    }
                }
            }
        }
    }

    // ── helpers ─────────────────────────────────────────────────────────────

    private fun homeFor(target: Device): String = Shell.expandDshHome(target.remoteDshHome)

    private fun hintFor(error: Exception): String? {
        val message = (error.message ?: "").lowercase()
        return when {
            "auth" in message || "userauth" in message ->
                "认证失败：确认已导入对应私钥，且远端 ~/.ssh/authorized_keys 中包含该公钥。"
            "timeout" in message || "timed out" in message ->
                "连接超时：确认手机与主机网络可达，或已连接 VPN。"
            "hostkey" in message || "host key" in message ->
                "主机密钥校验失败。若非预期，请勿继续连接。"
            else -> null
        }
    }

    companion object {
        const val PREFERRED_LOCAL_PORT = 3080
        const val HEALTH_INTERVAL_MS = 4000L
        const val HEALTH_FAILURE_THRESHOLD = 2
    }
}
