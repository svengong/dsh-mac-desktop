'use strict'

const semver = require('semver')
const { nodeVersionMeets, DEFAULT_NODE_RANGE } = require('./node-engine')
const { remotePath, shellQuote } = require('./ssh')

function usesExistingDsh(settings) {
  return settings.mode === 'ssh' && settings.ssh.runtimeMode === 'existing'
}

const EXTERNAL_UPDATE_HINT = '此设备使用已有 DSH，请在远端自行更新或回滚。也可以在连接设置中切换为「Desktop 独立管理」。'

// Read the npm package behind the launcher without executing an unknown
// command named dsh. Keep Desktop's portable toolchain out of this probe.
const inspectPackage = `
const fs = require('fs'), path = require('path')
const bin = process.argv[1]
const entry = fs.realpathSync(bin)
if (entry.startsWith(path.join(process.env.HOME, '.dsh/runtime/'))) {
  console.log('desktop')
} else {
  const root = path.dirname(path.dirname(entry))
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  if (pkg.name !== '@deepseek-ai/dsh' || entry !== path.join(root, 'lib/bin.js')) process.exit(1)
  require.resolve('@deepseek-ai/dsh-web-app', { paths: [root] })
  console.log(JSON.stringify({ bin, entry, node: process.execPath, nodeVersion: process.versions.node,
    version: pkg.version, range: (pkg.engines || {}).node }))
}`

function validPath(value) {
  return typeof value === 'string' && !/[\x00-\x1f\x7f]/.test(value) && /^(?:~)?\/.+/.test(value)
}

async function probeRemoteDsh(settings, remoteRun) {
  const { host, dshPath = '' } = settings.ssh
  if (dshPath && !validPath(dshPath)) throw new Error('DSH 路径请填写绝对路径或以 ~/ 开头的路径。')
  const command = [
    dshPath ? `bin=${remotePath(dshPath)};` : 'bin=$(command -v dsh 2>/dev/null || true);',
    'if [ -z "$bin" ]; then echo missing;',
    'elif [ ! -f "$bin" ] || [ ! -x "$bin" ]; then echo invalid;',
    // The macOS desktop launcher is itself often symlinked from ~/.local/bin.
    'elif [ "$bin" -ef "$HOME/.dsh/bin/dsh" ] && grep -Fq ".dsh/runtime/current" "$bin"; then echo desktop;',
    'elif ! command -v node >/dev/null 2>&1; then echo no-node;',
    `else node -e ${shellQuote(inspectPackage)} "$bin" 2>/dev/null || echo invalid; fi`,
  ].join(' ')
  const result = await remoteRun(host, command, { timeoutMs: 20_000 })
  if (result.code !== 0) throw new Error(`无法通过 SSH 检测 ${host} 上的 DSH，请检查连接后重试。`)
  const line = result.lines.at(-1)
  if (line === 'desktop' && (dshPath || usesExistingDsh(settings))) {
    throw new Error('该入口已指向 Desktop 托管的 DSH。请选择「Desktop 独立管理」或指定独立安装的路径。')
  }
  if (line === 'missing' || line === 'desktop') return null
  if (line === 'no-node') throw new Error('找到了 DSH，但登录环境中没有可用的 Node.js。')
  let info
  try { info = JSON.parse(line) } catch { /* Invalid or incomplete package. */ }
  if (!info || ![info.bin, info.entry, info.node].every(p => validPath(p) && p.startsWith('/'))
    || !semver.valid(info.version)) {
    throw new Error('无法验证已有 DSH。请指定官方 npm 安装的 dsh 可执行文件，并确认包含 Web 组件。')
  }
  const range = info.range || DEFAULT_NODE_RANGE
  if (!nodeVersionMeets(info.nodeVersion, range)) {
    throw new Error(`已有 DSH ${info.version} 要求 Node.js ${range}，当前版本为 ${info.nodeVersion}。`)
  }
  return info
}

async function requireRemoteDsh(settings, remoteRun) {
  const info = await probeRemoteDsh(settings, remoteRun)
  if (!info) throw new Error('未找到独立安装的 DSH。请检查远端路径，或在连接设置中选择「Desktop 独立管理」。')
  return info
}

module.exports = { usesExistingDsh, probeRemoteDsh, requireRemoteDsh, validPath, EXTERNAL_UPDATE_HINT }
