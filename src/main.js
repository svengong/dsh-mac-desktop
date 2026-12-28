'use strict'

/**
 * dsh-mac-desktop — main process.
 *
 * The shell owns exactly three stable contracts with the product:
 * the fixed URL `http://127.0.0.1:<port>`, the `apps/cli/lib/bin.js web`
 * server entry, and the repo's git/pnpm toolchain. Product upgrades never
 * change the shell: after an update it only reloads the same URL.
 *
 * Multi-window model (VS Code style):
 *
 * - one BrowserWindow is one workspace; new windows start on the local device
 * - each workspace points at one device session (`local`, or `ssh:<host>`)
 * - sessions are shared by windows targeting the same device, so two local
 *   windows are tabs over one local backend, while windows on different
 *   devices run independent tunnels/services
 * - connection settings and update-manager state are scoped to the active
 *   workspace; the menu/tray read the focused window's session
 */

const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')
const {
  app, BrowserWindow, Menu, shell, dialog, clipboard, Notification, WebContentsView, ipcMain, nativeTheme,
} = require('electron')

const {
  SettingsStore, normalizeSettings, deviceKeyOf, DEV_DEFAULT_DSH_HOME, DEFAULT_DSH_HOME, DEFAULT_THEME, normalizeTheme, THEME_APPEARANCE,
  hasDevice,
} = require('./settings')
const { mergeUpdates } = require('./device-merge')
const { terminalLabel } = require('./labels')
const { resolveTools } = require('./tools')
const { runCommand, killActiveChildren, cancelOwnedChildren, spawnDetached } = require('./runner')
const { sshCommandArgs, parseTarget, listSshHosts, isSshConfigAlias } = require('./ssh')
const { probeRemoteDsh, usesExistingDsh, validPath, EXTERNAL_UPDATE_HINT } = require('./remote-dsh')
const { ConnectionManager } = require('./connection')
const runtimeStore = require('./runtime-store')
const { Updater } = require('./update')
const { resolveArtifactNodeRange } = require('./artifact')
const { runtimeNodeEngine } = require('./runtime-layout')
const { UpdateManager } = require('./update-manager')
const { SetupDialog, registerDialogIpc } = require('./dialogs')
const { pickDirectory } = require('./picker')
const { buildMenu } = require('./menu')
const { createTray } = require('./tray')
const { presentWindow, focusViewInKeyWindow } = require('./windows')
const {
  IS_MAC, IS_WINDOWS, isPidAlive, killTree, platformName,
} = require('./platform')
const { WindowManager } = require('./window-manager')
const { isExternalUrl, isBlockedSubFrameUrl, isBrowserSafeUrl } = require('./external-open')
const { BOOT_FAILURE_PROBE, shouldReloadAfterBootFailure } = require('./boot-watch')

const BUILD_DIR = path.join(__dirname, '..', 'build')
// Single source of truth: the shell version always follows package.json (and
// therefore the bundled Info.plist CFBundleShortVersionString). Never hardcode.
const SHELL_VERSION = require('../package.json').version
// There is deliberately NO harness-version ceiling in this shell any more. The
// one that used to live here was wrong in both directions:
//
//  - It was pinned to 0.2.0 in 2026-08 and never updated while the harness moved
//    through 0.2.1 and 0.2.2-alpha.2 — so it flagged installations that work.
//  - It could not even be READ for months (the version lookup pointed at a
//    source checkout that no longer exists on artifact installs), so it was
//    silently dead. The one time it finally spoke, it was wrong.
//
// A curated ceiling assumes somebody keeps it in sync with a fast-moving
// harness, and that assumption already failed once. The shell's real
// compatibility surface — bin path, boot marker, state file, runtime layout —
// is exercised on every connect by the connect/restart/update paths themselves:
// if the harness breaks one of them, that surfaces as a concrete error with a
// log line, not as a guess derived from a version number.
/**
 * Identity tag of the connect-failure banner.
 *
 * Every progress banner shares one slot (`workspace.progress`), so a later
 * status transition has to be able to tell a failed CONNECT — a UI artefact of
 * a finished attempt, stale the moment the service answers — apart from a
 * genuinely blocking task (an init build, an artifact update). Tagging the
 * banner at the source is what lets `onSessionStatus` clear exactly this one.
 */
const CONNECT_FAILED_BANNER = 'connect-failed'
const DOCK_ICON = path.join(BUILD_DIR, 'icon.png')
const DOCK_ICON_PRESSED = path.join(BUILD_DIR, 'iconPressed.png')
const DOCK_PRESS_MS = 150
const SHELL_HTML = path.join(__dirname, 'ui', 'shell.html')
const SHELL_PRELOAD = path.join(__dirname, 'shell-preload.js')
/**
 * Preload of the harness view. It exposes exactly one thing — the
 * `__DSH_DIRECTORY_PICKER__` bridge — because the harness's native
 * directory-picker client row uses that global when present and otherwise
 * opens a Host-side panel that is not the frontmost app (first click eaten).
 */
const HARNESS_PRELOAD = path.join(__dirname, 'harness-preload.js')

/**
 * Height of the shell's own title/toolbar strip, in logical pixels.
 *
 * Kept deliberately short: this strip is window chrome, not content, so every
 * pixel it takes comes off the harness below. 42px is the narrowest height
 * that still centres a 22px control with breathing room and leaves the native
 * traffic lights (which keep their default inset) uncrowded. The CSS copy of
 * this number (`--shell-frame-height` in ui/shell.css) must stay in step; both
 * sides carry a comment, and this one is the source of truth.
 */
const SHELL_FRAME_HEIGHT = 42

/**
 * Keep development launches from touching the packaged app's settings/logs.
 * `electron .` and `npm start` use `~/.dsh-dev` as the Electron userData
 * directory (the same home the local service already uses for its own DSH
 * state), so a shell under development can never overwrite the installed
 * DeepSeek Harness app's userData (`~/Library/Application Support/DeepSeek
 * Harness` on macOS, `%APPDATA%\DeepSeek Harness` on Windows) or the user's
 * real `~/.dsh`. The directory is created on demand.
 * Packaged builds keep Electron's default unless DSH_DESKTOP_USER_DATA is set.
 */
function configureUserData() {
  const override = process.env.DSH_DESKTOP_USER_DATA
  if (typeof override === 'string' && override.trim() !== '') {
    const expanded = override.trim().startsWith('~/')
      ? path.join(os.homedir(), override.trim().slice(2))
      : override.trim()
    app.setPath('userData', expanded)
    return
  }
  if (!app.isPackaged) {
    // Development convention: always use `~/.dsh-dev` (create it on demand)
    // so the dev shell never collides with the user's `~/.dsh` or the
    // installed app's `~/Library/Application Support/DeepSeek Harness`.
    const devHome = path.join(os.homedir(), DEV_DEFAULT_DSH_HOME.replace(/^~\//, ''))
    fs.mkdirSync(devHome, { recursive: true })
    app.setPath('userData', devHome)
  }
}

configureUserData()
app.setName('DeepSeek Harness')

let settingsStore = null
let settingsDocument = null
let trayController = null
let windowManager = null
let quitting = false
let sessionLogFile = ''
let nextWorkspaceId = 1
let dockPressTimer = null
const workspaces = new Map()
const sessions = new Map()

/**
 * Append one line to the session log file (one file per app launch, under
 * userData/logs). The progress window's 复制日志/显示日志文件 buttons read
 * this file, so nothing that happened is ever trapped in an uncopyable window.
 */
function logSink(line) {
  const stamped = `[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] ${line}`
  if (sessionLogFile !== '') {
    try {
      fs.appendFileSync(sessionLogFile, `${stamped}\n`)
    } catch {
      // Logging is best-effort; a full disk must not break the connection flow.
    }
  }
  return stamped
}

/**
 * Give the Dock icon a brief pressed look. macOS exposes no pressed-state
 * event or styling for a Dock tile, so the shell swaps to the dimmed
 * `iconPressed.png` variant for one short interval and then restores the
 * normal icon; Electron only reports activation after the click, which is the
 * closest available signal to a Dock mouse-down.
 */
function flashDockIconPress(dock = app.dock, delayMs = DOCK_PRESS_MS) {
  // Windows/Linux have no Dock tile: `app.activate` (the only caller) does not
  // fire there, but a defensive guard keeps every entry point harmless.
  if (dock === undefined || dock === null) return
  const setDockIcon = iconPath => {
    try {
      dock.setIcon(iconPath)
    } catch {
      // The dock icon is cosmetic; a missing variant must not break activation.
    }
  }
  if (dockPressTimer !== null) clearTimeout(dockPressTimer)
  setDockIcon(DOCK_ICON_PRESSED)
  dockPressTimer = setTimeout(() => {
    dockPressTimer = null
    setDockIcon(DOCK_ICON)
  }, delayMs)
}

// ── device settings / sessions ──────────────────────────────────────────────

/** Normalize the persisted clean document into an in-memory document. */
function cleanDocument(normalized) {
  return {
    activeDeviceId: normalized.activeDeviceId,
    devices: normalized.devices,
    toolPaths: normalized.toolPaths,
    theme: normalizeTheme(normalized.theme),
  }
}

/** Persist a clean document and update the in-memory copy. */
function persistDocument(document) {
  // Merge onto the current in-memory document so a partial caller (e.g. a
  // theme-only change) can never drop `devices`/`toolPaths` and reset the
  // connection + update state. `theme` is global and carried forward unless
  // an explicit one is supplied.
  const base = settingsDocument ?? {}
  const withTheme = {
    activeDeviceId: document.activeDeviceId ?? base.activeDeviceId,
    devices: document.devices ?? base.devices,
    toolPaths: document.toolPaths ?? base.toolPaths,
    theme: normalizeTheme(document.theme ?? base.theme),
  }
  const saved = settingsStore.save(withTheme)
  settingsDocument = cleanDocument(saved)
  return settingsDocument
}

/** The currently selected shell theme id (never null after startup). */
function currentTheme() {
  return settingsDocument === null ? DEFAULT_THEME : settingsDocument.theme
}

/**
 * Pin the native chrome appearance (traffic lights, scrollbars, form controls)
 * to match the selected theme so a light theme never leaves white traffic
 * lights stranded on a light frame (or vice versa). `default` stays system.
 */
function applyNativeTheme(theme) {
  nativeTheme.themeSource = THEME_APPEARANCE[theme] ?? 'system'
}

/**
 * Broadcast the active theme to every live surface so a selection made in one
 * window re-skins the shell frame and every settings panel without a reload.
 */
function broadcastTheme(theme) {
  for (const workspace of workspaces.values()) {
    if (workspace.window !== null && !workspace.window.isDestroyed()) {
      workspace.window.webContents.send('shell:theme', theme)
      // The native caption buttons are OS-drawn, so they do not follow the
      // CSS theme. Re-tint them here, or a light theme leaves white glyphs on
      // a light frame (and the reverse) until the next window is created.
      applyTitleBarOverlay(workspace.window, theme)
    }
    workspace.setupDialog.send('dialog:theme', theme)
  }
}

/**
 * Re-tint the Windows caption-button glyphs to match the shell theme.
 *
 * A no-op on macOS (the traffic lights are themed by the OS appearance, which
 * `applyNativeTheme` already pins) and on any window without an overlay.
 * @param {import('electron').BrowserWindow} win
 * @param {string} theme - shell theme id.
 */
function applyTitleBarOverlay(win, theme) {
  if (win === null || win === undefined || win.isDestroyed()) return
  if (typeof win.setTitleBarOverlay !== 'function') return
  const appearance = THEME_APPEARANCE[theme] ?? 'system'
  const dark = appearance === 'dark' || (appearance === 'system' && nativeTheme.shouldUseDarkColors)
  try {
    win.setTitleBarOverlay({
      color: 'rgba(0,0,0,0)',
      // Same two colours the initial window used: the shell's text tokens.
      symbolColor: dark ? '#f5f5f7' : '#1c1c1e',
      height: SHELL_FRAME_HEIGHT,
    })
  } catch {
    // Cosmetic: an unsupported platform or a closing window must not throw.
  }
}

/**
 * Select + persist a shell theme and re-skin every live surface immediately.
 * Used by the Appearance section; the harness web view is left alone.
 */
function setTheme(theme) {
  const next = normalizeTheme(theme)
  persistDocument({
    activeDeviceId: settingsDocument.activeDeviceId,
    devices: settingsDocument.devices,
    toolPaths: settingsDocument.toolPaths,
    theme: next,
  })
  applyNativeTheme(next)
  broadcastTheme(next)
  return { ok: true, theme: next }
}

/**
 * The active-device settings view for one device key. A detached window has
 * no session yet; it reads the persisted active device as the candidate to
 * prefill in the connection form, and the real key is only decided on save.
 */
function settingsViewFor(deviceKey) {
  const key = deviceKey === null || deviceKey === undefined
    ? (settingsDocument && settingsDocument.activeDeviceId) || 'local'
    : deviceKey
  return normalizeSettings({
    activeDeviceId: key,
    devices: settingsDocument.devices,
    toolPaths: settingsDocument.toolPaths,
  })
}

/** Device key a detached window should prefill/act on. */
function candidateDeviceKey() {
  return (settingsDocument && settingsDocument.activeDeviceId) || 'local'
}

/**
 * Coarse task label for the shell frame. The shell is above the harness and
 * must be able to answer what is happening even while the web view is hidden
 * or a second window is detached.
 */
function sessionTask(session) {
  if (session === null || session === undefined) return { state: 'detached', label: '待连接' }
  if (session.connection.status.state === 'restarting') {
    return { state: 'restarting', label: '服务重启中…' }
  }
  if (session.cancelRequested === true) {
    return { state: 'cancelling', label: '正在取消更新…' }
  }
  if (session.workerPollTimer !== null) {
    return { state: 'updating', label: '官方产物更新中…' }
  }
  if (session.updater !== null && session.updater.busy) {
    return { state: 'building', label: 'Harness 构建/更新中…' }
  }
  if (session.updateManager !== null && session.updateManager.busy) {
    const snapshot = session.updateManager.snapshot()
    const updating = snapshot.components.some(row => row.status === 'updating')
    return updating
      ? { state: 'updating', label: '组件更新中…' }
      : { state: 'checking', label: '检查更新中…' }
  }
  return { state: 'idle', label: '' }
}

/** Store one full device document under its canonical key. */
function persistDevice(deviceKey, device) {
  return persistDocument({
    activeDeviceId: deviceKey,
    devices: { ...settingsDocument.devices, [deviceKey]: device },
    toolPaths: settingsDocument.toolPaths,
  })
}

/** Create or return the session that owns one device backend. */
function sessionFor(deviceKey) {
  const existing = sessions.get(deviceKey)
  if (existing !== undefined) return existing
  const session = {
    key: deviceKey,
    connection: null,
    updater: null,
    updateManager: null,
    windows: new Set(),
    autoCheckTimer: null,
    autoReconnectTimer: null,
    autoReconnectAttempts: 0,
    connecting: false,
    workerPollTimer: null,
    // Session-wide log ring: EVERY routed line (connection + build/update)
    // lands here, so the harness loading panel and the settings log replay
    // the SAME history — one source of truth across both surfaces.
    logRing: [],
    // True while a user-initiated cancel is in flight; drives the frame's
    // 「正在取消更新…」label and guards against duplicate cancel actions.
    cancelRequested: false,
    // The detached update worker's pid while the shell owns/observes it.
    // Killing on cancel targets exactly this process; a worker from a
    // previous shell run is never ours to kill.
    workerPid: null,
    // Task banner shared by every window attached to this terminal. Keeping it
    // on the session (not the initiating workspace) means a window opened or
    // attached mid-update immediately sees the same blocking state instead of
    // a stale/white harness page.
    progress: null,
    // Promise of the currently-running init/build/check/update task, used by
    // cancelSessionTask to wait for lock release after the process is killed.
    taskPromise: null,
    connectionTaskPromise: null,
    initializing: null,
    runtimeChoice: null,
  }
  // `key` mutates when the ssh alias is merged into its machine identity after
  // connect, so every consumer reads the CURRENT key instead of the captured
  // construction-time one.
  const getSettings = () => {
    const view = settingsViewFor(session.key)
    if (view.mode === 'ssh' && session.runtimeChoice) {
      view.ssh = { ...view.ssh, ...session.runtimeChoice }
    }
    return view
  }
  // The owner token is STABLE for the lifetime of a session. `key` may be
  // re-homed after machine-id merge, but children spawned before the merge
  // must still be cancellable under the token they were registered with.
  session.ownerToken = `session:${deviceKey}`
  session.owner = () => session.ownerToken
  session.connection = new ConnectionManager({
    getSettings,
    getOwner: () => session.owner(),
    onLog: line => routeSessionLine(session, line),
  })
  session.updater = new Updater({
    getSettings,
    connection: session.connection,
    onLine: line => routeSessionLine(session, line),
    // The shell frame sits above the harness, so every busy/idle transition
    // must refresh its status line as well as the menu/tray. `broadcastSession`
    // is safe as soon as `updateManager` is assigned below.
    onBusyChange: () => {
      broadcastSession(session)
      refreshTrayAndMenu()
    },
  })
  session.updateManager = new UpdateManager({
    getSettings,
    saveUpdate: patch => saveUpdateForSession(session, patch),
    connection: session.connection,
    harnessUpdater: session.updater,
    onLog: line => routeSessionLine(session, line),
    onState: () => broadcastSession(session),
  })
  session.connection.on('status', status => onSessionStatus(session, status))
  session.connection.on('connect-failed', error => onSessionConnectFailed(session, error))
  sessions.set(deviceKey, session)
  return session
}

/** Stop a session and forget it (local sessions stay alive for future tabs). */
function stopSession(session) {
  if (session === undefined || session === null) return
  clearTimeout(session.autoCheckTimer)
  clearTimeout(session.autoReconnectTimer)
  session.autoCheckTimer = null
  session.autoReconnectTimer = null
  session.connection.stop()
  if (session.key !== 'local') sessions.delete(session.key)
}

const TASK_CANCEL_TIMEOUT_MS = 15 * 1000

/** Track the active task promise so window-switch cancellation can await it. */
function trackSessionTask(session, promise) {
  const tracked = Promise.resolve(promise)
  session.taskPromise = tracked
  tracked
    .then(() => {
      if (session.taskPromise === tracked) session.taskPromise = null
    })
    .catch(error => {
      if (session.taskPromise === tracked) session.taskPromise = null
      // NEVER swallow silently. Every task routed through here (initial build,
      // toolchain bootstrap, update pipeline) ends in a UI state the user is
      // staring at, so an exception that only reaches a no-op catch leaves that
      // UI waiting forever with no explanation — the classic "stuck on 检查运行
      // 环境…, no handles pending, nothing in the log" report. Report it.
      const detail = String((error && error.message) || error)
      try {
        routeSessionLine(session, `✗ 任务异常终止：${detail}`)
        if (session.connection !== null && session.connection !== undefined) {
          session.connection.log(`✗ 任务异常终止：${detail}`)
        }
        const progress = {
          tone: 'error',
          title: '任务异常终止',
          status: detail,
          actions: [{ label: '重试', name: 'run-init', primary: true }, { label: '关闭', name: 'dismiss-progress' }],
        }
        for (const workspace of session.windows) {
          workspace.pendingOpen = false
          setProgress(workspace, progress)
        }
      } catch {
        // Reporting must never mask the original failure.
      }
      console.error('[dsh] task rejected:', error)
    })
  return tracked
}

/**
 * Cancel one terminal's in-flight init/build/check/update.
 *
 * Best-practice split:
 * 1. The updater's cooperative cancel flag flips FIRST — the pipeline checks
 *    it at stage boundaries and the child commands poll it every 200ms, so
 *    most tasks settle quickly and the pipeline itself releases the locks.
 * 2. `cancelOwnedChildren` SIGTERMs the whole child group as the escalation.
 * 3. A final, narrower wait (pipeline settle or the worker's own cancel)
 *    avoids the old blanket 15s sleep.
 */
async function cancelSessionTask(session) {
  if (session === null || session === undefined) return
  const pending = [session.taskPromise, session.connectionTaskPromise].filter(promise => promise !== null && promise !== undefined)
  if (pending.length === 0 && session.workerPollTimer === null && !(session.updater !== null && session.updater.busy)) return
  const hadProgress = session.progress === null ? false : true
  routeSessionLine(session, '正在取消当前终端的更新/构建任务…')

  if (session.updater !== null && session.updater.busy) {
    session.updater.requestCancel('用户取消了更新')
  }
  if (session.workerPollTimer !== null) {
    cancelSessionWorker(session)
  }
  if (pending.length > 0) {
    cancelOwnedChildren(session.owner(), 'SIGTERM')
  }

  // Cooperative cancellation is authoritative; only when it cannot settle in
  // time do we fall back to the old timeout behaviour.
  //
  // The updater branch is CONDITIONAL: with no updater there is no
  // `awaitCancelled()` to wait for, and substituting `Promise.resolve()` would
  // make the race resolve on the first microtask — reporting 「已取消」and
  // returning while the killed child's promise had not settled yet, so the
  // caller's `taskPromise` check saw a still-running task. Only include the
  // candidates that actually exist.
  const waits = [Promise.allSettled(pending)]
  if (session.updater !== null) waits.push(session.updater.awaitCancelled())
  waits.push(new Promise(resolve => setTimeout(resolve, TASK_CANCEL_TIMEOUT_MS)))
  await Promise.race(waits)

  // Update intents are now settled: any leftover pending file would be
  // resumable garbage. This is deliberately idempotent — the pipeline's
  // finally also clears it, and worker/cleanup paths clear it too. An ssh
  // update records its intent in this local dshHome as well, so this is not
  // local-mode-only.
  try {
    const view = settingsViewFor(session.key)
    runtimeStore.clearPendingUpdate(view)
    runtimeStore.clearCancelToken(view)
  } catch {
    // Best-effort.
  }

  const stillPending = [session.taskPromise, session.connectionTaskPromise].some(promise => promise !== null && promise !== undefined)
  if (hadProgress) {
    setSessionProgress(session, {
      tone: 'cancelled',
      title: '更新已取消',
      status: '窗口已切换，旧版本继续运行。可从设置重新更新。',
      actions: [
        { label: '重试', name: 'run-update', primary: true },
        { label: '放弃', name: 'dismiss-progress' },
      ],
    })
  }
  if (stillPending) {
    routeSessionLine(session, '取消超时，已强制放弃任务；如需可从设置重试。')
  } else {
    routeSessionLine(session, '已取消，旧版本继续运行。')
  }
  broadcastSession(session)
  refreshTrayAndMenu()
}

/**
 * Release a session that no window references. Cancel in-flight work FIRST,
 * then stop the backend so remote locks have a chance to be removed by the
 * pipeline's finally block before the tunnel dies. Local sessions stay alive
 * to keep the resident service and detached artifact worker reusable.
 */
async function abandonSession(session) {
  if (session === null || session === undefined) return
  await cancelSessionTask(session)
  if (session.windows.size === 0 && session.key !== 'local') stopSession(session)
}

// ── official-artifact update worker (Phase 2/3) ─────────────────────────────

/** Whether a local PID is alive (signal 0 probes without signalling). */
function pidAliveLocal(pid) {
  return isPidAlive(pid)
}

/**
 * Spawn the detached update worker for a local official-artifact update and
 * start observing its status file. The worker survives shell quit; on the
 * next launch `resumePendingUpdate` picks the outcome back up.
 */
function spawnUpdateWorker(session, view, version, nodeRange) {
  if (session.workerPollTimer !== null) return true
  const root = runtimeStore.localRuntimeRoot(view)
  const taskPath = path.join(root, 'update-task.json')
  try {
    fs.mkdirSync(root, { recursive: true })
    // A stale cancellation token must never cancel a fresh update.
    runtimeStore.clearCancelToken(view)
    fs.writeFileSync(taskPath, JSON.stringify({
      dshHome: view.local.dshHome,
      repoDir: view.local.repoDir,
      repoUrl: view.local.repoUrl,
      toolPaths: view.toolPaths,
      version,
      nodeRange,
      registryUrl: view.update?.registryUrl ?? '',
    }, null, 2))
    runtimeStore.writePendingUpdate(view, { intent: 'artifact', version })
  } catch (error) {
    routeSessionLine(session, `✗ 无法准备更新任务：${error.message}`)
    return false
  }
  routeSessionLine(session, `启动后台更新任务：官方预构建版 v${version}（壳可正常关闭，任务会继续完成）`)
  const child = spawnDetached({
    cmd: process.execPath,
    args: [path.join(__dirname, 'update-worker.js'), taskPath],
    // The worker is a plain node script, not an Electron app: run the Electron
    // binary as node so it does not boot a GUI main process (whose lifetime
    // would then depend on window/GPU state).
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  })
  // The worker writes its own pid into update-status.json immediately, but
  // the poll interval lags; seed with the spawn handle so a cancel that
  // lands in that window can still target the right process.
  if (child !== null && child !== undefined && Number.isInteger(child.pid)) {
    session.workerPid = child.pid
  }
  child.once('error', error => {
    stopObservingWorker(session)
    runtimeStore.clearPendingUpdate(view)
    const message = `无法启动后台更新任务：${error.message}`
    routeSessionLine(session, `✗ ${message}`)
    setSessionProgress(session, { tone: 'error', title: '更新失败', status: message, actions: [
      { label: '重试', name: 'run-update', primary: true },
    ] })
  })
  session.workerPollTimer = setInterval(() => observeUpdateWorker(session), 800)
  session.workerPollTimer.unref()
  return true
}

/** Set the progress banner directly on a session, even with no open window. */
function setSessionProgress(session, progress) {
  session.progress = progress
  for (const workspace of session.windows) {
    workspace.progress = progress
    updateHarnessVisibility(workspace)
  }
}

/** Poll the worker status file and mirror its progress into the session UI. */
function observeUpdateWorker(session) {
  const view = settingsViewFor(session.key)
  const status = runtimeStore.readUpdateStatus(view)
  if (status === null) return
  const live = Number.isInteger(status.pid) && pidAliveLocal(status.pid)
  if (Number.isInteger(status.pid)) session.workerPid = status.pid
  const logTail = Array.isArray(status.logTail) ? status.logTail : []
  const lastCount = session.workerLogCount ?? 0
  if (logTail.length > lastCount) {
    for (const line of logTail.slice(lastCount)) routeSessionLine(session, line)
    session.workerLogCount = logTail.length
  }
  const phase = String(status.phase || '')
  if (phase === 'done' || phase === 'error' || phase === 'cancelled' || (phase !== '' && !live)) {
    stopObservingWorker(session)
    if (phase === 'cancelled') {
      routeSessionLine(session, '官方产物更新已取消，旧版本继续运行。')
      runtimeStore.clearUpdateStatus(view)
      runtimeStore.clearPendingUpdate(view)
      runtimeStore.clearCancelToken(view)
      setSessionProgress(session, null)
    } else if (phase === 'done') {
      routeSessionLine(session, `官方产物 v${status.version} 已就绪，正在重启服务…`)
      runtimeStore.clearUpdateStatus(view)
      runtimeStore.clearCancelToken(view)
      setSessionProgress(session, { title: '更新完成', status: '正在重启服务…' })
      session.connection.restartService().then(() => {
        setSessionProgress(session, null)
        reloadSessionWindows(session)
        routeSessionLine(session, '服务已重启，使用新版本。')
      }).catch(error => {
        setSessionProgress(session, null)
        routeSessionLine(session, `✗ 重启服务失败：${String(error.message || error)}`)
      })
    } else {
      const message = phase === 'error' ? (status.error || '未知错误') : '更新任务进程已退出且未完成，可稍后重试。'
      routeSessionLine(session, `✗ 官方产物更新失败：${message}`)
      runtimeStore.clearUpdateStatus(view)
      runtimeStore.clearCancelToken(view)
      setSessionProgress(session, {
        tone: 'error',
        title: '更新失败（官方产物）',
        status: message,
        actions: [
          { label: '重试', name: 'run-update', primary: true },
          { label: '放弃', name: 'dismiss-progress' },
        ],
      })
    }
    return
  }
  if (session.cancelRequested === true && phase !== 'switching') {
    // The user asked to stop and the worker is still in a cancellable phase:
    // it has <= 800ms to notice the token itself; send the escalation now.
    killWorkerPid(session)
    return
  }
  const phaseText = phase === 'starting' ? '启动中…' : phase === 'downloading' ? `下载官方预构建版 v${status.version}…` : phase === 'installing' ? '安装中…' : phase === 'switching' ? '原子切换运行时…' : '进行中…'
  setSessionProgress(session, { title: session.cancelRequested === true ? '正在取消更新…' : '更新（官方产物）', status: phaseText })
}

/**
 * Terminate the worker process the SHELL owns. The worker's SIGTERM handler
 * writes `phase: 'cancelled'` and exits 0 — the escalation it received from
 * us. In the switching critical section the handler ignores the signal and
 * the switch completes, which is the designed non-cancellable point.
 */
function killWorkerPid(session) {
  const pid = session.workerPid
  if (pid === null || !Number.isInteger(pid) || pid <= 0) return
  if (!pidAliveLocal(pid)) {
    session.workerPid = null
    return
  }
  if (!killTree(pid, 'SIGTERM')) {
    try {
      process.kill(pid, 'SIGTERM')
    } catch {
      // Already gone; the status poll settles it.
    }
  }
}

function stopObservingWorker(session) {
  if (session.workerPollTimer !== null) {
    clearInterval(session.workerPollTimer)
    session.workerPollTimer = null
  }
  session.workerLogCount = 0
  session.workerPid = null
  session.cancelRequested = false
}

/**
 * Cancel the detached artifact worker the shell currently observes.
 *
 * Cooperative first: write the persistent cancel token — the worker checks
 * it per npm output line and per 200ms abort poll, cleans its half-written
 * version dir, clears the pending intent and writes `phase: 'cancelled'`.
 * The poll callback escalates with SIGTERM on the next tick if the worker
 * stays in a cancellable phase. A worker in the switching critical section
 * is NOT killed: the atomic switch must finish.
 */
function cancelSessionWorker(session) {
  if (session.workerPollTimer === null) return
  const view = settingsViewFor(session.key)
  runtimeStore.writeCancelToken(view, { reason: '用户取消了更新' })
  routeSessionLine(session, '已通知后台更新任务取消，正在清理…')
  if (session.cancelRequested === false) {
    session.cancelRequested = true
    broadcastSession(session)
    refreshTrayAndMenu()
  }
}

/**
 * Free space on the volume holding `dir`, in GB, or null when it cannot be
 * determined. POSIX asks `df -k`; Windows has no df, but node's statfs does
 * the same job on both platforms — so this no longer shells out at all.
 * @param {string} dir
 * @returns {Promise<number|null>}
 */
async function availableDiskGb(dir) {
  try {
    const stats = await fs.promises.statfs(dir)
    const bytes = Number(stats.bavail) * Number(stats.bsize)
    return Number.isFinite(bytes) && bytes > 0 ? bytes / 1024 / 1024 / 1024 : null
  } catch {
    return null
  }
}

/**
 * Actionable failure diagnostics for a failed build/update: disk space,
 * toolchain availability, mode — the things that turn a dead-end retry
 * into a decision (free disk, fix toolchain, switch source, use artifact).
 */
async function diagnoseFailure(session) {
  const lines = []
  const view = settingsViewFor(session.key)
  try {
    const dshHome = runtimeStore.expandHome(view.local.dshHome)
    const available = await availableDiskGb(dshHome)
    lines.push(`磁盘空间：${available === null ? '未知' : `${available.toFixed(1)} GB 可用`}`)
  } catch {
    lines.push('磁盘空间：未知')
  }
  const tools = resolveTools(view)
  lines.push(`node：${tools.node || '未找到'}`)
  lines.push(`pnpm：${tools.pnpm || '未找到'}`)
  lines.push(view.mode === 'ssh' ? `模式：SSH ${view.ssh.host}` : '模式：本地')
  lines.push('提示：完整日志已写入日志文件，可从「设置」查看。')
  return lines.join('\n')
}

/**
 * Decide whether an update should go through the detached artifact worker.
 * Returns true when a worker was started (or already running).
 */
async function startArtifactUpdateIfPossible(session) {
  if (session.key !== 'local') return false
  if (session.workerPollTimer !== null) return true
  const view = settingsViewFor('local')
  if (!session.updater.preferArtifact(view)) return false
  const query = await session.updater.queryArtifact(view)
  if (!query.ok) {
    routeSessionLine(session, query.reason)
    return false
  }
  const nodeRange = await resolveArtifactNodeRange({
    version: query.version,
    nodeEngine: query.nodeEngine,
    registryUrl: view.update?.registryUrl,
    installedEngine: () => runtimeNodeEngine(runtimeStore.localActiveRuntimeDir(view)),
  })
  if (session.cancelRequested === true) return false
  return spawnUpdateWorker(session, view, query.version, nodeRange)
}

/**
 * On launch, pick up an update intent the previous run left behind: a worker
 * that finished while the shell was gone, a worker that died mid-download,
 * or an in-shell artifact install that was killed on quit.
 */
function resumePendingUpdate() {
  const view = settingsViewFor('local')
  const pending = runtimeStore.readPendingUpdate(view)
  const status = runtimeStore.readUpdateStatus(view)
  // An intent written by an SSH-driven install lives in this same local
  // dshHome, but its target was a REMOTE host and its worker records a remote
  // pid. Resuming it here would silently install that version on this machine, so
  // drop it instead. A missing mode is a legacy/local file: keep resuming.
  if (pending !== null && pending.mode !== '' && pending.mode !== 'local') {
    runtimeStore.clearPendingUpdate(view)
    runtimeStore.clearUpdateStatus(view)
    return
  }
  if (pending === null && status === null) return
  const session = sessionFor('local')
  const liveWorker = status !== null && Number.isInteger(status.pid) && pidAliveLocal(status.pid)
  const phase = status === null ? '' : String(status.phase || '')
  setTimeout(() => {
    // This process already observes a worker (it spawned one during startup,
    // which wrote the very pending file read above). Adopting it again would
    // overwrite — and leak — the live poll interval, and both intervals would
    // run the `done` branch (double restartService). Nothing to resume.
    if (session.workerPollTimer !== null) return
    if (pending !== null && liveWorker) {
      session.workerLogCount = 0
      session.workerPid = status.pid
      session.workerPollTimer = setInterval(() => observeUpdateWorker(session), 800)
      session.workerPollTimer.unref()
      routeSessionLine(session, `检测到后台更新仍在进行（v${pending.version}），已接管观察。`)
      dialog.showMessageBox({ type: 'info', title: '更新进行中', message: `官方产物 v${pending.version} 仍在后台更新，完成后会自动重启服务。` })
      return
    }
    if (status !== null && phase === 'cancelled') {
      runtimeStore.clearPendingUpdate(view)
      runtimeStore.clearUpdateStatus(view)
      runtimeStore.clearCancelToken(view)
      dialog.showMessageBox({ type: 'info', title: '更新已取消', message: '上次更新已取消，旧版本继续运行。可从「设置 → 更新」重新发起。' })
      return
    }
    if (status !== null && phase === 'done') {
      runtimeStore.clearPendingUpdate(view)
      runtimeStore.clearUpdateStatus(view)
      dialog.showMessageBox({ type: 'info', title: '更新已完成', message: `上次更新已完成：官方预构建版 v${status.version}。重新连接后生效。` })
      return
    }
    if (status !== null && phase === 'error') {
      runtimeStore.clearPendingUpdate(view)
      runtimeStore.clearUpdateStatus(view)
      dialog.showMessageBox({ type: 'error', title: '更新失败', message: `上次官方产物更新失败：${status.error || '未知错误'}`, buttons: ['重试', '放弃'], defaultId: 0 }).then(result => {
        if (result.response === 0) {
          session.updater.queryArtifact(view).then(query => {
            if (query.ok) spawnUpdateWorker(session, view, query.version)
          })
        }
      })
      return
    }
    if (pending !== null) {
      const message = `上次官方产物更新未完成（v${pending.version}）。继续下载安装？`
      dialog.showMessageBox({ type: 'warning', title: '上次更新未完成', message, buttons: ['继续', '放弃'], defaultId: 0 }).then(result => {
        if (result.response !== 0) {
          runtimeStore.clearPendingUpdate(view)
          return
        }
        spawnUpdateWorker(session, view, pending.version)
      })
    }
  }, 1500)
}

/** Cap of the session-wide log ring (mirrors ConnectionManager's ring). */
const SESSION_LOG_RING_LINES = 300

/** Send one session line to the file and to every open panel of its windows. */
function routeSessionLine(session, line) {
  logSink(`[${session.key}] ${line}`)
  // One ring for every surface: this is the single log history the harness
  // loading panel (shell:log-dump) AND the settings log (updatesGetLog)
  // replay, regardless of which subsystem produced the line.
  session.logRing.push(line)
  if (session.logRing.length > SESSION_LOG_RING_LINES) session.logRing.shift()
  for (const workspace of session.windows) {
    workspace.setupDialog.log(line)
    // Also stream into the shell frame's loading panel so a slow/remote
    // connect shows what it is doing instead of a blank viewport.
    if (workspace.window !== null && !workspace.window.isDestroyed()) {
      workspace.window.webContents.send('shell:log', line)
    }
  }
}

/** The session-wide log history (connection + build/update lines). */
function sessionLogDump(session) {
  return session === null ? '' : session.logRing.join('\n')
}

/** Persist a partial `update` patch for one device session. */
function saveUpdateForSession(session, patch) {
  const device = settingsDocument.devices[session.key]
  if (device === undefined) return settingsViewFor(session.key)
  const nextDevice = {
    ...device,
    update: { ...device.update, ...patch },
  }
  persistDevice(session.key, nextDevice)
  const view = session.connection.getSettings()
  session.updateManager.settings = view
  session.updateManager.reloadComponents()
  broadcastSession(session)
  return view
}

/** Persist a validated connection candidate and return its settings view. */
function persistConnectionCandidate(deviceKey, candidate, machineId) {
  const previousUpdate = settingsDocument.devices[deviceKey]?.update
  const device = {
    mode: candidate.mode,
    machineId,
    local: candidate.local,
    ssh: candidate.ssh,
    update: previousUpdate ?? candidate.update,
  }
  persistDevice(deviceKey, device)
  settingsDocument = persistDocument({
    activeDeviceId: deviceKey,
    devices: settingsDocument.devices,
    toolPaths: settingsDocument.toolPaths,
  })
  return settingsViewFor(deviceKey)
}

/**
 * Same-terminal save: only switch focus to the window that is already open.
 * The current window stays untouched (detached or still bound to its own
 * terminal). This is the ONLY cross-window focus jump allowed.
 */
function openExistingTerminalWindow(existingTarget, targetBusy, targetUnchanged) {
  const session = existingTarget.session
  presentWorkspace(existingTarget)
  if (targetBusy) {
    setWorkspaceView(existingTarget, 'harness')
    return
  }
  if (targetUnchanged && session.connection.status.state === 'ready') {
    setWorkspaceView(existingTarget, 'harness')
    return
  }
  existingTarget.pendingOpen = true
  setWorkspaceView(existingTarget, 'harness')
  startWithSettings(existingTarget)
}

/**
 * Bind `workspace` to the terminal `candidate` describes and start the
 * connect journey — the single path shared by the settings form's
 * 保存并连接 and the harness launcher's quick-connect. Handles the
 * duplicate-window switch, busy-terminal gating, persistence, and the
 * jump onto the harness tab where the loading panel takes the stage.
 */
function saveConnection(workspace, candidate, machineId) {
  const deviceKey = deviceKeyOf({ ...candidate, machineId })

  const targetSession = sessions.get(deviceKey) ?? null
  const existingDevice = settingsDocument.devices[deviceKey]
  const targetUnchanged = existingDevice !== undefined && sameDeviceConfig(existingDevice, candidate)
  if (targetSession?.initializing && !targetUnchanged) {
    return { ok: false, error: '正在检查运行环境，请稍后重试。' }
  }
  const targetBusy = targetSession !== null && isSessionBusy(targetSession)
  const previous = workspace.session
  const switchingAway = previous !== null && deviceKey !== workspace.deviceKey

  // One bound window per terminal. The CURRENT window always stays: when
  // the target terminal already has another window, the current window
  // binds in place and the other duplicate windows are closed. The view
  // and focus of the current window do not change.
  const duplicate = boundWorkspaceFor(deviceKey, workspace)
  if (duplicate !== null) {
    if (targetBusy && targetUnchanged === false) {
      return { ok: false, error: busyTaskMessage(targetSession) }
    }
    persistConnectionCandidate(deviceKey, candidate, machineId)
    refreshSessionSettings(duplicate.session, deviceKey)
    openExistingTerminalWindow(duplicate, targetBusy, targetUnchanged)
    // The current window stays exactly as it was (a detached launcher or
    // another terminal). Connecting to an already-open terminal is only a
    // window switch, never a close/rebind.
    return { ok: true }
  }

  // Target terminal has no bound window yet.
  if (targetBusy) {
    if (targetUnchanged === false) {
      return { ok: false, error: busyTaskMessage(targetSession) }
    }
    const session = attachWorkspace(workspace, deviceKey)
    refreshSessionSettings(session, deviceKey)
    destroyClosedTerminalWindows(session, workspace)
    if (windowManager !== null) windowManager.markActive(workspace)
    if (previous !== null && switchingAway) void abandonSession(previous)
    // The connect journey lives on the harness tab: fold the launcher away
    // so the busy terminal's progress takes the stage immediately.
    setWorkspaceView(workspace, 'harness')
    return { ok: true }
  }

  persistConnectionCandidate(deviceKey, candidate, machineId)
  const session = attachWorkspace(workspace, deviceKey)
  refreshSessionSettings(session, deviceKey)
  destroyClosedTerminalWindows(session, workspace)
  if (windowManager !== null) windowManager.markActive(workspace)
  // Never block the switch: cancel/abandon the previous terminal in the
  // background. Its old service keeps running and the task can be retried
  // later from that terminal's single window.
  if (previous !== null && switchingAway) void abandonSession(previous)
  // pendingOpen is already true from attachWorkspace, so the loading panel
  // owns the harness tab from here until the connection settles.
  setWorkspaceView(workspace, 'harness')
  startWithSettings(workspace)
  return { ok: true }
}

/** Reload one session's settings state and every settings panel after a save. */
function refreshSessionSettings(session, deviceKey) {
  const view = session.connection.getSettings()
  session.updateManager.settings = view
  session.updateManager.reloadComponents()
  broadcastSession(session)
  for (const attached of session.windows) attached.setupDialog.reload()
  return view
}

// ── workspaces / windows ─────────────────────────────────────────────────────

function workspaceViewBounds(win) {
  const [width, height] = win.getContentSize()
  return {
    x: 0,
    y: SHELL_FRAME_HEIGHT,
    width,
    height: Math.max(0, height - SHELL_FRAME_HEIGHT),
  }
}

/** Keep the harness and embedded settings views exactly under the shell frame. */
function layoutWorkspaceViews(workspace) {
  const win = workspace.window
  if (win === null || win.isDestroyed()) return
  const bounds = workspaceViewBounds(win)
  workspace.harnessView.setBounds(bounds)
  workspace.setupDialog.setBounds(bounds)
}

function workspaceTerminal(workspace) {
  if (workspace.session === null) return '待连接'
  return terminalLabel(settingsViewFor(workspace.deviceKey))
}

function workspaceTitle(workspace) {
  if (workspace.session === null) return 'DSH-[' + '待连接' + ']'
  const url = workspace.session.connection.url()
  return 'DSH-[' + workspaceTerminal(workspace) + ']-' + url
}

/**
 * Compact terminal list for the harness tab's launcher (and the settings
 * form): the current device first, then the rest, capped. `open` marks a
 * terminal that already has a live bound window.
 */
function devicesPayload(deviceKey) {
  const entries = Object.entries(settingsDocument.devices)
  const current = entries.find(([key]) => key === deviceKey)
  return (current === undefined ? entries : [current, ...entries.filter(([key]) => key !== deviceKey)])
    .map(([key, device]) => ({
      key,
      current: key === deviceKey,
      label: terminalLabel(settingsViewFor(key)),
      mode: device.mode,
      open: boundWorkspaceFor(key, null) !== null,
      // Deletable from the launcher: anything except the system-default
      // local device and terminals that still have a live bound window.
      removable: key !== 'local' && boundWorkspaceFor(key, null) === null,
    }))
    // Terminals with a live window first (one click to switch), then the
    // rest in their original order (current device leading).
    .sort((a, b) => (b.open ? 1 : 0) - (a.open ? 1 : 0))
    .slice(0, 8)
}

function sendWorkspaceState(workspace) {
  if (workspace.window === null || workspace.window.isDestroyed()) return
  const session = workspace.session
  const status = session === null ? idleStatus() : session.connection.status
  const task = sessionTask(session)
  const hasOpenWindow = session === null
    ? boundWorkspaceFor(candidateDeviceKey(), workspace) !== null
    : false
  workspace.window.webContents.send('shell:state', {
    view: workspace.activeView,
    terminal: workspaceTerminal(workspace),
    detached: session === null,
    // True while the harness tab shows its not-connected launcher; the
    // shell frame renders the terminal list natively and hides the
    // loading panel for that state.
    connForm: harnessShowsConnectionForm(workspace),
    devices: harnessShowsConnectionForm(workspace) ? devicesPayload(
      session === null ? candidateDeviceKey() : workspace.deviceKey,
    ) : undefined,
    hasOpenWindow,
    status: status.detail,
    connState: status.state,
    task,
    harnessReady: workspace.harnessReady,
    loadError: workspace.loadError,
    progress: workspace.progress,
    theme: currentTheme(),
  })
}

/**
 * Keep the harness view visible only when it is front-most, its page has
 * finished loading, AND the connection reports ready. Connecting,
 * restarting and error states hide the web view so the shell frame can
 * never show a white or stale page. The not-yet-connected harness tab
 * instead shows the embedded connection form (see setWorkspaceView).
 */
function updateHarnessVisibility(workspace) {
  if (workspace.window === null || workspace.window.isDestroyed()) return
  const ready = workspace.session !== null
    && workspace.session.connection.status.state === 'ready'
  const show = workspace.activeView === 'harness'
    && ready && workspace.harnessReady && workspace.progress === null
  workspace.harnessView.setVisible(show)
  if (show) {
    workspace.setupDialog.close()
    // Only the KEY window may take focus: this function runs for every window
    // of a session (status/opacity broadcasts), so an unguarded focus() here
    // activated a background window and pulled the user away from the window —
    // or the app — they were working in.
    focusViewInKeyWindow(workspace.window, workspace.harnessView.webContents)
  } else if (workspace.activeView === 'harness') {
    // Busy / error / loading: the shell loading panel owns the stage; when
    // nothing is running the shell renders the terminal launcher natively
    // (connForm). Either way the settings panel must not be on stage.
    workspace.setupDialog.close()
  }
  sendWorkspaceState(workspace)
}

/**
 * Set the blocking progress banner shown by the loading panel in place
 * of the harness view. Progress is owned by the SESSION so every window
 * attached to a busy terminal (including one attached mid-update) sees
 * the same state instead of a stale or white harness page.
 */
function setProgress(workspace, progress) {
  workspace.progress = progress
  if (workspace.session === null) {
    updateHarnessVisibility(workspace)
    return
  }
  workspace.session.progress = progress
  for (const other of workspace.session.windows) {
    other.progress = progress
    updateHarnessVisibility(other)
  }
}

/**
 * Resolve one popup request (`window.open()`, `target="_blank"`, shift-click)
 * without ever creating a child window inside the shell: external pages go to
 * the system default browser, and anything else is denied in place. The
 * handler receives the resolved URL (relative URLs are already resolved
 * against the opener), so the browser gets the same final URL the popup
 * would have navigated to.
 */
function openHarnessPopupUrl(workspace, url) {
  const harnessUrl = workspace.loadedUrl
  if (workspace.session !== null) {
    const verdict = !isExternalUrl(url, harnessUrl) ? ' → 已拦截 ' : isBrowserSafeUrl(url) ? ' → 系统浏览器 ' : ' → 已拦截（不安全的协议）'
    workspace.session.connection.log('[window] 外部链接' + verdict + url)
  }
  if (!isExternalUrl(url, harnessUrl)) return
  // Blocked in-app either way; only browser/mail schemes may launch outside.
  if (!isBrowserSafeUrl(url)) {
    // A local file link is still useful: reveal it in Finder/Explorer, which
    // shows it without executing it. Other schemes are simply not launched.
    revealFileUrl(url)
    return
  }
  shell.openExternal(url)
}

/** Reveal a `file:` URL's target in the system file manager (never opens it). */
function revealFileUrl(url) {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'file:') return
    // Local files only: `file://host/share` becomes a UNC path on Windows, and
    // touching it authenticates to that host (the leak this gate prevents).
    if (parsed.hostname !== '' && parsed.hostname !== 'localhost') return
    const target = require('node:url').fileURLToPath(parsed)
    if (target.startsWith('\\\\') || target.startsWith('//')) return
    if (fs.existsSync(target)) shell.showItemInFolder(target)
  } catch {
    // Unparsable or non-local file URL: nothing to reveal.
  }
}

/**
 * Navigation guard for the harness view: pages the shell renders inside its
 * window are confined to the harness service (loopback http); every external
 * page is redirected to the system default browser, and popups are suppressed
 * entirely (their resolved URL goes to the browser).
 *
 * Popup delegation covers `window.open()`, `<a target="_blank">` — which the
 * harness uses for search-result and web-search citations — and shift-clicks.
 * Those must reach the default browser instead of becoming child windows of
 * the shell, so the harness always keeps its own window for itself.
 */
function installHarnessNavigationGuard(workspace) {
  const webContents = workspace.harnessView.webContents

  // Popups: never create a child BrowserWindow inside the shell app. The
  // handler intercepts them BEFORE a window exists; denying the popup here
  // also means the opener gets `null` from window.open() — the standard
  // behavior for a blocked popup — instead of a handle to an in-app window.
  webContents.setWindowOpenHandler(details => {
    openHarnessPopupUrl(workspace, details.url)
    return { action: 'deny' }
  })

  // Top-level navigations triggered by the page (link navigation of the
  // harness frame). The shell's own loadURL calls are not renderer-driven and
  // still pass through.
  //
  // Denying a navigation is not self-healing: the measured order for a
  // blocked in-page nav is `did-start-loading → will-navigate →
  // preventDefault → did-stop-loading`. The navigation has already dropped
  // `harnessReady` (see did-start-navigation), and the denied load never emits
  // `did-finish-load`, so without the restore below the frame's loading panel
  // covers the harness forever.
  webContents.on('will-navigate', (event, url) => {
    if (!isExternalUrl(url, workspace.loadedUrl)) return
    event.preventDefault()
    openHarnessPopupUrl(workspace, url)
    restoreHarnessAfterBlockedNav(workspace)
  })

  // Sub-frame navigations, which `will-navigate` does not cover. A sub-frame
  // belongs to the plugin that embedded it — the sidebar's file preview, the
  // billion-context 上下文统计 panel on its own loopback port — so where it
  // goes is the plugin's decision. The shell NEVER turns a sub-frame
  // navigation into a browser launch (that pulled plugin panels out of DSH);
  // it only denies schemes no web frame may render. A plugin that wants the
  // browser opens a popup, which reaches the window-open handler above.
  webContents.on('will-frame-navigate', (event) => {
    if (event.isMainFrame || !isBlockedSubFrameUrl(event.url)) return
    event.preventDefault()
    if (workspace.session !== null) workspace.session.connection.log('[window] 插件子框架导航 → 已拦截 ' + event.url)
  })
}

/**
 * Undo the loading state a blocked navigation leaves behind.
 *
 * Measured event order for a denied in-page navigation (Electron 35;
 * unchanged on 45):
 *
 *   did-start-loading → will-navigate → preventDefault → did-stop-loading
 *
 * `did-start-navigation` already dropped `harnessReady` before the guard gets
 * a chance to deny the navigation, and the denied load never emits
 * `did-finish-load`, so nothing restores the flag and the frame's loading
 * panel would cover the harness permanently.
 *
 * Restore from `blockedNavRestore` — the readiness captured BEFORE it was
 * cleared — rather than from the live flags, which are already gone at this
 * point. The snapshot exists only between a main-frame navigation and its
 * settle, so it is `undefined` for any other blocked nav and this is then a
 * no-op: a page that never finished loading can never be marked ready.
 * @param {object} workspace - the workspace owning the harness view.
 */
function restoreHarnessAfterBlockedNav(workspace) {
  if (workspace === null || workspace === undefined) return
  if (workspace.loadedUrl === '') return
  const view = workspace.harnessView
  if (view === null || view === undefined || view.webContents.isDestroyed()) return
  const wasReady = workspace.blockedNavRestore
  workspace.blockedNavRestore = undefined
  if (wasReady !== true) return
  workspace.harnessReady = true
  updateHarnessVisibility(workspace)
}

// How long after `did-finish-load` a boot is still expected to be running.
// The frontend loads its plugin graph, then mounts the app; a boot that is
// still on the card after this grace has FAILED, not merely been slow.
const BOOT_PROBE_DELAY_MS = 12 * 1000
// Give up after this many automatic reloads for one committed URL. A page
// that cannot boot stays broken no matter how often it is re-fetched; the
// cap keeps a genuinely broken profile from reloading in a loop forever.
const BOOT_RELOAD_LIMIT = 2

/**
 * Detect a harness whose PAGE loaded but whose BOOT failed, and reload it.
 *
 * `did-finish-load` only proves the HTML arrived. The harness then boots its
 * client plugin graph, and that boot can fail on its own — most visibly after
 * a harness upgrade, when a window commits the outgoing page while the
 * service is replaced underneath it: the page renders the frontend's
 * "Failed to load plugins" card and no DOM lifecycle event ever reaches the
 * shell again. Measured symptom: the window sat on that card indefinitely,
 * long after the service behind it had come back healthy.
 *
 * The failure card is only distinguishable from the boot spinner by what it
 * renders — the boot overlay stays mounted in both cases — so the probe
 * matches the card's rendered text and, when it is found, reloads the service
 * URL once the boot has had time to finish. The probe is cancelled when the
 * window goes away or the URL changes.
 * @param {object} workspace - the workspace owning the harness view.
 */
function scheduleBootWatch(workspace) {
  cancelBootWatch(workspace)
  const url = workspace.loadedUrl
  if (url === '') return
  const seq = ++bootWatchSeq
  workspace.bootWatchSeq = seq
  workspace.bootReloads = workspace.bootReloadedUrl === url ? workspace.bootReloads ?? 0 : 0
  const timer = setTimeout(() => {
    workspace.bootWatchTimer = null
    if (workspace.bootWatchSeq !== seq) return
    if (workspace.loadedUrl !== url) return
    const view = workspace.harnessView
    if (view === null || view === undefined || view.webContents.isDestroyed()) return
    view.webContents.executeJavaScript(BOOT_FAILURE_PROBE, true).then(failed => {
      if (workspace.bootWatchSeq !== seq) return
      if (workspace.loadedUrl !== url || failed !== true) return
      const reloads = workspace.bootReloads ?? 0
      if (workspace.session !== null) {
        workspace.session.connection.log(
          `[window] harness boot failed (plugins did not load) on ${url}`
            + ` (reload ${reloads + 1}/${BOOT_RELOAD_LIMIT})`,
        )
      }
      const reload = shouldReloadAfterBootFailure({
        probeSeq: seq,
        currentSeq: workspace.bootWatchSeq,
        probedUrl: url,
        loadedUrl: workspace.loadedUrl,
        reloads,
        limit: BOOT_RELOAD_LIMIT,
      })
      if (!reload) return
      workspace.bootReloads = reloads + 1
      workspace.bootReloadedUrl = url
      // Reload the CURRENT service URL: an upgraded service may have moved to
      // a new port since this page was committed.
      const target = workspace.session === null ? url : workspace.session.connection.url()
      loadHarnessUrl(workspace, target === '' ? url : target)
    }).catch(() => {})
  }, BOOT_PROBE_DELAY_MS)
  timer.unref?.()
  workspace.bootWatchTimer = timer
}

/** Cancel a pending boot probe; safe to call when none is scheduled. */
function cancelBootWatch(workspace) {
  if (workspace.bootWatchTimer !== null && workspace.bootWatchTimer !== undefined) {
    clearTimeout(workspace.bootWatchTimer)
  }
  workspace.bootWatchTimer = null
  workspace.bootWatchSeq = ++bootWatchSeq
}

// The in-page failure probe and the reload policy live in ./boot-watch so the
// plain-node smoke test can cover them without booting Electron.

/** Monotonic sequence so a superseded probe can recognise itself and stop. */
let bootWatchSeq = 0

/**
 * Point the harness view at a URL and keep it hidden until the page loads:
 * did-finish-load sets harnessReady and updateHarnessVisibility shows it.
 */
function loadHarnessUrl(workspace, url) {
  cancelBootWatch(workspace)
  if (workspace.session === null) {
    workspace.loadedUrl = ''
    workspace.harnessReady = false
    workspace.loadError = ''
    workspace.harnessView.setVisible(false)
    sendWorkspaceState(workspace)
    return
  }
  workspace.loadedUrl = url
  workspace.harnessReady = false
  workspace.loadError = ''
  if (workspace.window !== null && !workspace.window.isDestroyed()) {
    workspace.window.setTitle(workspaceTitle(workspace))
  }
  workspace.harnessView.setVisible(false)
  workspace.harnessView.webContents.loadURL(url)
  sendWorkspaceState(workspace)
}

/**
 * The harness tab shows its terminal launcher whenever there is nothing to
 * show yet: a detached window, or a bound terminal sitting idle with no
 * connect queued. Busy / error / ready states keep the loading panel and
 * the web view, so the connect journey never leaves the harness stage.
 */
function harnessShowsConnectionForm(workspace) {
  if (workspace.activeView !== 'harness' || workspace.progress !== null) return false
  const session = workspace.session
  if (session === null) return true
  // pendingOpen/connecting mean a connect is queued or running: the loading
  // panel owns the stage from the moment the user hits 保存并连接.
  if (workspace.pendingOpen === true || session.connecting === true) return false
  return session.connection.status.state === 'idle'
}

/** Show one top-level workspace view: harness or the settings panel. */
function setWorkspaceView(workspace, view) {
  // Which settings section to ANCHOR on, or null for "open at the top".
  //
  // Only an entry whose semantic is "connect" anchors on 连接 — the terminal
  // launcher, 「连接设置」, the terminal badge, a failed connect's 连接设置.
  // A plain 设置 entry (the frame's 设置 tab, tray 设置…) is a request to
  // look at settings, not at any one section, so it opens at the top and
  // 更新 — first in reading order — is what the user sees.
  const isSettingsView = view !== 'harness'
  const anchor = view === 'connection' || view === 'updates' ? view : null
  workspace.activeView = isSettingsView ? 'settings' : 'harness'
  if (isSettingsView) {
    workspace.harnessView.setVisible(false)
    const deviceKey = workspace.session === null ? candidateDeviceKey() : workspace.deviceKey
    workspace.setupDialog.setDeviceKey(deviceKey, anchor)
    workspace.setupDialog.open(anchor)
    layoutWorkspaceViews(workspace)
  } else {
    workspace.setupDialog.close()
    const session = workspace.session
    const url = session === null ? '' : session.connection.url()
    if (harnessShowsConnectionForm(workspace)) {
      // Nothing to show yet: the shell frame renders the terminal launcher
      // natively (state.connForm + state.devices); no embedded view needed.
      workspace.harnessView.setVisible(false)
      sendWorkspaceState(workspace)
    } else if (session !== null && session.connection.status.state === 'ready' && url !== '') {
      syncWorkspaceHarness(workspace, session)
    } else {
      updateHarnessVisibility(workspace)
    }
  }
  sendWorkspaceState(workspace)
  if (windowManager !== null) windowManager.touch(workspace)
  refreshTrayAndMenu()
}

function createBrowserWindow(bounds = null) {
  const win = new BrowserWindow({
    width: bounds?.width ?? 1320,
    height: bounds?.height ?? 900,
    ...(bounds?.x !== undefined && bounds?.y !== undefined ? { x: bounds.x, y: bounds.y } : {}),
    minWidth: 900,
    minHeight: 600,
    title: 'DSH',
    icon: path.join(BUILD_DIR, 'icon.png'),
    show: false,
    // macOS: pass the click that activates an unfocused window straight
    // through to the harness below it. Without this, the first click on an
    // inactive workspace window only focuses the window and is swallowed, so
    // the harness icon/button the user aimed at needs a second click.
    acceptFirstMouse: true,
    // The shell frame is the window's only titlebar on both platforms, but
    // the native chrome it must coexist with differs:
    //
    //  macOS    hiddenInset keeps the traffic lights and lets the shell pad
    //           around them (trafficLightPosition). The frame draws the title.
    //  Windows  hidden + titleBarOverlay puts the native min/max/close cluster
    //           in the top-right and keeps the shell's own bar as the
    //           draggable strip. The overlay takes a transparent background so
    //           a dark frame never carries a white caption band.
    ...(IS_MAC
      ? {
          titleBarStyle: 'hiddenInset',
          // Electron's default traffic-light placement already sits optically
          // right in a hiddenInset bar, so this stays at the values the shell
          // shipped with. Moving y with the frame height pushed the buttons
          // down instead of centring them — leave the native default alone.
          trafficLightPosition: { x: 18, y: 15 },
        }
      : {
          titleBarStyle: 'hidden',
          titleBarOverlay: {
            color: 'rgba(0,0,0,0)',
            symbolColor: nativeTheme.shouldUseDarkColors ? '#f5f5f7' : '#1c1c1e',
            height: SHELL_FRAME_HEIGHT,
          },
        }),
    webPreferences: {
      preload: SHELL_PRELOAD,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // Keep Electron's default background throttling on every view. A single
      // opt-out keeps the entire hidden window compositing frames.
    },
  })
  // Windows/Linux: keep the application menu (so Ctrl+N / Ctrl+, accelerators
  // work) but never paint its bar — the frameless shell frame owns the top
  // edge. Alt still reveals it, which is the platform convention.
  if (!IS_MAC) {
    win.setMenuBarVisibility(false)
    win.setAutoHideMenuBar(true)
  }
  // The shell owns the title: it shows `DSH-[终端]-地址`, not the page title.
  win.on('page-title-updated', event => event.preventDefault())
  // The frame needs to know which native chrome it is padding around: macOS
  // keeps ~84px clear on the left for the traffic lights, while Windows puts
  // its window controls on the RIGHT and needs that inset there instead.
  win.loadFile(SHELL_HTML, { query: { theme: currentTheme(), platform: platformName() } })
  return win
}

function activeWorkspace() {
  const focused = BrowserWindow.getFocusedWindow()
  if (focused !== null && !focused.isDestroyed()) {
    for (const workspace of workspaces.values()) {
      if (workspace.window === focused) return workspace
    }
  }
  for (const workspace of workspaces.values()) {
    if (workspace.window !== null && !workspace.window.isDestroyed() && workspace.window.isVisible()) {
      return workspace
    }
  }
  if (windowManager !== null) {
    const lastActive = windowManager.lastActiveWorkspace(workspaces)
    if (lastActive !== null) return lastActive
  }
  return workspaces.values().next().value ?? null
}

/**
 * Resolve the workspace that OWNS an IPC sender, with no fallback.
 *
 * A `WebContentsView`'s sender may or may not resolve through
 * `BrowserWindow.fromWebContents` (it returns `null` for a view's contents on
 * some Electron builds), so the two embedded views are matched on their own
 * webContents as well. Returns null when nothing matches, which lets the caller
 * decide how to degrade.
 * @param {import('electron').WebContents} sender
 * @returns {object|null} the owning workspace, or null.
 */
function workspaceOwning(sender) {
  if (sender === null || sender === undefined) return null
  const win = BrowserWindow.fromWebContents(sender)
  if (win !== null && win !== undefined && !win.isDestroyed()) {
    for (const workspace of workspaces.values()) {
      if (workspace.window === win) return workspace
    }
  }
  for (const workspace of workspaces.values()) {
    if (workspace.setupDialog.webContents === sender) return workspace
    if (workspace.harnessView !== null
      && workspace.harnessView !== undefined
      && !workspace.harnessView.webContents.isDestroyed()
      && workspace.harnessView.webContents === sender) return workspace
  }
  return null
}

/** Resolve the workspace that owns an IPC sender (frame, settings, or harness view). */
function workspaceForEvent(event) {
  return workspaceOwning(event.sender) ?? activeWorkspace()
}

/** Return `workspace`, or the focused workspace, or a fresh local window. */
function withWorkspace(workspace) {
  return workspace ?? activeWorkspace() ?? createInitialWorkspace()
}

/**
 * Make the workspace's harness view follow one session WITHOUT changing the
 * active view and WITHOUT raising/focusing the window. When the user is on
 * connection/settings, the harness URL is prepared in the background so the
 * later click on Harness is instant; when the harness view is already
 * front-most, it loads/updates in place. `keepPending` is set by paths that
 * call connectSession right after: pendingOpen must stay true through this
 * sync so the harness tab keeps the loading panel instead of flashing the
 * connection form until the connection status flips.
 */
function syncWorkspaceHarness(workspace, session, keepPending = false) {
  if (!keepPending) workspace.pendingOpen = false
  if (session.connection.status.state !== 'ready') {
    updateHarnessVisibility(workspace)
    return
  }
  const url = session.connection.url()
  if (workspace.loadedUrl !== url || workspace.loadError !== '') {
    loadHarnessUrl(workspace, url)
  } else {
    updateHarnessVisibility(workspace)
  }
}

function connectSession(session) {
  if (session.connecting) return session.connectionTaskPromise ?? Promise.resolve()
  session.connecting = true
  const task = Promise.resolve(session.connection.connect()).then(
    () => {
      session.connecting = false
      session.connection.log(`连接流程结束，状态：${session.connection.status.state}`)
      reconcileMachineIdentity(session)
    },
    (error) => {
      session.connecting = false
      // `connect()` reports its own failures through status + the
      // 'connect-failed' event, so reaching here means something OUTSIDE that
      // try block broke (a listener, identity reconciliation, …). Swallowing it
      // left the UI on "正在连接" with a frozen log and no pending handles —
      // the exact signature of a hang. Always leave a trace.
      session.connection.log(`✗ 连接流程异常：${String((error && error.message) || error)}`)
      session.connecting = false
    },
  ).finally(() => {
    if (session.connectionTaskPromise === task) session.connectionTaskPromise = null
  })
  session.connectionTaskPromise = task
  return task
}



/**
 * Merge one ssh alias device into its machine identity device. When the
 * machine device already exists, its ssh entry (the active connection's host)
 * is preserved and only the `update` section is merged; otherwise the alias's
 * whole document becomes the machine device. Any live session keyed by the
 * alias is re-homed onto `machine:<id>`.
 * @returns true when the device map changed.
 */
function mergeAliasIntoMachine(aliasKey, machineId) {
  const current = settingsDocument.devices[aliasKey]
  if (current === undefined) return false
  const targetKey = `machine:${machineId}`
  if (aliasKey === targetKey) return false

  const existing = settingsDocument.devices[targetKey]
  const devices = { ...settingsDocument.devices }
  delete devices[aliasKey]

  if (existing !== undefined) {
    devices[targetKey] = {
      ...existing,
      machineId,
      // The ssh entry must stay the CURRENTLY-connected one, not the old one
      // recorded on the existing machine device. After this merge the session
      // re-reads settings through the machine key, and every remote command
      // (`remoteRun`) dials `ssh.host`. Keeping the stale entry (e.g. the
      // public `home4`) while the user actually connected over LAN (`ubuntu`)
      // would point every follow-up ssh at an unreachable address.
      ssh: { ...existing.ssh, ...current.ssh },
      update: mergeUpdates(existing.update, current.update),
    }
  } else {
    devices[targetKey] = { ...current, machineId }
  }

  const activeDeviceId = settingsDocument.activeDeviceId === aliasKey
    ? targetKey
    : settingsDocument.activeDeviceId

  settingsDocument = persistDocument({
    activeDeviceId,
    devices,
    toolPaths: settingsDocument.toolPaths,
  })

  const aliasSession = sessions.get(aliasKey)
  if (aliasSession !== undefined) {
    sessions.delete(aliasKey)
    const targetSessionExisting = sessions.get(targetKey)
    if (targetSessionExisting !== undefined && targetSessionExisting !== aliasSession) {
      // The canonical machine session already exists. One terminal keeps one
      // bound window: move alias windows over only when the target session has
      // no window yet; otherwise detach the alias windows back to choosers and
      // switch focus to the already-open machine window.
      let focusTarget = null
      for (const workspace of [...aliasSession.windows]) {
        aliasSession.windows.delete(workspace)
        if (targetSessionExisting.windows.size === 0) {
          workspace.deviceKey = targetKey
          workspace.session = targetSessionExisting
          workspace.progress = targetSessionExisting.progress
          targetSessionExisting.windows.add(workspace)
          if (targetSessionExisting.connection.status.state === 'ready') {
            workspace.pendingOpen = false
            loadHarnessUrl(workspace, targetSessionExisting.connection.url())
          } else {
            workspace.pendingOpen = true
            connectSession(targetSessionExisting)
          }
          if (workspace.window !== null && !workspace.window.isDestroyed()) {
            workspace.window.setTitle(workspaceTitle(workspace))
            sendWorkspaceState(workspace)
          }
        } else {
          // Same-terminal connection is only a WINDOW SWITCH: keep the current
          // window as a detached chooser instead of closing it, and focus the
          // window that was already bound to this machine.
          workspace.session = null
          workspace.deviceKey = null
          workspace.pendingOpen = false
          workspace.loadedUrl = ''
          workspace.harnessReady = false
          workspace.loadError = ''
          workspace.progress = null
          workspace.harnessView.setVisible(false)
          workspace.harnessView.webContents.loadURL('about:blank')
          setWorkspaceView(workspace, 'connection')
          focusTarget = [...targetSessionExisting.windows][0] ?? focusTarget
        }
      }
      if (focusTarget !== null) presentWorkspace(focusTarget)
      if (aliasSession.windows.size === 0) void abandonSession(aliasSession)
    } else {
      aliasSession.key = targetKey
      sessions.set(targetKey, aliasSession)
      for (const workspace of aliasSession.windows) workspace.deviceKey = targetKey
    }
  }
  // Reload the machine device's live settings state so a merge immediately
  // refreshes the update rows after the alias's session is re-homed.
  const targetSession = sessions.get(targetKey)
  if (targetSession !== undefined && targetSession.updateManager !== null) {
    targetSession.updateManager.settings = targetSession.connection.getSettings()
    targetSession.updateManager.reloadComponents()
  }
  return true
}

/**
 * After a successful ssh connect, reconcile the session's device onto its
 * machine identity. Two aliases reaching the same `~/.dsh` (e.g. `ubuntu` over
 * LAN and `home4` over the public network) share one machine id; the current
 * connection's alias device is upgraded/merged into the `machine:<id>` device
 * so its update sources are keyed by the terminal, not by the network entry.
 * Historical multi-alias data is migrated out-of-band, not auto-scanned here.
 */
function reconcileMachineIdentity(session) {
  const machineId = session.connection.machineId
  if (machineId === null || machineId === undefined || machineId === '' || session.key === 'local') return
  const targetKey = `machine:${machineId}`
  if (session.key === targetKey) return

  if (mergeAliasIntoMachine(session.key, machineId)) {
    routeSessionLine(session, `终端身份已归一：${targetKey}`)
    refreshTrayAndMenu()
    for (const workspace of session.windows) {
      if (workspace.window !== null && !workspace.window.isDestroyed()) {
        workspace.window.setTitle(workspaceTitle(workspace))
        sendWorkspaceState(workspace)
      }
    }
  }
}

/** Find another LIVE window already bound to one terminal (VS Code-style single instance). */
function boundWorkspaceFor(deviceKey, excludeWorkspace = null) {
  const session = sessions.get(deviceKey)
  if (session !== undefined) {
    for (const workspace of session.windows) {
      if (workspace === excludeWorkspace) continue
      if (workspace.window === null || workspace.window.isDestroyed()) continue
      if (workspace.userClosed === true) continue
      if (workspace.deviceKey !== deviceKey) continue
      return workspace
    }
  }
  for (const workspace of workspaces.values()) {
    if (workspace === excludeWorkspace) continue
    if (workspace.deviceKey !== deviceKey) continue
    if (workspace.window === null || workspace.window.isDestroyed()) continue
    if (workspace.userClosed === true) continue
    return workspace
  }
  return null
}

/** Present one workspace and make it the active window. */
function presentWorkspace(workspace) {
  if (workspace === null || workspace.window === null || workspace.window.isDestroyed()) return workspace
  presentWindow(workspace.window)
  if (windowManager !== null) windowManager.markActive(workspace)
  return workspace
}

/**
 * For terminal-scoped menu/tray actions, a detached window is only a chooser:
 * when the candidate terminal is already open in another window, focus that
 * window instead of creating a second bound instance.
 */
/** Destroy closed ghost windows after the current window has bound the terminal. */
function destroyClosedTerminalWindows(session, keepWorkspace) {
  for (const other of [...session.windows]) {
    if (other !== keepWorkspace && other.userClosed === true) destroyWorkspaceWindow(other)
  }
}

/** Force-close one workspace window (its close handler normally hides). */
function destroyWorkspaceWindow(workspace) {
  const win = workspace.window
  if (win === null || win.isDestroyed()) {
    disposeWorkspace(workspace)
    return
  }
  win.destroy()
}

function openWorkspaceWindow(workspace) {
  const session = workspace.session
  if (session === null) return
  if (session.connection.status.state === 'ready') {
    syncWorkspaceHarness(workspace, session)
    return
  }
  workspace.pendingOpen = true
  if (session.connection.getSettings().mode === 'ssh') startWithSettings(workspace)
  else connectSession(session)
}

/** The device the first/recovered window should bind to on launch. */
function defaultWorkspaceDeviceKey() {
  if (windowManager !== null) {
    const last = windowManager.lastActiveDeviceKey()
    if (hasDevice(settingsDocument.devices, last)) return last
  }
  return candidateDeviceKey()
}

function deviceSettingsComplete(deviceKey) {
  const view = settingsViewFor(deviceKey)
  return view.mode === 'local' ? view.local.repoDir !== '' : view.ssh.host !== ''
}

/**
 * Create the startup/first window: bind to the current terminal and connect
 * it (initializing the harness when needed). Additional windows go through
 * actions.newWindow and start DETACHED instead.
 */
function createInitialWorkspace() {
  const deviceKey = defaultWorkspaceDeviceKey()
  const workspace = createWorkspace(deviceKey, { autoOpen: false })
  if (deviceSettingsComplete(deviceKey)) startWithSettings(workspace)
  else {
    // Incomplete first-run config: open the harness tab straight onto the
    // embedded connection form — the whole journey stays on one stage.
    workspace.pendingOpen = false
    setWorkspaceView(workspace, 'harness')
  }
  return workspace
}

function createWorkspace(deviceKey = null, options = {}) {
  const detached = deviceKey === null
  const session = detached ? null : sessionFor(deviceKey)
  const boundsKey = detached ? candidateDeviceKey() : deviceKey
  const bounds = windowManager === null ? null : windowManager.boundsFor(boundsKey)
  const win = createBrowserWindow(bounds)
  const harnessView = new WebContentsView({
    webPreferences: {
      // The only desktop bridge the web app may see: the directory-picker
      // seam. The harness prefers THIS over its Host-side osascript chooser
      // whenever `__DSH_DIRECTORY_PICKER__` exists; without it the panel is
      // owned by a non-frontmost helper app and the first click is swallowed
      // by activation. See harness-preload.js / picker.js.
      preload: HARNESS_PRELOAD,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  win.contentView.addChildView(harnessView)
  harnessView.setVisible(false)
  harnessView.webContents.on('page-title-updated', event => event.preventDefault())
  harnessView.webContents.loadURL('about:blank')

  const workspace = {
    id: nextWorkspaceId,
    deviceKey,
    session,
    window: win,
    harnessView,
    setupDialog: new SetupDialog(win, { getTheme: () => currentTheme() }),
    pendingOpen: session !== null,
    activeView: options.initialView !== undefined ? options.initialView : 'harness',
    loadedUrl: '',
    harnessReady: false,
    loadError: '',
    // Boot-watch bookkeeping (see scheduleBootWatch): the pending probe, the
    // sequence that identifies it, and how many automatic reloads this URL has
    // already used up.
    bootWatchTimer: null,
    bootWatchSeq: 0,
    bootReloads: 0,
    bootReloadedUrl: '',
    progress: session === null ? null : session.progress,
    // True while the user closed this window with the red button. Closed
    // windows remain alive for taskbar/Dock restore, but must NOT count as the
    // terminal's open window for same-terminal save/switch decisions.
    userClosed: false,
  }
  nextWorkspaceId += 1
  workspaces.set(workspace.id, workspace)
  if (session !== null) session.windows.add(workspace)
  win.setTitle(workspaceTitle(workspace))

  win.once('ready-to-show', () => {
    layoutWorkspaceViews(workspace)
    sendWorkspaceState(workspace)
    if (windowManager !== null) windowManager.touch(workspace)
    win.show()
    refreshTrayAndMenu()
    if (options.initialView !== undefined) {
      setWorkspaceView(workspace, options.initialView)
    } else if (options.autoOpen !== false) {
      openWorkspaceWindow(workspace)
    }
  })
  win.on('resize', () => {
    layoutWorkspaceViews(workspace)
    if (windowManager !== null) windowManager.touch(workspace)
  })
  win.on('move', () => {
    if (windowManager !== null) windowManager.touch(workspace)
  })
  win.on('focus', () => {
    if (windowManager !== null) windowManager.markActive(workspace)
    refreshTrayAndMenu()
    if (workspace.session !== null && workspace.activeView === 'harness') {
      focusViewInKeyWindow(win, workspace.harnessView === null ? null : workspace.harnessView.webContents)
    }
  })
  win.on('show', () => {
    workspace.userClosed = false
    refreshTrayAndMenu()
  })
  win.on('close', event => {
    if (!quitting) {
      event.preventDefault()
      workspace.userClosed = true
      if (windowManager !== null) windowManager.touch(workspace)
      win.hide()
      refreshTrayAndMenu()
    }
  })
  win.on('closed', () => disposeWorkspace(workspace))
  // Confine the harness view to the loopback service URL: popups and external
  // navigations go to the system default browser, never into a new in-app
  // window (see installHarnessNavigationGuard).
  installHarnessNavigationGuard(workspace)
  win.webContents.on('did-fail-load', (_event, code, description) => {
    if (session !== null) {
      session.connection.log('[window] frame load failed ' + code + ' ' + description)
    }
  })
  // A MAIN-frame navigation means the harness document itself is being
  // replaced, so the view is no longer showing a loaded page. Tracked here
  // (not in did-start-loading) because that event fires for SUB-FRAME loads
  // too — see the did-start-loading handler below.
  harnessView.webContents.on('did-start-navigation', details => {
    if (!details.isMainFrame || details.isSameDocument) return
    if (workspace.loadedUrl === '') return
    // Snapshot readiness BEFORE clearing it: a navigation denied in
    // `will-navigate` (which fires after this event) needs to know whether a
    // harness document was on screen to restore the view. See
    // restoreHarnessAfterBlockedNav.
    workspace.blockedNavRestore = workspace.harnessReady === true && workspace.loadError === ''
    workspace.harnessReady = false
  })
  harnessView.webContents.on('did-start-loading', () => {
    if (workspace.loadedUrl === '') return
    // Sub-frames must not disturb the harness's readiness.
    //
    // Measured: `did-start-loading` fires for ANY frame's load, including an
    // iframe belonging to a plugin panel (the sidebar's file preview). Such a
    // load is allowed through — it is the plugin's own content, not an
    // external page — so it never produces a top-level `did-finish-load`.
    // Clearing `harnessReady` here therefore stranded the flag at false and
    // left the shell's loading panel covering the harness permanently.
    // Only a main-frame navigation (tracked above) drops readiness; this
    // handler just refreshes what is on screen.
    updateHarnessVisibility(workspace)
  })
  harnessView.webContents.on('did-finish-load', () => {
    if (workspace.loadedUrl === '') return
    workspace.harnessReady = true
    workspace.loadError = ''
    // The load the snapshot was guarding has completed; drop it so a later,
    // unrelated blocked navigation cannot reuse a stale answer.
    workspace.blockedNavRestore = undefined
    updateHarnessVisibility(workspace)
    // A finished HTTP load is not a finished BOOT: the harness frontend boots
    // its plugin graph after `did-finish-load` and can fail there ("Failed to
    // load plugins"). Nothing in the DOM lifecycle reports that to the shell,
    // so without this probe the shell would keep showing the dead boot card
    // forever — measured after a harness upgrade, where the window had
    // committed the old page while the service was being replaced.
    scheduleBootWatch(workspace)
  })
  harnessView.webContents.on('did-fail-load', (_event, code, description, _url, isMainFrame) => {
    if (!isMainFrame || code === -3 || workspace.loadedUrl === '') return
    workspace.harnessReady = false
    workspace.loadError = description
    workspace.blockedNavRestore = undefined
    if (workspace.session !== null) {
      workspace.session.connection.log('[window] load failed ' + code + ' ' + description)
    }
    updateHarnessVisibility(workspace)
  })

  return workspace
}

function disposeWorkspace(workspace) {
  const session = workspace.session
  cancelBootWatch(workspace)
  if (windowManager !== null) windowManager.touch(workspace)
  if (session !== null) session.windows.delete(workspace)
  workspace.setupDialog.close()
  for (const view of [workspace.harnessView, workspace.setupDialog.view]) {
    if (view !== null && view !== undefined && !view.webContents.isDestroyed()) {
      try {
        view.webContents.close()
      } catch {
      }
    }
  }
  workspace.window = null
  workspaces.delete(workspace.id)
  // Cancel in-flight work and release locks before tearing down an orphaned
  // remote session. Local sessions stay resident; a detached artifact worker
  // keeps running and the next local window observes its status.
  if (session !== null && session.windows.size === 0 && quitting === false) void abandonSession(session)
  refreshTrayAndMenu()
}

/** Move a workspace to another device session (or out of the detached state). */
function attachWorkspace(workspace, deviceKey) {
  if (workspace.session !== null && workspace.deviceKey === deviceKey) return workspace.session
  const previous = workspace.session
  if (previous !== null) {
    previous.windows.delete(workspace)
    // Do not stop/cancel here: save flows cancel busy work and abandon the
    // previous session only after the new binding is in place.
  }

  const session = sessionFor(deviceKey)
  workspace.deviceKey = deviceKey
  workspace.session = session
  workspace.pendingOpen = true
  workspace.loadedUrl = ''
  workspace.harnessReady = false
  workspace.loadError = ''
  workspace.progress = session.progress
  session.windows.add(workspace)
  workspace.harnessView.setVisible(false)
  workspace.harnessView.webContents.loadURL('about:blank')
  if (windowManager !== null) windowManager.touch(workspace)
  if (workspace.window !== null && !workspace.window.isDestroyed()) {
    workspace.window.setTitle(workspaceTitle(workspace))
    sendWorkspaceState(workspace)
  }
  return session
}


/** Reload every window attached to one session after its service restarts. */
function reloadSessionWindows(session) {
  const url = session.connection.url()
  for (const workspace of session.windows) {
    if (workspace.window === null || workspace.window.isDestroyed()) continue
    // Reload the CURRENT service URL, not whatever the harness view happened
    // to have committed. A restart may move the service to a new OS-chosen
    // port (`--port 0`), and reloadIgnoringCache() would re-request the stale
    // URL — a dead page that surfaces as a white harness view and, for a
    // window created mid-update, leaves its WebContentsView in a reload loop
    // that swallows the shell frame's top button clicks. loadHarnessUrl re-
    // hides the view and shows the loading panel until did-finish-load, so
    // every window (including one born from about:blank) settles on the right
    // page instead of staying stuck.
    workspace.pendingOpen = false
    // If the status event already started this exact URL, don't abort that
    // navigation with a second loadURL call. Same-URL loads only happen when
    // the page is actually settled and this is an explicit post-update reload.
    const inFlight = workspace.loadedUrl === url
      && workspace.harnessReady === false
      && workspace.loadError === ''
    if (inFlight === false) loadHarnessUrl(workspace, url)
  }
}

// ── menu / tray ──────────────────────────────────────────────────────────────

function activeSession() {
  const workspace = activeWorkspace()
  return workspace === null ? null : workspace.session
}

function idleStatus() {
  return { state: 'idle', mode: 'local', url: '', detail: '未连接', serviceOwner: 'none' }
}

function activeStatus() {
  const session = activeSession()
  return session === null ? idleStatus() : session.connection.status
}

function activeSettingsView() {
  const workspace = activeWorkspace()
  if (workspace === null) return settingsViewFor(candidateDeviceKey())
  const view = settingsViewFor(workspace.deviceKey)
  return workspace.session === null ? { ...view, detached: true } : view
}

function activeUpdateSummary() {
  const session = activeSession()
  if (session === null) return { availableCount: 0, lastCheckAt: '', channel: '' }
  const view = settingsViewFor(session.key)
  const snapshot = session.updateManager.snapshot()
  return {
    availableCount: snapshot.available.length,
    externalDsh: snapshot.externalDsh,
    updating: snapshot.updating === true || session.workerPollTimer !== null,
    cancelling: session.cancelRequested === true,
    channel: snapshot.channel ?? '',
    lastCheckAt: view.update?.lastCheckAt ?? '',
  }
}

function refreshMenu() {
  const workspace = activeWorkspace()
  const session = workspace === null ? null : workspace.session
  // macOS: the application menu IS the menu bar, and it is where 连接/更新
  // live. Windows/Linux attach the menu to each WINDOW instead (see the
  // `autoHideMenuBar` + `setMenuBarVisibility(false)` pair in
  // createBrowserWindow): the commands and their accelerators stay live, but
  // no menu bar paints over the frameless shell frame.
  Menu.setApplicationMenu(buildMenu({
    actions,
    getStatus: () => session === null ? idleStatus() : session.connection.status,
    getSettings: () => activeSettingsView(),
    // The menu acts on the ACTIVE terminal, so its busy state is that
    // terminal's alone — a build on another terminal must not grey it out.
    isBusy: () => session !== null && isSessionBusy(session),
    isUpdating: () => session !== null && isSessionUpdating(session),
    getUpdateSummary: () => activeUpdateSummary(),
  }))
}

/**
 * macOS Dock right-click menu. Do NOT add our own window list here: macOS
 * already renders the native window list above this custom menu, and adding
 * the workspaces again produced two groups (native titles with URLs + our
 * terminal-only labels).
 */
function refreshDockMenu() {
  // macOS only: Windows has no dock, and its taskbar jump list is not a menu
  // the shell can populate from here.
  if (app.dock === undefined || app.dock === null) return
  if (!IS_MAC) return
  try {
    app.dock.setMenu(Menu.buildFromTemplate([
      { label: '打开 Harness', click: () => actions.openMain() },
      { type: 'separator' },
      { label: '新建窗口', click: () => actions.newWindow() },
    ]))
  } catch {
    // Dock menu is cosmetic on macOS.
  }
}

function refreshTrayAndMenu() {
  if (trayController !== null) trayController.update(activeStatus(), activeSettingsView())
  refreshMenu()
  refreshDockMenu()
}

/** Broadcast one session snapshot to its windows and the shared menu/tray. */
function broadcastSession(session) {
  if (session.updateManager === null) return
  const snapshot = session.updateManager.snapshot()
  for (const workspace of session.windows) {
    workspace.setupDialog.state(snapshot)
    sendWorkspaceState(workspace)
  }
  refreshTrayAndMenu()
}

// ── connection / update lifecycle helpers ───────────────────────────────────

function onSessionStatus(session, status) {
  for (const workspace of session.windows) {
    if (workspace.window === null || workspace.window.isDestroyed()) continue
    // Drop a stale CONNECT-FAILURE banner as soon as the terminal stops being
    // in the error state. The banner is installed by onSessionConnectFailed and
    // pinned on the workspace; nothing used to remove it, so a successful
    // automatic retry (status → ready) left it on screen permanently.
    // `updateHarnessVisibility` requires `progress === null` before it will show
    // the web view and the shell frame prefers `progress` over `connState`, so
    // the harness tab kept rendering "连接失败" over a perfectly live service
    // while the settings panel — which reads the connection status, not the
    // banner — correctly reported 已连接. Two surfaces of one session
    // contradicted each other. Keyed by `kind` on purpose: an init/update
    // banner is a real blocking task and must NOT be cleared by a status
    // transition.
    if (status.state !== 'error' && workspace.progress !== null
      && workspace.progress.kind === CONNECT_FAILED_BANNER) {
      if (session.progress !== null && session.progress.kind === CONNECT_FAILED_BANNER) {
        session.progress = null
      }
      workspace.progress = null
    }
    workspace.window.setTitle(workspaceTitle(workspace))
    sendWorkspaceState(workspace)
    workspace.setupDialog.send('dialog:live', {
      state: status.state,
      url: status.url,
      detail: status.detail,
    })
    if (status.state === 'ready' && (workspace.pendingOpen || workspace.loadedUrl === '')) {
      // Do not yank the user out of connection/settings and do not raise a
      // background window: sync the harness URL in the current view context.
      //
      // `loadedUrl === ''` matters as much as `pendingOpen` here. A connect
      // that FAILED left the tab with nothing loaded, and onSessionConnectFailed
      // clears `pendingOpen`; when the automatic retry then succeeded, this
      // branch was skipped entirely and the shell never pointed the harness
      // view at the (now live) URL — it sat on the failure panel forever.
      syncWorkspaceHarness(workspace, session)
    } else if (status.state === 'ready' && workspace.loadedUrl !== status.url) {
      // A restarted service may report a new OS-chosen port. Reload in place
      // without yanking focus from the window the user is actually using.
      loadHarnessUrl(workspace, status.url)
    } else {
      updateHarnessVisibility(workspace)
    }
  }
  if (status.state === 'ready') {
    clearTimeout(session.autoReconnectTimer)
    session.autoReconnectTimer = null
    session.autoReconnectAttempts = 0
    scheduleAutoCheck(session)
  }
  refreshTrayAndMenu()
}

function onSessionConnectFailed(session, error) {
  session.autoReconnectAttempts += 1
  const detail = String(error.message || error)
  // ALWAYS say why. The old code retried twice in silence and only then showed
  // a MODAL dialog, so a first-run failure looked exactly like a hang: the
  // loading panel kept counting "已等待 Ns" over a log that never mentioned the
  // error. That is what a clean Windows machine showed when no node was found —
  // the message existed the whole time but never reached the UI.
  session.connection.log(`✗ 连接失败：${detail}`)
  // Surface it in the loading panel too (it renders the ring through
  // shell:log-dump), so the reason is visible without opening the log file.
  const progress = {
    kind: CONNECT_FAILED_BANNER,
    tone: 'error',
    title: '连接失败',
    status: detail,
    // `retry-connect` is the action the shell actually handles (see the
    // 'retry-connect' case): it rebinds the terminal and resumes the connect
    // journey on the harness tab. This used to say `reconnect`, which no case
    // matches, so the failure banner's 重试 button did nothing at all — the
    // user saw a dead button over an error whose own auto-retry had a 10s delay.
    actions: [{ label: '重试', name: 'retry-connect', primary: true }, { label: '关闭', name: 'dismiss-progress' }],
  }
  for (const workspace of session.windows) {
    // `pendingOpen` pins the harness tab on the loading panel. Left set after a
    // failure it keeps the "正在连接 · 已等待 N 秒" counter running over a connect
    // that already died — the exact "looks hung forever" symptom. The failure
    // banner above replaces it.
    workspace.pendingOpen = false
    setProgress(workspace, progress)
  }
  if (session.autoReconnectAttempts <= 2) {
    const delay = session.autoReconnectAttempts * 10_000
    session.connection.log(`${delay / 1000} 秒后自动重试（第 ${session.autoReconnectAttempts}/2 次）…`)
    clearTimeout(session.autoReconnectTimer)
    session.autoReconnectTimer = setTimeout(() => {
      session.autoReconnectTimer = null
      // The session may have been stopped while the timer was pending (e.g.
      // the last window switched to another device); never resurrect an
      // unowned SSH session from a stale reconnect timer.
      if (sessions.get(session.key) !== session) return
      if (session.windows.size === 0 && session.key !== 'local') return
      if (session.connection.status.state === 'error') connectSession(session)
    }, delay)
    return
  }
  // Retries exhausted. A modal showErrorBox BLOCKS the main process and, on a
  // window the user is not looking at (or a minimized one), is indistinguishable
  // from a freeze. The loading panel above already carries the message and a
  // retry action, so log the final verdict instead of stealing focus.
  session.connection.log('自动重试已用尽，请检查上面的原因后手动重试。')
}

/** Present available updates as a desktop notification (falls back to a dialog). */
function notifyUpdatesAvailable(session, available) {
  const lines = available.map(row => `· ${row.title}：${row.summary}`).join('\n')
  const title = `DSH-[${terminalLabel(settingsViewFor(session.key))}]-${available.length} 个更新可用`
  const target = session.windows.values().next().value ?? activeWorkspace()
  const open = () => {
    if (target !== undefined && target !== null) {
      setWorkspaceView(target, 'updates')
      presentWindow(target.window)
      broadcastSession(session)
    }
  }
  if (Notification.isSupported()) {
    const notification = new Notification({ title, body: lines })
    notification.on('click', open)
    notification.show()
    return
  }
  dialog.showMessageBox({
    type: 'info',
    title: '发现更新',
    message: title,
    detail: lines,
    buttons: ['打开设置', '稍后'],
    defaultId: 0,
  }).then(result => {
    if (result.response === 0) open()
  })
}

/** One startup auto-check after a session reaches `ready`. */
function scheduleAutoCheck(session) {
  clearTimeout(session.autoCheckTimer)
  session.autoCheckTimer = null
  const view = settingsViewFor(session.key)
  if (view.update?.autoCheckOnLaunch === false) return
  session.autoCheckTimer = setTimeout(async () => {
    session.autoCheckTimer = null
    if (session.connection.status.state !== 'ready') return
    try {
      await trackSessionTask(session, session.updateManager.checkAll())
      const key = session.updateManager.notificationKey()
      const available = session.updateManager.snapshot().available
      if (key !== '' && key !== view.update.lastNotifiedKey) {
        saveUpdateForSession(session, { lastNotifiedKey: key })
        notifyUpdatesAvailable(session, available)
      }
    } catch (error) {
      routeSessionLine(session, `✗ 启动自动检查失败：${String(error.message || error)}`)
    }
  }, 2500)
}

/** Shared tail for panel-driven component updates. */
async function finishManagedUpdate(workspace, session, outcome) {
  if (outcome.ok && outcome.restarted) reloadSessionWindows(session)
  if (outcome.cancelled === true && session.progress !== null) {
    setSessionProgress(session, null)
  }
  broadcastSession(session)
}

function validateSettings(next) {
  if (next.mode === 'local') {
    if (next.local.repoDir === '') return '请填写仓库目录'
    if (!fs.existsSync(next.local.repoDir) && next.local.repoUrl === '') {
      return `仓库目录不存在：${next.local.repoDir}\n\n可填写「仓库地址」（git URL）让壳自动克隆，或改为已有的检出目录。`
    }
    return null
  }
  if (next.ssh.runtimeMode !== 'managed' && next.ssh.dshPath && !validPath(next.ssh.dshPath)) {
    return 'DSH 路径请填写绝对路径或以 ~/ 开头的路径。'
  }
  if (next.ssh.host === '') return '请选择 SSH 主机'
  if (!isSshConfigAlias(next.ssh.host) && parseTarget(next.ssh.host) === null) {
    return `SSH 主机无效（应为 ~/.ssh/config 别名或 user@host[:port]）：${next.ssh.host}`
  }
  return null
}

/** Connection-relevant parts of two normalized device documents. */
function sameDeviceConfig(a, b) {
  if (a.mode !== b.mode) return false
  if (a.mode === 'local') {
    return a.local.repoDir === b.local.repoDir
      && a.local.repoUrl === b.local.repoUrl
      && a.local.dshHome === b.local.dshHome
  }
  return a.ssh.host === b.ssh.host
    && a.ssh.runtimeMode === b.ssh.runtimeMode
    && a.ssh.dshPath === b.ssh.dshPath
    && a.ssh.remoteRepoUrl === b.ssh.remoteRepoUrl
    && a.ssh.remoteRepoDir === b.ssh.remoteRepoDir
    && a.ssh.remotePort === b.ssh.remotePort
    && a.ssh.localPort === b.ssh.localPort
}

// Resolve the SSH preference before any installer or service launch. A new
// alias can already have a preference under the same machine identity.
async function chooseSshRuntime(workspace, session, alive) {
  const connection = session.connection
  const view = settingsViewFor(session.key)
  session.runtimeChoice = null
  session.updateManager.settings = view
  const ssh = view.ssh
  if (ssh.runtimeMode !== 'ask') return true
  let choice
  let remember = true
  if (session.key.startsWith('ssh:') && !ssh.dshPath) {
    const id = await connection.readRemoteMachineId(ssh.host)
    if (!alive()) return false
    const saved = id && settingsDocument.devices[`machine:${id}`]?.ssh
    if (saved && saved.runtimeMode !== 'ask') {
      choice = { runtimeMode: saved.runtimeMode, dshPath: saved.dshPath }
    }
  }
  if (!choice) {
    const info = await probeRemoteDsh(view, (...args) => connection.remoteRun(...args))
    if (!alive()) return false
    if (!info) {
      if (ssh.dshPath) throw new Error('指定路径没有独立安装的 DSH，请检查路径或选择 Desktop 独立管理。')
      connection.log('未检测到独立安装的 DSH，继续检查托管环境。')
      return true
    }
    const answer = await dialog.showMessageBox(workspace.window, {
      type: 'question',
      title: '选择运行环境',
      message: `${ssh.host} 已安装 DSH ${info.version}`,
      detail: `${info.bin}  ·  Node.js ${info.nodeVersion}\n\n使用已有环境可跳过安装，版本由你维护。Desktop 独立管理会保留原有安装，另行管理更新和回滚。\n\n已运行的共享 Web 服务会继续运行。选择将在下次启动服务时生效。`,
      buttons: ['使用已有环境', 'Desktop 独立管理', '取消'],
      defaultId: 0, cancelId: 2, checkboxLabel: '记住此设备的选择', checkboxChecked: true,
    })
    if (!alive()) return false
    if (answer.response !== 0 && answer.response !== 1) {
      workspace.pendingOpen = false
      setProgress(workspace, null)
      setWorkspaceView(workspace, 'connection')
      return false
    }
    choice = { runtimeMode: answer.response === 0 ? 'existing' : 'managed', dshPath: ssh.dshPath || info.bin }
    remember = answer.checkboxChecked
  }
  if (remember) {
    const device = settingsDocument.devices[session.key]
    persistDevice(session.key, { ...device, ssh: { ...device.ssh, ...choice } })
    for (const attached of session.windows) attached.setupDialog.reload()
  } else {
    session.runtimeChoice = choice
  }
  session.updateManager.settings = connection.getSettings()
  session.updateManager.reloadComponents()
  broadcastSession(session)
  return true
}

/** Concurrent opens of a terminal share detection and the native chooser. */
function startWithSettings(workspace) {
  const session = workspace.session
  if (!session) return Promise.resolve()
  if (session.key === 'local') return trackSessionTask(session, startWithSettingsInner(workspace))
  if (session.initializing) return session.initializing
  if (session.connecting) return session.connectionTaskPromise
  session.connection.stopped = false
  setProgress(workspace, null)
  const task = startWithSettingsInner(workspace).finally(() => {
    if (session.initializing === task) session.initializing = null
  })
  session.initializing = task
  return trackSessionTask(session, task)
}

/** Run the initialization build when needed, then connect one workspace. */
async function startWithSettingsInner(workspace) {
  if (workspace.session === null) return
  const session = workspace.session
  // After every await, both the workspace binding AND the connection's
  // stopped flag must still hold: a user cancel (cancel-connect) during the
  // environment check or the build must not resurrect the connect chain.
  const alive = () => workspace.session === session && session.connection.stopped !== true
  let built = false
  // The build check can itself take 15-20s on an unreachable SSH host, and
  // before it there is NO other signal: log the phase so the loading panel's
  // log (and the wait counter) shows life from the first second.
  session.connection.log(`→ 连接 DSH-[${terminalLabel(settingsViewFor(session.key))}]：检查运行环境…`)
  // Every phase below is logged, because a stall between two of them used to be
  // completely silent: the loading panel kept counting seconds while the main
  // process had already finished (or thrown, and had the rejection swallowed).
  // These lines turn "stuck on 检查运行环境" into an answer.
  session.connection.log('[1/4] 读取设置…')
  try {
    if (settingsViewFor(session.key).mode === 'ssh') {
      if (!await chooseSshRuntime(workspace, session, alive) || !alive()) return
    }
    built = await session.connection.isBuilt()
    if (!alive()) return
    const view = session.connection.getSettings()
    if (!built && view.mode === 'ssh') {
      const state = await session.connection.readRemoteState(view)
      if (state && alive() && await session.connection.remoteProbePort(view, state.port)) {
        built = true
        session.connection.log('检测到正在运行的共享 DSH Web 服务，跳过安装。')
      }
    }
    const existing = usesExistingDsh(view)
    session.connection.log(`[2/4] ${existing ? '使用已有 DSH，跳过安装' : built ? '运行环境已就绪' : '未找到运行时，准备安装'}`)
  } catch (error) {
    if (settingsViewFor(session.key).mode === 'ssh') {
      if (!alive()) return
      workspace.pendingOpen = false
      session.connection.log(`运行环境检查失败：${error.message}`)
      setProgress(workspace, {
        tone: 'error', title: '无法确认远端运行环境', status: error.message,
        actions: [{ label: '重新检测', name: 'retry-connect', primary: true }, { label: '连接设置', name: 'open-connection' }],
      })
      return
    }
    // The local connection path can surface the underlying startup failure.
    session.connection.log(`构建检查失败：${error.message}`)
    if (!alive()) return
    workspace.pendingOpen = true
    syncWorkspaceHarness(workspace, session, true)
    connectSession(session)
    return
  }
  if (!alive()) {
    session.connection.log('[诊断] 会话已失效（stopped 或窗口已切换），连接链在此结束。')
    return
  }
  if (built === false) {
    const busyMessage = busyTaskMessage(session)
    if (busyMessage !== '') {
      syncWorkspaceHarness(workspace, session)
      setProgress(workspace, {
        title: '初始化构建',
        status: `${busyMessage} 稍后请从「更新 → 仅更新 Harness」重试。`,
      })
      return
    }
    // Keep pendingOpen true through the artifact attempt and the build
    // pipeline: without it the harness tab flashes the terminal launcher
    // while the registry query (seconds) is still in flight.
    workspace.pendingOpen = true
    syncWorkspaceHarness(workspace, session, true)
    // Phase 2/3: official artifact first — no checkout, no build, and the
    // worker survives shell quit.
    session.connection.log('[3/4] 查询官方预构建产物…')
    const usedWorker = await startArtifactUpdateIfPossible(session)
    session.connection.log(`[3/4] ${usedWorker ? '已交给后台下载任务' : '通过当前会话安装官方产物'}`)
    if (session.cancelRequested === true) return
    if (workspace.session !== session) {
      session.connection.log('[诊断] 窗口已切换到其他终端，连接链在此结束。')
      return
    }
    if (usedWorker) {
      setProgress(workspace, { title: '初始化（官方产物）', status: '正在后台下载官方预构建版…' })
      return
    }
    setProgress(workspace, {
      title: '初始化（官方产物）',
      status: '正在检查 Node.js 并安装官方产物…',
    })
    session.connection.log('[4/4] 安装官方产物…')
    // The first connection owns the service launch and SSH tunnel. Restarting
    // here would publish a URL whose tunnel connect() immediately tears down.
    const outcome = await session.updater.runPipeline({ restartAfterInstall: false })
    if (!alive()) {
      session.connection.log('[诊断] 构建结束后会话已失效，不再继续连接。')
      return
    }
    if (outcome.ok === false) {
      setProgress(workspace, {
        tone: 'error',
        title: '初始化失败',
        status: String(outcome.error?.message || outcome.error || '安装官方产物失败。'),
        actions: [{ label: '重试', name: 'run-init', primary: true }],
      })
      return
    }
    setProgress(workspace, null)
  }
  if (!alive()) {
    session.connection.log('[诊断] 准备连接前会话已失效，连接链在此结束。')
    return
  }
  session.connection.log('环境就绪，开始连接服务…')
  workspace.pendingOpen = true
  syncWorkspaceHarness(workspace, session, true)
  connectSession(session)
}

function runInit(workspace) {
  if (workspace.session === null) return Promise.resolve()
  if (settingsViewFor(workspace.session.key).mode === 'ssh') return startWithSettings(workspace)
  return trackSessionTask(workspace.session, runInitInner(workspace))
}

async function runInitInner(workspace) {
  if (workspace.session === null) return
  const session = workspace.session
  if (canStartBusyTask(session) === false) return
  const usedWorker = await startArtifactUpdateIfPossible(session)
  if (workspace.session !== session || session.cancelRequested === true) return
  if (usedWorker) {
    setProgress(workspace, { title: '初始化（官方产物）', status: '正在后台下载官方预构建版…' })
    return
  }
  setProgress(workspace, { title: '初始化（官方产物）', status: '正在检查 Node.js 并安装官方产物…' })
  const outcome = await session.updater.runPipeline({ restartAfterInstall: false })
  if (workspace.session !== session || session.connection.stopped === true) return
  if (outcome.ok) {
    setProgress(workspace, null)
    workspace.pendingOpen = true
    syncWorkspaceHarness(workspace, session, true)
    connectSession(session)
  } else {
    setProgress(workspace, {
      tone: 'error',
      title: '初始化失败',
      status: String(outcome.error?.message || outcome.error || '安装官方产物失败。'),
      actions: [{ label: '重试', name: 'run-init', primary: true }],
    })
  }
}

// ── user actions ────────────────────────────────────────────────────────────

/**
 * Build/update tasks are serialized PER TERMINAL, not globally. Local and each
 * remote machine build against their own checkout with their own CPU/network,
 * so one terminal's build never blocks another. Only the same terminal's
 * concurrent tasks (e.g. two windows of one device both updating) are gated.
 * The single global exception is app quit, which tears down every child.
 */
function isSessionBusy(session) {
  if (session === null || session === undefined) return false
  if (session.updater !== null && session.updater.busy) return true
  if (session.updateManager !== null && session.updateManager.busy) return true
  // The detached artifact worker is also a per-terminal task: another update
  // must not race it, but a same-config save may still attach to its progress.
  if (session.workerPollTimer !== null) return true
  return false
}

/**
 * Whether an update task is actually running for this terminal (as opposed
 * to a check or a plain restart). The cancel button/menu entry is only
 * enabled while this is true.
 */
function isSessionUpdating(session) {
  if (session === null || session === undefined) return false
  if (session.workerPollTimer !== null) return true
  if (session.updateManager !== null) return session.updateManager.snapshot().updating === true
  return false
}

function busyTaskMessage(session) {
  if (!isSessionBusy(session)) return ''
  const terminal = terminalLabel(settingsViewFor(session.key))
  return `${terminal} 正在构建或更新组件，请等待任务完成后再启动新的更新/构建。`
}

function canStartBusyTask(session) {
  if (session?.initializing) return false
  const message = busyTaskMessage(session)
  if (message === '') return true
  dialog.showErrorBox('任务执行中', message)
  return false
}

const actions = {
  newWindow() {
    // Additional windows are intentionally DETACHED: no session, no
    // auto-connect. They open on the harness tab, whose not-connected state
    // IS the embedded connection form — the whole journey stays on one
    // stage, and the window binds to a terminal only after the user saves.
    return createWorkspace(null, { initialView: 'harness' })
  },

  openMain(workspace) {
    const target = withWorkspace(workspace)
    if (target.session === null) {
      // Detached window: the harness tab's not-connected state IS the
      // connection form — that's the meaningful "main" surface here.
      setWorkspaceView(target, 'harness')
      presentWindow(target.window)
      return target
    }
    // Never gate this on a MODAL. "打开 Harness" is reachable from the tray
    // icon (a single click), the app menu and the dock. During startup the
    // connection is legitimately `connecting` for many seconds, so a user who
    // clicks the tray to see what is happening got a blocking dialog saying
    // "尚未连接 · 正在连接…" — which is not an error at all, and on Windows it
    // arrived repeatedly for a connection that then went on to succeed.
    //
    // Showing the harness tab is always the right answer: the shell frame
    // renders the loading panel (with live log and a cancel action) while
    // connecting, and the terminal launcher when idle. The window itself is
    // the status surface; no dialog is needed.
    setWorkspaceView(target, 'harness')
    presentWindow(target.window)
    return target
  },

  openSettings(workspace) {
    const target = withWorkspace(workspace)
    setWorkspaceView(target, 'connection')
    presentWindow(target.window)
    return target
  },

  openUpdates(workspace, focus = true) {
    const target = withWorkspace(workspace)
    if (target.session === null) {
      setWorkspaceView(target, 'connection')
      if (focus !== false) presentWindow(target.window)
      return target
    }
    setWorkspaceView(target, 'updates')
    broadcastSession(target.session)
    if (focus !== false) presentWindow(target.window)
    return target
  },

  reconnect(workspace) {
    const target = withWorkspace(workspace)
    if (target.session === null) {
      setWorkspaceView(target, 'connection')
      presentWindow(target.window)
      return target
    }
    if (!canStartBusyTask(target.session)) return target
    target.session.autoReconnectAttempts = 0
    target.pendingOpen = true
    if (target.session.connection.getSettings().mode === 'ssh') startWithSettings(target)
    else connectSession(target.session)
  },

  async resetBackend(workspace) {
    const target = withWorkspace(workspace)
    if (target.session === null) {
      setWorkspaceView(target, 'connection')
      presentWindow(target.window)
      return target
    }
    if (!canStartBusyTask(target.session)) return target
    try {
      const settings = target.session.connection.getSettings()
      if (usesExistingDsh(settings)) await target.session.connection.existingDsh(settings)
      await target.session.connection.resetService()
      target.pendingOpen = true
      target.session.autoReconnectAttempts = 0
      connectSession(target.session)
    } catch (error) {
      routeSessionLine(target.session, `✗ 重置后端服务失败：${String(error.message || error)}`)
      dialog.showErrorBox('重置后端服务失败', String(error.message || error))
    }
    return target
  },

  async rollbackHarness(workspace) {
    const target = withWorkspace(workspace)
    if (target.session === null) {
      setWorkspaceView(target, 'connection')
      presentWindow(target.window)
      return target
    }
    if (usesExistingDsh(target.session.connection.getSettings())) {
      dialog.showErrorBox('DSH 由你管理', EXTERNAL_UPDATE_HINT)
      return target
    }
    if (!canStartBusyTask(target.session)) return target
    const session = target.session
    const settings = settingsViewFor(session.key)
    try {
      const previous = settings.mode === 'ssh'
        ? await runtimeStore.rollbackRemoteRuntime(
          settings,
          (host, inner, options) => session.connection.remoteRun(host, inner, options),
        )
        : runtimeStore.rollbackLocalRuntime(settings)
      if (previous === null || previous === '') {
        dialog.showErrorBox('没有可回滚的版本', '至少成功构建过两个版本后，才会保留上一版本。')
        return target
      }
      routeSessionLine(session, `已回滚 Harness 运行时：current → ${previous}。正在重启后端…`)
      await session.connection.resetService()
      target.pendingOpen = true
      session.autoReconnectAttempts = 0
      connectSession(session)
    } catch (error) {
      routeSessionLine(session, `✗ 回滚 Harness 失败：${String(error.message || error)}`)
      dialog.showErrorBox('回滚失败', String(error.message || error))
    }
    return target
  },

  async checkUpdates(workspace) {
    const target = actions.openUpdates(workspace, false)
    if (target.session === null) {
      setWorkspaceView(target, 'connection')
      presentWindow(target.window)
      return target
    }
    if (!canStartBusyTask(target.session)) return target
    const session = target.session
    try {
      await trackSessionTask(session, session.updateManager.checkAll())
    } catch (error) {
      routeSessionLine(session, `✗ 检查更新失败：${String(error.message || error)}`)
    }
    broadcastSession(session)
  },

  async updateAll(workspace) {
    const target = actions.openUpdates(workspace, false)
    if (target.session === null) {
      setWorkspaceView(target, 'connection')
      presentWindow(target.window)
      return target
    }
    if (usesExistingDsh(target.session.connection.getSettings())) {
      dialog.showErrorBox('DSH 由你管理', EXTERNAL_UPDATE_HINT)
      return target
    }
    if (!canStartBusyTask(target.session)) return target
    const session = target.session
    routeSessionLine(session, '\n==> 更新 Harness')
    try {
      const outcome = await trackSessionTask(session, session.updateManager.updateAll())
      await finishManagedUpdate(target, session, outcome)
    } catch (error) {
      routeSessionLine(session, `✗ 更新 Harness 失败：${String(error.message || error)}`)
      broadcastSession(session)
    }
  },

  async updateAndRestart(workspace) {
    const target = withWorkspace(workspace)
    if (target.session === null) {
      setWorkspaceView(target, 'connection')
      presentWindow(target.window)
      return target
    }
    if (usesExistingDsh(target.session.connection.getSettings())) {
      dialog.showErrorBox('DSH 由你管理', EXTERNAL_UPDATE_HINT)
      return target
    }
    if (!canStartBusyTask(target.session)) return target

    const task = trackSessionTask(target.session, (async () => {
      const session = target.session
      // Phase 2/3: local official-artifact updates go through the detached
      // worker: no source checkout, no pnpm build, survives shell quit.
      const usedWorker = await startArtifactUpdateIfPossible(session)
      if (target.session !== session || session.cancelRequested === true) return
      if (usedWorker) {
        setProgress(target, { title: '更新并重启（官方产物）', status: '正在后台下载官方预构建版…' })
        return
      }
      setProgress(target, { title: '更新并重启', status: '执行中…' })
      const outcome = await session.updater.runPipeline({ includePull: true })
      if (target.session !== session) return
      if (outcome.ok) {
        reloadSessionWindows(session)
        setProgress(target, null)
      } else if (outcome.cancelled === true) {
        // A cancelled pipeline already switched nothing: the old version is
        // still the running one. Clear the progress banner (the session task
        // label returns to idle) and leave the window exactly as it was.
        routeSessionLine(session, '更新已取消，旧版本继续运行。')
        setProgress(target, null)
      } else {
        const diagnosis = await diagnoseFailure(session)
        setProgress(target, {
          tone: 'error',
          title: '更新失败',
          status: `${String(outcome.error?.message || outcome.error)}\n\n${diagnosis}`,
          actions: [
            { label: '重试', name: 'run-update', primary: true },
            { label: '放弃', name: 'dismiss-progress' },
          ],
        })
      }
      refreshMenu()
    })())
    await task
    return target
  },

  /**
   * Cancel the active update of one terminal. The user-visible contract:
   * the button flips instantly to 「正在取消…」, the update process tree is
   * killed, every lock (local directory lock or remote mkdir lock) is
   * released immediately when we own it, and the pending-update intent is
   * cleared so a later launch never resumes a cancelled update.
   */
  async cancelUpdate(workspace) {
    const target = withWorkspace(workspace)
    if (target.session === null) return target
    const session = target.session
    if (session.cancelRequested === true) return target
    if (!isSessionUpdating(session)) return target

    const view = settingsViewFor(session.key)
    const remoteRun = (host, inner, options) => session.connection.remoteRun(host, inner, options)
    const lockName = runtimeStore.buildLockName(view)

    session.cancelRequested = true
    routeSessionLine(session, '正在取消更新…')

    // 1) Cancel the updater pipeline first — it aborts at the next stage
    //    boundary / 200ms abort poll and its own finally releases the lock.
    if (session.updater !== null && session.updater.busy) {
      session.updater.requestCancel('用户取消了更新')
    }
    // 2) The detached worker gets the persistent cancel token; the poll
    //    observer escalates to SIGTERM on its next tick.
    if (session.workerPollTimer !== null) {
      cancelSessionWorker(session)
    }
    // 3) Escalation: kill the whole child group owned by this terminal.
    cancelOwnedChildren(session.owner(), 'SIGTERM')

    // 4) Release this shell's OWN locks immediately (best-effort; the
    //    pipeline guard releases again when it settles). Only the lock we
    //    wrote with our pid is touched — a foreign lock is never deleted.
    if (view.mode === 'ssh') {
      await runtimeStore.releaseRemoteLockIfOwned(view, remoteRun, lockName, process.pid)
    } else {
      runtimeStore.releaseLocalLockIfOwned(view, lockName, process.pid)
    }

    // 5) Clear the persistent update intent so a later launch never offers
    //    to resume a cancelled update. An ssh update writes the intent into
    //    this local dshHome too, so this is NOT local-mode-only. The cancel
    //    token is NOT cleared here when a worker is running: the worker still
    //    needs it (it is its cooperative cancel signal) and clears it itself
    //    when it settles.
    runtimeStore.clearPendingUpdate(view)
    if (session.workerPollTimer === null) runtimeStore.clearCancelToken(view)

    // 6) Wait for the pipeline to settle (bounded by the task timeout), then
    //    refresh every surface: button, menu, tray and the shell frame. If the
    //    worker reached its non-cancellable switching phase, the cancellation
    //    was a no-op: the update completes and the observer restarts the
    //    service — say so instead of pretending it was cancelled.
    await Promise.race([
      session.updater !== null ? session.updater.awaitCancelled() : Promise.resolve(),
      new Promise(resolve => setTimeout(resolve, TASK_CANCEL_TIMEOUT_MS)),
    ])
    const workerStillSwitching = session.workerPollTimer !== null
      && String(runtimeStore.readUpdateStatus(view)?.phase || '') === 'switching'
    session.cancelRequested = false
    setSessionProgress(session, null)
    if (workerStillSwitching) {
      routeSessionLine(session, '更新已进入原子切换阶段，无法取消；切换完成后自动重启服务。')
    } else {
      routeSessionLine(session, '更新已取消，旧版本继续运行。')
    }
    broadcastSession(session)
    refreshTrayAndMenu()
    return target
  },

  async openLogs(workspace) {
    const target = withWorkspace(workspace)
    if (target.session === null) {
      setWorkspaceView(target, 'connection')
      presentWindow(target.window)
      return target
    }
    const session = target.session
    const view = settingsViewFor(session.key)
    if (view.mode === 'ssh') {
      const remote = await session.connection.remoteRun(
        view.ssh.host,
        'tail -n 100 "$HOME"/.dsh/desktop-web.log 2>/dev/null || echo "(远程日志为空或不存在)"',
        { timeoutMs: 15_000 },
      )
      logSink('\n── 远程 ~/.dsh/desktop-web.log ──')
      for (const line of remote.lines) logSink(line)
    }
    // Logs stream into the loading panel live; "打开服务日志" opens the
    // persisted log file (which already contains local + remote lines).
    if (sessionLogFile !== '' && fs.existsSync(sessionLogFile)) {
      await shell.openPath(sessionLogFile)
    }
    return target
  },

  showAbout() {
    const platform = IS_MAC ? 'macOS' : IS_WINDOWS ? 'Windows' : 'Linux'
    // Spell the architecture the way each platform's users do. process.arch is
    // already 'arm64' | 'x64' | 'ia32'; only ia32 needs a friendlier name.
    const arch = process.arch === 'ia32' ? 'x86' : process.arch
    app.setAboutPanelOptions({
      applicationName: 'DeepSeek Harness',
      applicationVersion: `v${SHELL_VERSION}`,
      version: `${platform} ${arch}`,
      credits: [
        `DeepSeek Harness 桌面壳（${platform} ${arch}）`,
        '',
        '· 本地 / SSH 远程静默部署并自动升级 harness 驻留程序',
        '· 多窗口（VS Code Remote 风格），每个窗口可切换任意 SSH 终端',
        '· 官方预构建产物优先更新，版本化运行时原子切换 + 自动回滚',
        '',
        'https://github.com/svengong/dsh-mac-desktop',
      ].join('\n'),
    })
    app.showAboutPanel()
  },

  openGitHub() {
    shell.openExternal('https://github.com/deepseek-ai/deepseek-harness')
  },

  openDevTools(workspace) {
    const target = withWorkspace(workspace)
    if (target.window !== null && !target.window.isDestroyed()) {
      target.harnessView.webContents.openDevTools({ mode: 'detach' })
    }
  },

  quit() {
    // No busy gate here: updates build into an isolated staging directory and
    // switch atomically via the `current` symlink, so quitting mid-build only
    // discards a staging dir (rebuilt next run) — the source checkout and the
    // running service are never left half-built. before-quit tears down all
    // children, including in-flight build processes (killActiveChildren).
    quitting = true
    app.quit()
  },
}

// ── dialog IPC handlers ─────────────────────────────────────────────────────

/**
 * Build identity shown in the settings panel's 关于 section. The shell
 * version is the same SHELL_VERSION the native About panel reads (package.json
 * is the only source); runtime versions come from this Electron process.
 */
function aboutInfo() {
  const platform = IS_MAC ? 'macOS' : IS_WINDOWS ? 'Windows' : 'Linux'
  const arch = process.arch === 'ia32' ? 'x86' : process.arch
  return {
    productName: 'DeepSeek Harness',
    shellVersion: SHELL_VERSION,
    electron: String(process.versions.electron ?? ''),
    chrome: String(process.versions.chrome ?? ''),
    node: String(process.versions.node ?? ''),
    platform,
    arch: String(arch),
    packaged: app.isPackaged === true,
    homepage: 'https://github.com/svengong/dsh-mac-desktop',
  }
}

function registerIpc() {
  registerDialogIpc({
    // Parent window of the settings panel that asked. Resolved from the
    // workspace table (never from focus): the panel is a WebContentsView, whose
    // contents are not guaranteed to resolve to their host window.
    ownerWindow(event) {
      const workspace = workspaceOwning(event.sender)
      return workspace === null ? null : workspace.window
    },

    getState(event) {
      const workspace = workspaceForEvent(event) ?? withWorkspace(null)
      const detached = workspace.session === null
      const deviceKey = detached ? candidateDeviceKey() : workspace.deviceKey
      const view = settingsViewFor(deviceKey)
      const tools = resolveTools(view)
      const live = detached ? idleStatus() : workspace.session.connection.status
      return {
        settings: view,
        // The build's default dsh home (`~/.dsh` packaged, `~/.dsh-dev` in
        // dev), so the settings form never shows a stale hardcoded value.
        defaultDshHome: DEFAULT_DSH_HOME,
        terminal: detached ? '待连接' : terminalLabel(view),
        sshHosts: listSshHosts(),
        theme: currentTheme(),
        live: {
          state: live.state,
          url: live.url,
          detail: live.detail,
        },
        detected: {
          node: tools.node,
          git: tools.git,
          pnpm: tools.pnpm,
          ssh: tools.ssh,
        },
        // Build identity for the 关于 section. Carried on the existing state
        // call on purpose: a second IPC channel would be a THIRD async render,
        // and the initial section anchor is only applied once the known ones
        // settle (see settleAndFocus in ui/settings.html). Everything here is
        // a plain string, so the payload stays JSON-safe for the sandboxed
        // renderer, which cannot read `process.versions` itself.
        about: aboutInfo(),
      }
    },

    async testSsh(event, target, dshPath) {
      const workspace = workspaceForEvent(event) ?? withWorkspace(null)
      const view = settingsViewFor(workspace.deviceKey)
      if (typeof dshPath === 'string') {
        const settings = normalizeSettings({ mode: 'ssh', ssh: { host: target, dshPath }, toolPaths: view.toolPaths })
        const error = validateSettings(settings)
        if (error) return { ok: false, message: error }
        const probe = new ConnectionManager({ getSettings: () => settings })
        try {
          const info = await probe.existingDsh(settings)
          return { ok: true, message: `DSH ${info.version} · Node.js ${info.nodeVersion} · ${info.bin}` }
        } catch (error) {
          return { ok: false, message: error.message }
        }
      }
      const tools = resolveTools(view)
      const result = await runCommand({
        cmd: tools.ssh,
        args: sshCommandArgs(target, 'echo dsh-ok'),
        timeoutMs: 15_000,
      })
      if (result.code === 0 && result.lines.includes('dsh-ok')) return { ok: true, message: '' }
      const message = result.lines.slice(-3).join('\n') || `退出码 ${result.code}`
      return { ok: false, message }
    },

    async save(event, rawSettings) {
      const workspace = workspaceForEvent(event) ?? withWorkspace(null)
      const candidate = normalizeSettings(rawSettings)
      const error = validateSettings(candidate)
      if (error !== null) return { ok: false, error }

      // Resolve the machine identity the form alone cannot carry: the saved
      // device key for this workspace, or an already-merged machine device
      // that has the same SSH host. Without this a detached window would
      // re-key machine:<id> back to ssh:<host> and split the terminal.
      const detached = workspace.session === null
      const currentKey = detached ? candidateDeviceKey() : workspace.deviceKey
      let currentDevice = settingsDocument.devices[currentKey]
      if (candidate.mode === 'ssh') {
        const byHost = Object.values(settingsDocument.devices).find(device =>
          device.mode === 'ssh' && device.ssh.host === candidate.ssh.host && device.machineId !== '')
        if (byHost !== undefined) currentDevice = byHost
      }
      const keepMachineId = currentDevice !== undefined
        && currentDevice.mode === 'ssh'
        && currentDevice.ssh.host === candidate.ssh.host
        && currentDevice.machineId !== ''
      const machineId = keepMachineId ? currentDevice.machineId : ''
      return saveConnection(workspace, candidate, machineId)
    },

    closePanel(event) {
      const workspace = workspaceForEvent(event) ?? withWorkspace(null)
      setWorkspaceView(workspace, 'harness')
      return { ok: true }
    },

    updatesGetState(event) {
      const workspace = workspaceForEvent(event) ?? withWorkspace(null)
      if (workspace.session === null) {
        const view = settingsViewFor(candidateDeviceKey())
        return {
          detached: true,
          busy: false,
          updating: false,
          autoCheckOnLaunch: view.update?.autoCheckOnLaunch === false ? false : true,
          channel: '',
          lastCheckAt: view.update?.lastCheckAt ?? '',
          components: [],
          available: [],
        }
      }
      const snapshot = workspace.session.updateManager.snapshot()
      // The detached artifact worker is an update task that UpdateManager
      // cannot see: surface it as `updating` so the panel flips to the cancel
      // button while the worker runs.
      if (workspace.session.workerPollTimer !== null) snapshot.updating = true
      return snapshot
    },

    updatesGetLog(event) {
      const workspace = workspaceForEvent(event) ?? withWorkspace(null)
      if (workspace.session === null) {
        return '当前窗口尚未连接终端。请先在「连接」中选择并保存终端。'
      }
      // One ring for both surfaces: this settings log and the harness loading
      // panel replay the SAME session history (connection + build/update
      // lines), so the two views can never disagree again.
      return sessionLogDump(workspace.session)
    },

    async updatesAction(event, name, payload = {}) {
      const workspace = workspaceForEvent(event) ?? withWorkspace(null)
      const session = workspace.session
      const taskNames = ['check-all', 'check-one', 'update-one', 'update-all', 'restart-service']
      if (session === null) {
        if (name === 'close' || name === 'open-settings') {
          setWorkspaceView(workspace, name === 'close' ? 'harness' : 'connection')
          return { ok: true }
        }
        if (name === 'copy-log' || name === 'reveal-log' || name === 'copy-about') {
          // Global log helpers stay useful before a terminal is selected.
        } else {
          return { ok: false, error: '请先连接终端' }
        }
      }
      if (session?.initializing && taskNames.includes(name)) return { ok: false, error: '正在检查运行环境。' }
      if (session && ['update-one', 'update-all'].includes(name) && usesExistingDsh(session.connection.getSettings())) {
        return { ok: false, error: EXTERNAL_UPDATE_HINT }
      }
      // `cancel-update` deliberately bypasses the busy gate: it is the
      // action that ENDS busyness. Every other task action is gated so two
      // updates can never race on the same terminal.
      if (name !== 'cancel-update') {
        const busyMessage = busyTaskMessage(session)
        if (taskNames.includes(name) && busyMessage !== '') {
          return { ok: false, error: busyMessage }
        }
      }
      try {
        switch (name) {
          case 'close':
            setWorkspaceView(workspace, 'harness')
            break
          case 'open-settings':
            setWorkspaceView(workspace, 'connection')
            break
          case 'toggle-auto':
            saveUpdateForSession(session, { autoCheckOnLaunch: Boolean(payload?.value) })
            break
          case 'cancel-update':
            // Cancellation is never awaited inside the IPC handler for the
            // full duration: the renderer gets { ok: true } immediately, the
            // 「正在取消…」state flips via the state broadcast, and the
            // settle path broadcasts again when the pipeline ends.
            void actions.cancelUpdate(workspace)
            break
          case 'restart-service':
            await trackSessionTask(session, session.connection.restartService())
            break
          case 'copy-log':
            if (sessionLogFile !== '' && fs.existsSync(sessionLogFile)) {
              // Awaited: `clipboard.writeText` has returned a Promise since
              // Electron 44 (W3C clipboard rearchitecture). Awaiting also
              // surfaces a rejected write as `{ ok: false }` instead of an
              // unhandled rejection, so the panel can report 复制失败.
              await clipboard.writeText(fs.readFileSync(sessionLogFile, 'utf8'))
            }
            break
          case 'reveal-log':
            if (sessionLogFile !== '' && fs.existsSync(sessionLogFile)) {
              shell.showItemInFolder(sessionLogFile)
            }
            break
          case 'copy-about': {
            // Built here from aboutInfo(), never from renderer payload.
            const info = aboutInfo()
            // Awaited for the same reason as `copy-log`: Electron 44+ returns
            // a Promise, and the renderer reports 复制失败 on `{ ok: false }`.
            await clipboard.writeText([
              `${info.productName} 桌面壳 v${info.shellVersion}`,
              `平台：${info.platform} ${info.arch}${info.packaged ? '' : '（开发版）'}`,
              `Electron ${info.electron} · Chromium ${info.chrome} · Node.js ${info.node}`,
            ].join('\n'))
            break
          }
          case 'check-all':
            void trackSessionTask(session, session.updateManager.checkAll()).then(
              () => broadcastSession(session),
              error => {
                routeSessionLine(session, `✗ 检查更新失败：${String(error.message || error)}`)
                broadcastSession(session)
              },
            )
            break
          case 'check-one': {
            const id = String(payload?.id ?? '')
            void trackSessionTask(session, session.updateManager.checkOne(id)).then(
              () => broadcastSession(session),
              error => {
                routeSessionLine(session, `✗ 检查失败：${String(error.message || error)}`)
                broadcastSession(session)
              },
            )
            break
          }
          case 'update-one': {
            const id = String(payload?.id ?? '')
            void trackSessionTask(session, session.updateManager.updateOne(id)).then(
              outcome => finishManagedUpdate(workspace, session, outcome),
              error => {
                routeSessionLine(session, `✗ 更新失败：${String(error.message || error)}`)
                broadcastSession(session)
              },
            )
            break
          }
          case 'update-all':
            void trackSessionTask(session, session.updateManager.updateAll()).then(
              outcome => finishManagedUpdate(workspace, session, outcome),
              error => {
                routeSessionLine(session, `✗ 更新 Harness 失败：${String(error.message || error)}`)
                broadcastSession(session)
              },
            )
            break
          default:
            return { ok: false, error: `未知动作：${name}` }
        }
        return { ok: true }
      } catch (error) {
        return { ok: false, error: String(error.message || error) }
      }
    },
  })

  ipcMain.handle('shell:navigate', (event, view) => {
    const workspace = workspaceForEvent(event) ?? withWorkspace(null)
    setWorkspaceView(workspace, view)
    return { ok: true }
  })

  // The harness view's ONLY desktop bridge (harness-preload.js): the
  // directory-picker seam. Answering it here — instead of letting the Host's
  // osascript chooser open — is what makes the panel a KEY SHEET on the DSH
  // app, so the first click selects a folder instead of only activating DSH.
  // See picker.js for the measured failure.
  ipcMain.handle('picker:directory', async event => {
    // Parent the panel to the window that asked. Resolution is explicit
    // (never focus-based): a wrong owner would either sheet the dialog onto a
    // window the user is not looking at, or fall back to app-modal, which is
    // the non-key state that swallows the first click.
    const workspace = workspaceOwning(event.sender)
    const owner = workspace === null ? null : workspace.window
    try {
      return await pickDirectory(owner, dialog)
    } finally {
      // A closed sheet hands key status back to the WINDOW, not to the view
      // inside it, so typing/keys in the harness would need an extra click.
      // Re-hand the keyboard to the view that asked — through the guard, so a
      // window that is no longer key is never activated.
      focusViewInKeyWindow(owner, event.sender)
    }
  })

  // Replay the session log history into a freshly shown loading panel: the
  // window may have opened (or switched back to harness) mid-connect.
  ipcMain.handle('shell:log-dump', event => {
    const workspace = workspaceForEvent(event) ?? withWorkspace(null)
    return sessionLogDump(workspace.session)
  })

  ipcMain.handle('shell:new-window', () => {
    actions.newWindow()
    return { ok: true }
  })

  // The shell frame renders no external content itself, but the API is kept
  // narrow and validated anyway: only real external URLs may reach the OS
  // browser, and in-app targets are delegated back to shell navigation.
  ipcMain.handle('shell:open-external', (event, url) => {
    if (typeof url !== 'string' || url.trim() === '') return { ok: false, error: '无效地址' }
    const target = String(url)
    // The shell frame has no harness view of its own; resolve the origin from
    // the workspace it belongs to so a second local service (a preview server
    // on another port) is still recognised as an external page.
    const harnessUrl = workspaceForEvent(event)?.loadedUrl ?? ''
    if (!isExternalUrl(target, harnessUrl) || !isBrowserSafeUrl(target)) return { ok: false, error: '地址不属于外部浏览器' }
    shell.openExternal(target)
    return { ok: true }
  })

  ipcMain.handle('shell:action', (event, name, payload = {}) => {
    const workspace = workspaceForEvent(event) ?? withWorkspace(null)
    switch (name) {
      case 'open-connection':
        setWorkspaceView(workspace, 'connection')
        break
      case 'quick-connect': {
        // Launcher quick-connect: bind this window to a stored terminal and
        // run the shared save path (duplicate windows just get focused).
        const key = String(payload?.key ?? '')
        if (!hasDevice(settingsDocument.devices, key)) break
        const device = settingsDocument.devices[key]
        const candidate = normalizeSettings({ mode: device.mode, local: device.local, ssh: device.ssh })
        if (validateSettings(candidate) !== null) break
        void saveConnection(workspace, candidate, device.machineId ?? '')
        break
      }
      case 'cancel-connect': {
        // Abort the in-flight connect attempt and hand the harness tab back
        // to the terminal launcher: pendingOpen must drop or the loading
        // panel would sit in a fake "connecting" state with nothing running.
        const cancelSession = workspace.session
        workspace.pendingOpen = false
        if (cancelSession !== null) {
          clearTimeout(cancelSession.autoReconnectTimer)
          cancelSession.autoReconnectTimer = null
          cancelSession.autoReconnectAttempts = 0
          cancelSession.connection.log('· 已取消本次连接，回到终端选择')
          cancelSession.connection.stop()
        }
        setProgress(workspace, null)
        updateHarnessVisibility(workspace)
        break
      }
      case 'retry-connect': {
        // Error-card retry: reconnect the bound terminal in place, keeping
        // the harness tab so the loading panel resumes the journey.
        const retrySession = workspace.session
        if (retrySession !== null && retrySession.connectionTaskPromise === null) {
          workspace.pendingOpen = true
          setWorkspaceView(workspace, 'harness')
          if (retrySession.connection.getSettings().mode === 'ssh') startWithSettings(workspace)
          else connectSession(retrySession)
        }
        break
      }
      case 'run-init':
        void runInit(workspace)
        break
      case 'run-update':
        void actions.updateAndRestart(workspace)
        break
      case 'remove-device': {
        // Launcher cleanup: delete a stale terminal entry. The local device
        // is the system default and not removable; a terminal with a live
        // bound window must be closed from that window first.
        const key = String(payload?.key ?? '')
        if (key === '' || key === 'local') break
        if (!hasDevice(settingsDocument.devices, key)) break
        if (boundWorkspaceFor(key, null) !== null) break
        // Stop an orphaned session (e.g. a disconnected SSH session with no
        // windows) so its tunnel/service children are reaped too.
        const orphan = sessions.get(key)
        if (orphan !== undefined) stopSession(orphan)
        const nextDevices = { ...settingsDocument.devices }
        delete nextDevices[key]
        settingsDocument = persistDocument({
          // If the removed terminal was the active one, fall back to local.
          activeDeviceId: settingsDocument.activeDeviceId === key
            ? 'local'
            : settingsDocument.activeDeviceId,
          devices: nextDevices,
          toolPaths: settingsDocument.toolPaths,
        })
        // Refresh every workspace's launcher so the entry disappears.
        for (const ws of workspaces.values()) {
          if (ws.window !== null && !ws.window.isDestroyed()) {
            sendWorkspaceState(ws)
          }
        }
        refreshTrayAndMenu()
        break
      }
      case 'dismiss-progress': {
        // Dismissing a failed-init banner hands the stage back to the
        // terminal launcher: pendingOpen would otherwise pin the loading
        // panel in a fake "connecting" state with nothing running.
        for (const other of workspace.session === null ? [workspace] : workspace.session.windows) {
          other.pendingOpen = false
        }
        setProgress(workspace, null)
        break
      }
      default:
        return { ok: false, error: `未知动作：${name}` }
    }
    return { ok: true }
  })

  // Appearance: select + persist a shell theme, re-skinning every live surface.
  ipcMain.handle('theme:set', (_event, theme) => setTheme(theme))
}

// ── smoke mode ──────────────────────────────────────────────────────────────

async function runSmoke() {
  const { parseTarget: parse, shellQuote, remotePath, tunnelArgs } = require('./ssh')
  // The smoke bootstrap skips the regular IPC registrations.
  ipcMain.handle('shell:log-dump', () => '')
  const checks = []
  const check = async (name, fn) => {
    await fn()
    checks.push(name)
  }
  await check('settings normalize', () => {
    const s = normalizeSettings({ mode: 'ssh', ssh: { host: ' u@h:2222 ' } })
    if (s.mode !== 'ssh' || s.ssh.host !== 'u@h:2222') throw new Error('ssh normalize failed')
    const migrated = normalizeSettings({ mode: 'ssh', ssh: { target: 'legacy-host' } })
    if (migrated.ssh.host !== 'legacy-host') throw new Error('ssh target migration failed')
  })
  await check('dev userData isolation', () => {
    if (app.isPackaged) return
    const expected = path.join(os.homedir(), DEV_DEFAULT_DSH_HOME.replace(/^~\//, ''))
    if (app.getPath('userData') !== expected) {
      throw new Error(`dev userData should be ${expected}, got ${app.getPath('userData')}`)
    }
  })
  await check('ssh parseTarget', () => {
    const p = parse('u@h:2222')
    if (p === null || p.user !== 'u' || p.host !== 'h' || p.port !== 2222) throw new Error('parse failed')
  })
  await check('ssh config parsing', () => {
    const fsx = require('node:fs')
    const osx = require('node:os')
    const pathx = require('node:path')
    const dir = fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'dsh-ssh-config-'))
    const config = pathx.join(dir, 'config')
    fsx.writeFileSync(config, [
      '# comment',
      'Host dev prod-a',
      '  HostName 10.0.0.8',
      '  User sven',
      '  Port 2222',
      '  ProxyJump jump',
      '',
      'Host *.wild',
      '  HostName example.com',
      'Include extra.conf',
      '',
    ].join('\n'))
    fsx.writeFileSync(pathx.join(dir, 'extra.conf'), 'Host extra\n  HostName 192.168.1.2\n')
    const { parseSshConfig, listSshHosts: listFor } = require('./ssh')
    const entries = parseSshConfig(config)
    if (entries.length !== 3) throw new Error(`expected 3 entries, got ${entries.length}`)
    const hosts = listFor(config)
    const dev = hosts.find(h => h.alias === 'dev')
    if (!dev || dev.detail !== 'sven@10.0.0.8:2222') throw new Error(`dev entry wrong: ${JSON.stringify(dev)}`)
    if (hosts.some(h => h.alias.includes('*'))) throw new Error('wildcard alias leaked into list')
    const extra = hosts.find(h => h.alias === 'extra')
    if (!extra || extra.detail !== '192.168.1.2') throw new Error('Include not followed')
    fsx.rmSync(dir, { recursive: true, force: true })
  })
  await check('ssh shellQuote', () => {
    if (shellQuote("a'b") !== `'a'\\''b'`) throw new Error('quote failed')
  })
  await check('ssh remotePath', () => {
    if (remotePath('~/x') !== '"$HOME"/\'x\'') throw new Error('remotePath failed')
  })
  await check('ssh tunnelArgs', () => {
    const args = tunnelArgs('u@h:22', 3080, 3081)
    if (!args.includes('3080:127.0.0.1:3081') || !args.includes('-N')) throw new Error('tunnel failed')
  })
  // Child probes run THIS process's node with an inline script: /bin/echo and
  // /bin/sleep do not exist on Windows, and the smoke must cover all platforms.
  // Inside the Electron smoke, `process.execPath` is the ELECTRON binary, not
  // node: without ELECTRON_RUN_AS_NODE it ignores `-e` and boots a GUI main
  // process instead, so the child exits non-zero with no output. The app's own
  // spawn sites (runner.js, the update worker) already set this; the probe must
  // match them or the test exercises a spawn shape the app never uses.
  const nodeChild = body => ({
    cmd: process.execPath,
    args: ['-e', body],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  })
  await check('runner echo', async () => {
    const result = await runCommand(nodeChild('process.stdout.write("dsh-smoke\\n")'))
    if (result.code !== 0 || result.lines[0] !== 'dsh-smoke') throw new Error('runner failed')
  })
  await check('runner owner cancellation', async () => {
    const task = runCommand({ ...nodeChild('setTimeout(() => {}, 30000)'), owner: 'smoke-owner' })
    await new Promise(resolve => setTimeout(resolve, 250))
    if (cancelOwnedChildren('smoke-owner', 'SIGTERM') === 0) throw new Error('owner child not tracked')
    const result = await task
    // POSIX reports a signal, Windows reports an exit code: either proves the
    // child is gone. What must NOT happen is staying alive.
    if (result.code !== null || result.signal !== null) return
    throw new Error('owner child was not cancelled: ' + JSON.stringify(result))
  })
  await check('session task cancellation', async () => {
    // Mirrors the fields `sessionFor()` builds that this path touches. The
    // fixture used to omit `logRing`/`updater`/`workerPollTimer`, which went
    // unnoticed only because the earlier `runner echo` probe failed first and
    // aborted the run; `cancelSessionTask` routes a log line and reads both
    // fields, so a session without them throws on the first cancel.
    const fakeSession = {
      key: 'smoke-session',
      owner: () => 'session:smoke-session',
      taskPromise: null,
      connectionTaskPromise: null,
      windows: new Set(),
      progress: null,
      logRing: [],
      updater: null,
      updateManager: null,
      workerPollTimer: null,
    }
    const child = runCommand({ ...nodeChild('setTimeout(() => {}, 30000)'), owner: fakeSession.owner() })
    trackSessionTask(fakeSession, child)
    await new Promise(resolve => setTimeout(resolve, 250))
    await cancelSessionTask(fakeSession)
    // `cancelSessionTask` must not return until the cancelled task settled:
    // a session with no updater used to race `Promise.resolve()` into the mix
    // and win instantly, reporting 已取消 while the child was still alive.
    // The assertion is deliberately immediate — no yielding — because that is
    // exactly the contract: once the cancel returns, the promise is settled.
    // `trackSessionTask` clears `taskPromise` in its own continuation, so one
    // macrotask confirms the continuation ran after the awaited settle.
    await new Promise(resolve => setImmediate(resolve))
    if (fakeSession.taskPromise !== null) {
      throw new Error('cancelSessionTask returned before the task settled (taskPromise still set)')
    }
    const result = await child
    if (result.code !== null || result.signal !== null) return
    throw new Error('session child was not cancelled: ' + JSON.stringify(result))
  })
  await check('dock icon press feedback', async () => {
    const calls = []
    flashDockIconPress({ setIcon: iconPath => calls.push(iconPath) }, 10)
    if (calls[0] !== DOCK_ICON_PRESSED) throw new Error(`pressed icon not set first: ${JSON.stringify(calls)}`)
    await new Promise(resolve => setTimeout(resolve, 30))
    if (calls[1] !== DOCK_ICON) throw new Error(`normal icon not restored: ${JSON.stringify(calls)}`)
  })

  await check('boot failure reload policy', () => {
    const base = { probeSeq: 1, currentSeq: 1, probedUrl: 'http://127.0.0.1:3080/', loadedUrl: 'http://127.0.0.1:3080/', reloads: 0, limit: BOOT_RELOAD_LIMIT }
    if (shouldReloadAfterBootFailure(base) !== true) throw new Error('fresh boot failure must reload')
    if (shouldReloadAfterBootFailure({ ...base, currentSeq: 2 }) !== false) throw new Error('superseded probe must not reload')
    if (shouldReloadAfterBootFailure({ ...base, loadedUrl: 'http://127.0.0.1:3081/' }) !== false) throw new Error('changed URL must not reload')
    if (shouldReloadAfterBootFailure({ ...base, reloads: BOOT_RELOAD_LIMIT }) !== false) throw new Error('cap must stop reloading')
    if (!BOOT_FAILURE_PROBE.includes('Failed to load plugins')) throw new Error('probe must match the failure card text')
  })
  await check('failed initialization stops painting and timing the loading banner', async () => {
    const { once } = require('node:events')
    const workspace = createWorkspace('ssh:failed-init-smoke', { autoOpen: false })
    const { window: win, harnessView, session } = workspace
    try {
      await once(win.webContents, 'did-finish-load')
      if (!win.webContents.backgroundThrottling || !harnessView.webContents.backgroundThrottling) {
        throw new Error('workspace views must allow background throttling')
      }
      session.connection.isBuilt = async () => false
      session.updater.runPipeline = async () => ({ ok: false, error: new Error('fixture failure') })
      await startWithSettingsInner(workspace)
      // shell:state IPC and executeJavaScript can arrive out of order.
      const expectBanner = async (title, condition) => {
        const deadline = Date.now() + 5000
        while (Date.now() < deadline) {
          const matches = await win.webContents.executeJavaScript(`
            document.getElementById('loading-title').textContent === ${JSON.stringify(title)}
              && (${condition})
          `)
          if (matches) return
          await new Promise(resolve => setTimeout(resolve, 25))
        }
        throw new Error(`Unexpected loading banner: ${title}`)
      }
      await expectBanner('初始化失败', `
        getComputedStyle(document.getElementById('loading-title')).animationName === 'none'
          && waitTimer === null && loadingSince === null
          && document.querySelector('#loading-actions button')?.textContent === '重试'
      `)
      setProgress(workspace, { title: '初始化' })
      await expectBanner('初始化', 'loadingSince !== null')
    } finally {
      win.destroy()
    }
  })
  await check('first SSH install loads the ready tunnel once', async () => {
    const { createServer } = require('node:http')
    const { once } = require('node:events')
    let requests = 0
    const server = createServer((request, response) => {
      response.setHeader('Content-Type', 'text/html; charset=utf-8')
      if (request.url === '/') requests++
      response.end('<!doctype html><main>Harness startup fixture</main>')
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const url = `http://127.0.0.1:${server.address().port}/`
    const savedWindowManager = windowManager
    windowManager = null
    let workspace
    let timer
    try {
      workspace = createWorkspace('ssh:first-connect-smoke', { autoOpen: false })
      const session = workspace.session
      const contents = workspace.harnessView.webContents
      let installs = 0
      let connections = 0
      session.updater.runPipeline = async options => {
        if (options.restartAfterInstall !== false) throw new Error('first installation tried to restart the service')
        installs++
        return { ok: true }
      }
      session.connection.isBuilt = async () => false
      session.connection.url = () => url
      session.connection.connect = async () => {
        connections++
        session.connection.setStatus({ mode: 'ssh', state: 'ready', url, detail: 'ready' })
      }
      const loaded = new Promise(resolve => {
        contents.on('did-finish-load', () => {
          if (contents.getURL() === url && workspace.harnessReady) resolve()
        })
      })
      await startWithSettingsInner(workspace)
      syncWorkspaceHarness(workspace, session)
      await Promise.race([
        loaded,
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Harness document did not load')), 10_000) }),
      ])
      if (installs !== 1 || connections !== 1 || requests !== 1) {
        throw new Error(`expected one install, connect and navigation, got ${installs}, ${connections}, ${requests}`)
      }
      const navigated = once(contents, 'did-navigate-in-page')
      await contents.executeJavaScript("history.pushState({}, '', '#ready')")
      await navigated
      contents.emit('did-fail-load', {}, -105, 'fixture iframe failed', url, false)
      if (!workspace.harnessReady || workspace.loadError !== '') {
        throw new Error('the document lost readiness after in-page navigation or an iframe failure')
      }
    } finally {
      clearTimeout(timer)
      if (workspace !== undefined) {
        clearTimeout(workspace.session.autoCheckTimer)
        workspace.session.connection.stopHealthMonitor()
        workspace.window.destroy()
      }
      windowManager = savedWindowManager
      server.close()
    }
  })

  await check('action surface complete', () => {
    for (const name of ['newWindow', 'openMain', 'openSettings', 'openUpdates', 'checkUpdates', 'updateAll', 'updateAndRestart', 'resetBackend', 'rollbackHarness', 'quit']) {
      if (typeof actions[name] !== 'function') throw new Error(`actions.${name} missing`)
    }
  })
  await check('menu has paste role and new window', () => {
    const menu = buildMenu({
      actions: {},
      getStatus: () => ({ state: 'idle', mode: 'local', url: '', detail: '' }),
      getSettings: () => ({ mode: 'local' }),
      isBusy: () => false,
      getUpdateSummary: () => ({ availableCount: 2 }),
    })
    const edit = menu.items.find(item => item.label === '编辑')
    if (!edit || !edit.submenu.items.some(item => item.role === 'paste')) {
      throw new Error('Edit menu must contain the paste role (Cmd+V)')
    }
    const appMenu = menu.items.find(item => item.label === 'DSH-[本地]')
    if (!appMenu || !appMenu.submenu.items.some(item => item.label === '新建窗口')) {
      throw new Error('App menu must contain 新建窗口')
    }
    const update = menu.items.find(item => item.label === '更新 · 本地')
    if (!update) throw new Error('Update menu missing')
    const labels = update.submenu.items.map(item => item.label)
    for (const label of ['设置…', '检查更新…', '更新 Harness…']) {
      if (!labels.includes(label)) throw new Error(`Update menu missing: ${label}`)
    }
    if (!labels.includes('有 2 个更新可用')) throw new Error('Update menu summary missing')
  })
  console.log(`DSH_DESKTOP_SMOKE ${JSON.stringify({ ok: true, checks })}`)
  app.exit(0)
}

// ── app lifecycle ───────────────────────────────────────────────────────────

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (settingsDocument === null) return
    const workspace = activeWorkspace() ?? createInitialWorkspace()
    if (workspace.window !== null && !workspace.window.isDestroyed()) presentWindow(workspace.window)
  })

  app.whenReady().then(() => {
    if (process.env.DSH_DESKTOP_SMOKE === '1') {
      // The smoke drives real session helpers (`cancelSessionTask` reaches
      // `routeSessionLine` → `broadcastSession` → `refreshTrayAndMenu`, which
      // read the settings document). Without this the checks run against
      // `settingsDocument === null` and only LOOK green while every such path
      // is dead code — the very thing these checks exist to prove. Load the
      // same state the real bootstrap does, minus windows/tray.
      settingsStore = new SettingsStore(path.join(app.getPath('userData'), 'settings.json'))
      settingsDocument = cleanDocument(settingsStore.load())
      windowManager = new WindowManager(path.join(app.getPath('userData'), 'window-state.json'))
      runSmoke()
      return
    }

    try {
      // macOS only: Windows takes its icon from the build resources and the
      // BrowserWindow icon option. app.dock is undefined on other platforms.
      if (app.dock !== undefined && app.dock !== null) app.dock.setIcon(DOCK_ICON)
    } catch {
      // The dock icon is cosmetic; packaged builds use the platform icon anyway.
    }

    settingsStore = new SettingsStore(path.join(app.getPath('userData'), 'settings.json'))
    settingsDocument = cleanDocument(settingsStore.load())
    // Pin the native chrome (traffic lights / scrollbars) to the selected
    // theme before the first window paints, so a light theme never flashes
    // white traffic lights on a light frame.
    applyNativeTheme(currentTheme())
    windowManager = new WindowManager(path.join(app.getPath('userData'), 'window-state.json'))

    // Migrate the pre-scoping shared tunnel state once per launch. Tunnels
    // are rebuilt by each session on connect; this prevents a new alias from
    // killing another alias's live tunnel later.
    runtimeStore.reapLegacyLocalTunnelState(settingsViewFor('local'))

    const logsDir = path.join(app.getPath('userData'), 'logs')
    fs.mkdirSync(logsDir, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19)
    sessionLogFile = path.join(logsDir, `desktop-${stamp}.log`)
    fs.writeFileSync(sessionLogFile, `DSH desktop shell — ${new Date().toLocaleString()}\n\n`)

    registerIpc()

    // Global safety net: NO web surface of the shell ever opens a child
    // window in-app. The harness view installs its workspace-aware handler
    // (with logging) in installHarnessNavigationGuard, which replaces this
    // one for the view; every other surface (shell frame, settings panel)
    // keeps this default: external pages go to the system browser, and
    // anything else is denied in place.
    app.on('web-contents-created', (_event, webContents) => {
      webContents.setWindowOpenHandler(details => {
        if (isExternalUrl(details.url) && isBrowserSafeUrl(details.url)) shell.openExternal(details.url)
        return { action: 'deny' }
      })
    })

    trayController = createTray({
      actions,
      getStatus: () => activeStatus(),
      getSettings: () => activeSettingsView(),
      getUpdateSummary: () => activeUpdateSummary(),
      // The tray mirrors the active terminal's busy state, like the menu.
      isBusy: () => isSessionBusy(activeSession()),
      isUpdating: () => isSessionUpdating(activeSession()),
    })

    refreshTrayAndMenu()

    // The FIRST window binds to the current terminal and connects (or starts
    // initialization). Additional windows are detached until the user saves a
    // terminal in their connection page.
    const first = createInitialWorkspace()

    // Phase 1: pick up an update the previous run left unfinished (killed
    // pipeline or a detached worker that finished while the shell was gone).
    resumePendingUpdate()

    app.on('activate', (_event, hasVisibleWindows) => {
      flashDockIconPress()
      // macOS already fronts a visible window on dock activation; the shell
      // only needs to recover hidden/minimized windows or recreate one.
      if (hasVisibleWindows) return
      const workspace = activeWorkspace() ?? createInitialWorkspace()
      if (workspace.window === null || workspace.window.isDestroyed()) return
      if (presentWindow(workspace.window) === null) openWorkspaceWindow(workspace)
    })
  })

  app.on('before-quit', () => {
    // Killing a mid-flight build is safe: it only discards a staging directory
    // (rebuilt next run); the source checkout and running service are isolated
    // by the atomic `current`-symlink switch. So quit tears down children
    // directly instead of blocking on a busy gate. The registry kills every
    // child this shell spawned — including in-flight git/pnpm commands that
    // no session reference covers — so quitting never orphans a build.
    //
    // It deliberately does NOT reach an adopted service. An adopted service
    // has no ChildProcess here: it was found by scanning ports, so it never
    // went through `spawnService` and `killActiveChildren` has no handle on
    // it. Leaving it alive is the point — it already outlived one shell (a
    // dsh-market self-restart, or the user starting it by hand), and killing
    // it on quit would discard a warm service the next run would only have to
    // rebuild. The next launch re-adopts it by port instead.
    quitting = true
    if (windowManager !== null) windowManager.save()
    for (const session of sessions.values()) session.connection.stop()
    killActiveChildren()
  })

  app.on('window-all-closed', () => {
    // The tray keeps the app alive; quitting is explicit (Cmd+Q or tray).
  })
}