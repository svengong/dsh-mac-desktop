package com.deepseek.harness.android.ssh

import com.deepseek.harness.android.R
import com.deepseek.harness.android.net.HttpProbe
import org.json.JSONObject

/**
 * The remote `dsh web` service: adopt it when it is healthy, otherwise clear the
 * deck and launch a fresh one.
 *
 * Every command string below mirrors the desktop shell's remote protocol
 * (`connection.js` / `runtime-store.js`), because the remote side is the SAME
 * service. Where a step only exists to work around a shell quirk (zsh not
 * word-splitting, sentinel markers, the trailing newline in the state file) the
 * original reason is preserved — those bugs are easy to reintroduce.
 */
class RemoteService(private val shell: RemoteShell, private val homeExpression: String) {

    companion object {
        /** Mirrors connection.js PEER_WAIT_ATTEMPTS (6 tries). */
        private const val PEER_WAIT_ATTEMPTS = 6

        /** Mirrors connection.js PEER_WAIT_INTERVAL_MS (1s between tries). */
        private const val PEER_WAIT_INTERVAL_MS = 1000L

        internal fun probeCommand(port: Int): String =
            "response=\$(curl -sL --max-time 5 http://127.0.0.1:$port/ -w \"__DSH_HTTP_%{http_code}__\" 2>/dev/null) || exit 1; " +
                "case \"\$response\" in *${HttpProbe.BOOT_MARKER}*|" +
                "*\"${HttpProbe.LEGACY_AUTH_NOTICE}\"*__DSH_HTTP_401__|" +
                "*${HttpProbe.AUTH_QR_NOTICE}*${HttpProbe.AUTH_PAIRING_ELEMENT}*__DSH_HTTP_401__) echo 1 ;; *) echo 0 ;; esac"
    }

    data class State(val pid: Int, val port: Int, val version: String, val url: String)
    data class LaunchResult(val port: Int, val pid: Int, val url: String)

    fun statePath(): String = "${homeExpression}/desktop-web.state.json"
    private fun pidPath(): String = "${homeExpression}/desktop-web.pid"
    private fun portPath(): String = "${homeExpression}/desktop-web.port"
    private fun logPath(): String = "${homeExpression}/desktop-web.log"
    private fun runtimeDir(): String = "${homeExpression}/runtime"

    // ── state file ──────────────────────────────────────────────────────────

    /**
     * Read the service state record.
     *
     * The file is written by BOTH clients, and they format it differently: this
     * app writes ONE line, while the desktop shell writes pretty-printed JSON
     * (`JSON.stringify(state, null, 2)`). Scanning line by line for a `{`-prefixed
     * line therefore parsed our own output and REJECTED the desktop's — which
     * looked exactly like "no state file at all", so the connect fell through to
     * the rebuild path and (before that was fixed) killed the desktop's host.
     * Join the whole payload and parse THAT instead; it is valid for both.
     */
    suspend fun readState(): State? {
        val result = shell.run("cat ${statePath()} 2>/dev/null || echo __none__", timeoutMs = 15_000)
        val text = result.lines.joinToString("\n").trim()
        if (text.isEmpty() || text == "__none__") return null
        // Tolerate a banner or stray output around the record: take the outermost
        // JSON object rather than assuming the whole payload is one.
        val start = text.indexOf('{')
        val end = text.lastIndexOf('}')
        if (start < 0 || end <= start) return null
        return parseState(text.substring(start, end + 1))
    }

    private fun parseState(text: String): State? = runCatching {
        val o = JSONObject(text)
        val pid = o.getInt("pid")
        val port = o.getInt("port")
        val version = o.getString("version")
        if (port !in 1..65535) return null
        State(pid = pid, port = port, version = version, url = o.optString("url", ""))
    }.getOrNull()

    /**
     * Write the state file. The trailing newline is LOAD-BEARING: the remote
     * command is wrapped in sentinel markers and parsed per line, so a file
     * without one fuses the JSON with the END marker and every later read fails.
     */
    suspend fun writeState(state: State): Boolean {
        val json = "{\"pid\":${state.pid},\"port\":${state.port},\"version\":\"${Shell.safeVersion(state.version)}\",\"url\":\"${Shell.safeUrl(state.url)}\"}"
        val result = shell.run(
            "mkdir -p ${homeExpression} && printf '%s\\n' ${Shell.quote(json)} > ${statePath()} && cat ${statePath()}",
            timeoutMs = 15_000,
        )
        if (result.code != 0) return false
        return result.lines.any { it.trim() == json }
    }

    suspend fun removeState() {
        shell.run("rm -f ${pidPath()} ${statePath()} ${portPath()} 2>/dev/null || true", timeoutMs = 15_000)
    }

    // ── versions ────────────────────────────────────────────────────────────

    /** Version token of the active runtime (`manifest.json#current`), or "unknown". */
    suspend fun activeVersion(): String {
        val text = shell.run("cat ${runtimeDir()}/manifest.json 2>/dev/null || echo __none__", timeoutMs = 15_000)
            .lines.joinToString("").trim()
        val token = runCatching {
            val start = text.indexOf('{')
            val end = text.lastIndexOf('}')
            if (start < 0 || end <= start) "" else JSONObject(text.substring(start, end + 1)).optString("current", "")
        }.getOrDefault("")
        return token.ifBlank { "unknown" }
    }

    /** Whether a runtime with an executable CLI is actually present. */
    /**
     * Whether this app can actually START a host on that machine, or null when
     * it can.
     *
     * The shell resolves `node` differently from this app: a GUI launch inherits
     * a PATH that includes nvm/fnm/homebrew setup written in an INTERACTIVE
     * profile (~/.zshrc), while `ssh host 'cmd'` starts a non-interactive login
     * shell that only reads ~/.zprofile / ~/.profile. On macOS with nvm, node
     * exists for the desktop app and is invisible here — measured as
     * "exec: node: not found" in the service log, five retries deep.
     *
     * This is checked BEFORE any sweep, because a launch that cannot work must
     * not first clear the home: that is how connecting from a phone left the
     * desktop with no service at all.
     *
     * @returns a user-facing reason when node cannot be resolved, else null.
     */
    suspend fun checkToolchain(): String? {
        val probe = "${toolchainPrefix()} command -v node 2>/dev/null || echo __no_node__"
        val result = shell.run(probe, timeoutMs = 20_000)
        val found = result.lines.map { it.trim() }.firstOrNull { it.isNotEmpty() && it != "__no_node__" }
        if (found == null) {
            return "这台机器上的登录 shell 里找不到 node，无法启动 dsh web。" +
                "桌面端能启动是因为它继承了图形界面会话的 PATH。"
        }
        return null
    }

    suspend fun hasRuntime(): Boolean {
        val probe = "if [ -f ${runtimeDir()}/current/apps/cli/lib/bin.js ] || " +
            "[ -f ${runtimeDir()}/current/node_modules/@deepseek-ai/dsh/lib/bin.js ]; then echo bin-ok; else echo bin-missing; fi"
        return shell.run(probe, timeoutMs = 20_000).contains("bin-ok")
    }

    /**
     * Find a live `dsh web` over this home WITHOUT a state file.
     *
     * The state file is shared by every client (desktop shell, this app, a
     * terminal `dsh`) and each of them rewrites it. During a restart it can be
     * missing, half-written, or point at a process that has already exited —
     * and treating that as "nothing is running" is what let a phone connect
     * kill the desktop's host. Ask the operating system instead: enumerate the
     * listeners owned by a `node … bin.js web` process whose files live under
     * THIS home.
     *
     * Deliberately conservative: a host that cannot be identified as serving
     * this home is not returned, and no process is signalled.
     *
     * @returns the live host, or null when there is genuinely nothing to adopt.
     */
    suspend fun findLiveHost(): State? {
        // `ps` + `lsof` are the same tools the sweep relies on; a host that
        // denies them simply yields an empty answer and the caller falls back
        // to the old launch path. Never guess, never kill.
        val script = """
            command -v lsof >/dev/null 2>&1 || { echo __no_lsof__; exit 0; }
            ps ax -o pid=,command= 2>/dev/null \
              | grep -E 'bin\.js +web' | grep -v grep \
              | grep -E '^[[:space:]]*[0-9]+[[:space:]]+([^[:space:]]*/)?node([0-9.]*)?[[:space:]]' \
              | sed -E 's/^[[:space:]]*([0-9]+).*/\1/' \
              | while read p; do
                  uses=${'$'}(lsof -Fn -p ${'$'}p 2>/dev/null | grep -c "^n${'$'}{HOME}/\.dsh/")
                  case ${'$'}uses in 0) continue ;; esac
                  port=${'$'}(lsof -nP -a -p ${'$'}p -iTCP -sTCP:LISTEN 2>/dev/null \
                    | grep -oE '127\.0\.0\.1:[0-9]+' | sed -E 's/.*:([0-9]+)${'$'}/\1/' | head -1)
                  [ -n "${'$'}port" ] && echo "${'$'}p|${'$'}port"
                done
        """.trimIndent()
        val result = shell.run(script, timeoutMs = 30_000)
        if (result.lines.any { it.trim() == "__no_lsof__" }) return null
        val candidate = result.lines
            .map { it.trim() }
            .filter { it.contains('|') }
            .mapNotNull { line ->
                val pid = line.substringBefore('|').trim().toIntOrNull()
                val port = line.substringAfter('|').trim().toIntOrNull()
                if (pid != null && pid > 0 && port != null && port in 1..65535) pid to port else null
            }
            .firstOrNull { (_, port) -> runCatching { probePort(port) }.getOrDefault(false) }
            ?: return null
        // Carry the launch token across when the state file has one for THIS
        // port: without it the window lands on the harness's 401 notice
        // ("dsh web authentication required"). `readState()` may have been the
        // thing that failed, so re-read rather than assume.
        val recorded = runCatching { readState() }.getOrNull()
        val url = if (recorded != null && recorded.port == candidate.second) recorded.url else ""
        return State(
            pid = candidate.first,
            port = candidate.second,
            version = recorded?.version ?: "unknown",
            url = url,
        )
    }

    /** Guidance shown when a sweep-then-launch retry still could not start. */
    fun takeoverHint(): String =
        "若桌面端正在使用该服务，请先在桌面端断开，或改用「只建隧道」模式。"

    // ── probing ─────────────────────────────────────────────────────────────

    /**
     * Ask the REMOTE HOST whether the recorded port answers as dsh. Probing
     * through the tunnel would cost a full tunnel setup for a service that is
     * already dead, and would surface ssh's "Connection refused" instead of a
     * clean fall-through.
     *
     * `case` rather than `grep`: the login shell is zsh on many hosts, and a
     * pipeline's exit status is not something to depend on.
     */
    suspend fun probePort(port: Int): Boolean {
        if (port !in 1..65535) return false
        return shell.run(probeCommand(port), timeoutMs = 20_000).contains("1")
    }

    // ── lifecycle ───────────────────────────────────────────────────────────

    suspend fun pidAlive(pid: Int): Boolean {
        if (pid <= 0) return false
        return shell.run("kill -0 ${pid} 2>/dev/null && echo alive || echo dead", timeoutMs = 15_000)
            .lines.any { it.trim() == "alive" }
    }

    /**
     * What a sweep actually did. A bare count cannot distinguish "there was
     * nothing to kill" from "the scan is broken on this host", and those need
     * completely different reactions from a user.
     */
    data class SweepResult(
        val killed: Int,
        val candidates: Int,
        val scanAvailable: Boolean,
        val note: String? = null,
    )

    /**
     * Kill every `dsh web` host over THIS dsh home except [keepPid].
     *
     * `keepPid > 0` SPARES that pid: it is the host the state file names, i.e. the
     * one the caller is about to connect through. That turns this from "clear
     * everything" into "clear everything ELSE", which is what lets the adopt path
     * enforce one-host-per-home without dropping the service it just validated.
     *
     * Confined by `usesHome` so a colleague's instance on a shared box is never
     * touched, and restricted to processes whose command starts with `node` — a
     * `bash -c "… bin.js web …"` wrapper shares the command line but killing it
     * takes down a launcher, not a host.
     *
     * Scan and kill are ONE round trip: every remote command costs a full ssh
     * handshake, and a failed adopt attempt is the worst moment to spend four.
     *
     * Everything avoids word splitting on purpose. The remote login shell is zsh
     * on many hosts, where an unquoted `$list` expands to ONE argument, so
     * `for p in $list` would run once with the whole list and silently no-op.
     * Iteration always goes through `read` in a pipeline; only stdout crosses a
     * subshell boundary, which is all the report needs.
     */
    suspend fun sweepHosts(context: android.content.Context, keepPid: Int = 0, keepPids: List<Int> = emptyList()): SweepResult {
        val keeps = (keepPids + listOf(keepPid)).filter { it > 0 }.distinct()
        val result = shell.run(sweepScript(context, keeps), timeoutMs = 45_000)
        fun field(name: String): String? =
            result.lines.firstOrNull { it.trim().startsWith("$name=") }
                ?.trim()?.removePrefix("$name=")

        val psOk = field("PSOK") == "1"
        val lsofOk = field("LSOFOK") == "1"
        val candidates = field("CANDIDATES")?.toIntOrNull() ?: 0
        val alive = field("ALIVE")
            ?.split(Regex("\\s+"))
            ?.mapNotNull { it.toIntOrNull() }
            ?.filter { it > 0 }
            .orEmpty()
        val note = when {
            !psOk && !lsofOk -> "该主机上 ps 与 lsof 都不可用，无法发现多余实例"
            !psOk -> "该主机上 ps 不可用，无法发现多余实例"
            !lsofOk -> "该主机上 lsof 不可用，无法判断实例属于哪个 dsh home"
            else -> null
        }
        return SweepResult(alive.size, candidates, psOk && lsofOk, note)
    }

    /**
     * The sweep as one shell program, kept separate so the layering — probe
     * tools, scan, decide, signal, verify — stays readable.
     *
     * `ps` availability is proven by RUNNING it, not by `command -v`: a host can
     * have the binary yet deny it (restricted shells, sandboxes), and that is
     * exactly the case where a silent empty scan would lie.
     */
    /**
     * The sweep as one shell program, loaded from res/raw so no Kotlin string
     * escaping can mangle the shell quoting.
     *
     * `ps` availability is proven by RUNNING it, not by `command -v`: a host can
     * have the binary yet deny it (restricted shells, sandboxes), and that is
     * exactly the case where a silent empty scan would lie.
     */
    private fun sweepScript(context: android.content.Context, keepPids: List<Int>): String {
        val body = context.resources.openRawResource(R.raw.remote_sweep)
            .bufferedReader()
            .use { it.readText() }
        return body
            .replace("__HOME__", homeExpression)
            // Space-padded list, so the script can test membership with an exact
            // `" $pid "` match. An empty list means "spare none".
            .replace("__KEEP__", if (keepPids.isEmpty()) "" else " ${keepPids.joinToString(" ")} ")
    }

    /**
     * Wait for a PEER client to finish starting a service, then return its state.
     *
     * Two clients that both saw the recorded port die would otherwise race: each
     * concludes nothing is serving, sweeps every host over the dsh home, and
     * spawns its own — so each kills what the other just built and the pair
     * thrashes without ever connecting. Measured on a real host: without this,
     * BOTH clients spawn and two hosts end up sharing one dsh home and one
     * session store, fighting over the same ledger.
     *
     * A mutual-exclusion lock does NOT close this window, and is deliberately not
     * used. It re-reads the state on entry, which is right, but a peer that is
     * still waiting for its port has not written a state yet — so a locker still
     * sees nothing and still sweeps the peer's half-built host. Worse, a lock goes
     * stale only after its timeout and a client that dies between acquire and
     * release makes every other client wait until that timeout and then FAIL,
     * reintroducing the "reconnect does nothing" outage the desktop shell already
     * removed. Only waiting helps, because what is being waited for is the peer's
     * write.
     *
     * Following is safe by construction: only a host whose recorded version equals
     * ours is followed — the same condition the adopt path already requires.
     */
    suspend fun awaitPeerService(
        expectedVersion: String,
        attempts: Int = PEER_WAIT_ATTEMPTS,
        intervalMs: Long = PEER_WAIT_INTERVAL_MS,
    ): State? {
        repeat(attempts) {
            kotlinx.coroutines.delay(intervalMs)
            val fresh = runCatching { readState() }.getOrNull() ?: return@repeat
            if (fresh.version != expectedVersion) return@repeat
            if (fresh.port !in 1..65535) return@repeat
            if (!runCatching { probePort(fresh.port) }.getOrDefault(false)) return@repeat
            return fresh
        }
        return null
    }
    /**
     * Signal pids and wait for them to go: sample liveness, TERM, poll up to ~5s
     * for the task-board ledger to be released, then KILL stragglers.
     *
     * The pid list is interpolated LITERALLY and matched with `case`: zsh does
     * not word-split an unquoted variable, so `for p in $alive` runs once with
     * the whole list as one argument — the kill then no-ops while still
     * reporting success.
     */
    suspend fun killPids(pids: List<Int>): Int {
        val list = pids.filter { it > 0 }.joinToString(" ")
        if (list.isEmpty()) return 0
        fun killSnippet(signal: String) =
            "for p in ${list}; do case \" \$alive \" in *\" \$p \"*) ${signal} ;; esac; done"
        val kill = "alive=\"\"; for p in ${list}; do if kill -0 \$p 2>/dev/null; then alive=\"\$alive \$p\"; fi; done; " +
            "echo \"ALIVE\$alive\"; ${killSnippet("kill \$p 2>/dev/null")}; " +
            "for i in 1 2 3 4 5 6 7 8 9 10; do left=0; for p in ${list}; do " +
            "case \" \$alive \" in *\" \$p \"*) if kill -0 \$p 2>/dev/null; then left=1; fi ;; esac; done; " +
            "if [ \$left -eq 0 ]; then break; fi; sleep 0.5; done; " +
            "${killSnippet("kill -9 \$p 2>/dev/null")}; sleep 0.5"
        val result = shell.run(kill, timeoutMs = 30_000)
        val reported = result.lines.firstOrNull { it.trim().startsWith("ALIVE") }
            ?.trim()?.removePrefix("ALIVE")?.trim().orEmpty()
        return reported.split(Regex("\\s+")).mapNotNull { it.toIntOrNull() }.count { it > 0 }
    }

    /**
     * Start `dsh web` detached with `--port 0` and read back the announced port.
     *
     * `\$\$` plus `exec`: the pid file must record the REAL node process, so the
     * launch shell writes its own pid and is then replaced by node in place.
     * Writing `\$!` instead records the `setsid` wrapper, which exits
     * immediately on most Linux setups — the wait loop below then declares a
     * healthy service dead.
     *
     * No `--no-open`: on the remote the harness sees SSH_CONNECTION and skips
     * the browser handoff by itself, and passing the flag would abort an older
     * runtime with "unknown option".
     */
    suspend fun launch(): LaunchResult {
        val version = activeVersion()
        val runNode = "export DSH_HOME=${homeValue()}; cd ${runtimeDir()}/current && " +
            "BIN=apps/cli/lib/bin.js; [ -f \"\$BIN\" ] || BIN=node_modules/@deepseek-ai/dsh/lib/bin.js; " +
            "echo \$\$ > ${pidPath()}; exec node \"\$BIN\" web --port 0 > ${portPath()} 2>> ${logPath()} < /dev/null"
        val startCommand = "if command -v setsid >/dev/null 2>&1; then " +
            "setsid sh -c ${Shell.quote(runNode)} </dev/null >/dev/null 2>&1 & " +
            "else nohup sh -c ${Shell.quote(runNode)} >/dev/null 2>&1 </dev/null & fi"
        val start = shell.run(
            "${toolchainPrefix()} mkdir -p ${homeExpression}; rm -f ${portPath()} ${pidPath()}; ${startCommand}",
            timeoutMs = 30_000,
        )
        if (start.code != 0) throw IllegalStateException("远程服务启动失败：" + start.lines.joinToString("\n"))

        // Crash detection only fires once the pid file EXISTS (the service has
        // already exec'd node) AND that pid is dead, so a launcher that exits
        // early can never be mistaken for a crashed service.
        val wait = "for i in \$(seq 1 150); do " +
            "line=\$(head -1 ${portPath()} 2>/dev/null | tr -d '\\r'); " +
            "case \"\$line\" in \"dsh web: \"*) echo \"\$line\"; exit 0 ;; esac; " +
            "pid=\$(cat ${pidPath()} 2>/dev/null || true); " +
            "if [ -n \"\$pid\" ] && ! kill -0 \"\$pid\" 2>/dev/null; then echo service-exited; " +
            "tail -n 20 ${logPath()} 2>/dev/null; exit 1; fi; sleep 0.2; done; echo port-timeout; exit 1"
        val waitResult = shell.run(wait, timeoutMs = 60_000)
        val announced = waitResult.lines.firstNotNullOfOrNull { parseAnnounced(it) }
            ?: throw IllegalStateException("远程服务未报告监听端口：" + waitResult.lines.takeLast(6).joinToString("\n"))
        val pid = shell.run("cat ${pidPath()} 2>/dev/null || echo 0", timeoutMs = 15_000)
            .first().toIntOrNull() ?: 0
        if (pid <= 0) throw IllegalStateException("远程服务 pid 读取失败。")
        writeState(State(pid = pid, port = announced.first, version = version, url = announced.second))
        return LaunchResult(port = announced.first, pid = pid, url = announced.second)
    }

    /** `dsh web: http://127.0.0.1:<port>/?token=…` → (port, url). */
    private fun parseAnnounced(line: String): Pair<Int, String>? {
        val match = Regex("^dsh web:\\s+(https?://\\S+)").find(line.trim()) ?: return null
        val url = match.groupValues[1]
        val port = runCatching { java.net.URI(url).port }.getOrNull() ?: return null
        if (port !in 1..65535) return null
        return port to url
    }

    /**
     * The harness home as a shell expression. `dsh` resolves its own home from
     * \`$DSH_HOME\`, falling back to \`$HOME/.dsh\`; the launcher exports it so a
     * custom home (a shared build box, a per-project harness) is honoured by the
     * service as well as by this client.
     */
    private fun homeValue(): String = homeExpression

    /**
     * PATH prefix for the portable toolchain, plus the usual places a menu-bar
     * or Dock app would have but a non-interactive ssh shell does not.
     *
     * `~/.dsh-tools` is what the DESKTOP shell provisions on a Linux box. It is
     * absent on macOS, where node normally comes from nvm/fnm/homebrew — and
     * those export their PATH from an INTERACTIVE profile that `ssh host cmd`
     * never reads. Prepending the conventional install locations is what makes
     * a macOS host reachable from this app without asking the user to rewrite
     * their shell profile; every path that does not exist is simply a dead PATH
     * entry.
     */
    private fun toolchainPrefix(): String =
        "export DSH_LEFTHOOK_ALLOW_HOOKS_PATH_OVERRIDE=1; " +
            // nvm has no `current` symlink: it uses one versioned directory per
            // installed node, so the newest one has to be picked at run time.
            // `sort -V` orders 24.22.1 above 9.11.2; the version-string sort
            // (not `ls -t`) is what keeps a stale build directory from winning.
            "nvmbin=\"\$(ls -1d \"\$HOME\"/.nvm/versions/node/*/bin 2>/dev/null | sort -V | tail -1)\"; " +
            "export PATH=\"\$HOME\"/.dsh-tools/node/bin:\"\$HOME\"/.dsh-tools/node_modules/.bin:" +
            "\"\$nvmbin\":\"\$HOME\"/.volta/bin:\"\$HOME\"/.local/bin:" +
            "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:\"\$PATH\";"
}
