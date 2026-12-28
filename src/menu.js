'use strict'

/**
 * The application menu template.
 *
 * Layout is deliberately app-first and terminal-aware:
 *
 *   DSH-[终端]             application menu (about/settings/windows/quit)
 *   编辑                    standard text roles (the web app needs paste etc.)
 *   连接 · [终端]           active device + live status + reconnect
 *   更新 · [终端]           upgrade surface for the active device only
 *   窗口                    standard window list
 *   帮助                    project links + developer tools
 *
 * The active device prefix on the application/连接/更新 menus keeps two
 * windows on different terminals distinguishable.
 *
 * How each platform consumes it:
 *
 *  - macOS: installed as the application menu, i.e. the menu bar. That is the
 *    only place a macOS app can put commands.
 *  - Windows/Linux: installed as the WINDOW menu but kept hidden
 *    (`setAutoHideMenuBar(true)` + `setMenuBarVisibility(false)` in
 *    createBrowserWindow) so the frameless shell frame owns the top edge
 *    while the accelerators (Ctrl+N, Ctrl+,, Ctrl+U) stay live. The same
 *    actions are also on the tray.
 *
 * Accelerators use `CmdOrCtrl`, which Electron maps to ⌘ on macOS and Ctrl
 * elsewhere — never hardcode one or the other.
 */

const { Menu } = require('electron')
const { terminalLabel } = require('./labels')

function buildMenu({ actions, getStatus, getSettings, isBusy, getUpdateSummary, isUpdating }) {
  const settings = getSettings() || { mode: 'local' }
  const status = getStatus()
  const summary = getUpdateSummary ? getUpdateSummary() : { availableCount: 0 }
  const terminal = settings.detached === true ? '待连接' : terminalLabel(settings)
  const available = summary.availableCount > 0
  // The up-to-date line names the dist-tag the tracked release came from:
  // 「已最新」 on a pre-release tag is not the same claim as stable-latest.
  const channel = typeof summary.channel === 'string' ? summary.channel : ''
  const channelSuffix = channel === '' || channel === 'latest' ? '' : `（${channel}）`
  const updateHeadline = available
    ? `有 ${summary.availableCount} 个更新可用`
    : summary.lastCheckAt ? `所有组件均为最新${channelSuffix}` : '尚未检查更新'

  const template = [
    {
      label: `DSH-[${terminal}]`,
      submenu: [
        { label: '关于 dsh-mac-desktop', click: () => actions.showAbout() },
        { type: 'separator' },
        { label: '连接设置…', accelerator: 'CmdOrCtrl+,', click: () => actions.openSettings() },
        { type: 'separator' },
        { label: '新建窗口', accelerator: 'CmdOrCtrl+N', click: () => actions.newWindow() },
        { label: '打开 Harness', accelerator: 'CmdOrCtrl+O', click: () => actions.openMain() },
        { type: 'separator' },
        { role: 'quit', label: '退出 dsh-mac-desktop' },
      ],
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' },
      ],
    },
    {
      label: `连接 · ${terminal}`,
      submenu: [
        { label: `终端：${terminal}`, enabled: false },
        { label: `地址：${status.url || '—'}`, enabled: false },
        { label: `状态：${status.detail}`, enabled: false },
        { type: 'separator' },
        { label: '重新连接', enabled: !isBusy(), click: () => actions.reconnect() },
        { label: '重置后端服务…', enabled: !isBusy(), click: () => actions.resetBackend() },
      ],
    },
    {
      label: `更新 · ${terminal}`,
      submenu: [
        { label: updateHeadline, enabled: false },
        { type: 'separator' },
        { label: '设置…', accelerator: 'CmdOrCtrl+U', click: () => actions.openUpdates() },
        { label: '检查更新…', enabled: !isBusy(), click: () => actions.checkUpdates() },
        typeof isUpdating === 'function' && isUpdating()
          ? { label: '取消更新', click: () => actions.cancelUpdate() }
          : { label: '更新 Harness…', enabled: !isBusy() && !summary.externalDsh, click: () => actions.updateAndRestart() },
        { label: '回滚 Harness…', enabled: !isBusy() && !summary.externalDsh, click: () => actions.rollbackHarness() },
        { type: 'separator' },
        { label: '打开服务日志…', click: () => actions.openLogs() },
      ],
    },
    { role: 'windowMenu', label: '窗口' },
    {
      label: '帮助',
      role: 'help',
      submenu: [
        { label: '项目主页（GitHub）', click: () => actions.openGitHub() },
        { type: 'separator' },
        { label: '打开开发者工具', click: () => actions.openDevTools() },
      ],
    },
  ]
  return Menu.buildFromTemplate(template)
}

module.exports = { buildMenu }
