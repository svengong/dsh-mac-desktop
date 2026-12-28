'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const { normalizeSettings, SettingsStore } = require('../src/settings')
const { ConnectionManager } = require('../src/connection')
const { probeRemoteDsh, usesExistingDsh } = require('../src/remote-dsh')
const { runCommand } = require('../src/runner')
const { Updater } = require('../src/update')

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "dsh user's home-"))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const settings = normalizeSettings({ mode: 'ssh', ssh: { host: 'fixture', runtimeMode: 'existing' } })
  const connection = new ConnectionManager({ getSettings: () => settings })
  const bin = path.join(home, '.local/bin')
  fs.mkdirSync(bin, { recursive: true })
  connection.remoteRun = (host, command, options) => runCommand({
    cmd: '/bin/sh', args: ['-c', command], ...options,
    env: { HOME: home, PATH: bin + ':/usr/bin:/bin' },
  })
  return { home, settings, connection, bin }
}

test('preferences round-trip per device without changing local mode', t => {
  const { settings, home } = fixture(t)
  const store = new SettingsStore(path.join(home, 'settings.json'))
  settings.ssh.dshPath = '~/.local/bin/dsh'
  settings.devices.local = { mode: 'local' }
  settings.devices['ssh:second'] = { mode: 'ssh', ssh: { host: 'second' } }
  store.save(settings)
  const loaded = store.load()
  assert.equal(loaded.ssh.dshPath, '~/.local/bin/dsh')
  assert.equal(usesExistingDsh(loaded), true)
  assert.equal(usesExistingDsh(loaded.devices.local), false)
  assert.equal(loaded.devices['ssh:second'].ssh.runtimeMode, 'ask')
})

const posix = { skip: process.platform === 'win32' }
test('read a real npm symlink, start with verified Node and never install or update', posix, async t => {
  const { home, settings, connection, bin } = fixture(t)
  const root = path.join(home, '.local/lib/node_modules/@deepseek-ai/dsh')
  fs.mkdirSync(path.join(root, 'lib'), { recursive: true })
  fs.mkdirSync(path.join(root, '../dsh-web-app'), { recursive: true })
  fs.writeFileSync(path.join(root, '../dsh-web-app/index.js'), '')
  const entry = path.join(root, 'lib/bin.js')
  fs.writeFileSync(entry, `
    if (process.argv.slice(2).join(' ') !== 'web --port 0') process.exit(1)
    console.log('dsh web: http://127.0.0.1:45123/')
  `, { mode: 0o755 })
  fs.symlinkSync(entry, path.join(bin, 'dsh'))
  fs.symlinkSync(process.execPath, path.join(bin, 'node'))
  const manifest = { name: '@deepseek-ai/dsh', version: '0.4.0-rc.1', engines: { node: '>=18' } }
  const write = () => fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify(manifest))
  write()
  assert.equal((await probeRemoteDsh(settings, connection.remoteRun)).bin, path.join(bin, 'dsh'))
  settings.ssh.dshPath = '~/.local/bin/dsh'
  assert.equal(await connection.isBuilt(), true)
  assert.equal(await connection.launchRemoteService(settings), 45123)
  assert.equal((await connection.readRemoteState(settings)).version, 'external-0.4.0-rc.1')
  const updater = new Updater({ getSettings: () => settings, connection })
  updater.queryArtifact = async () => ({ ok: true, version: '0.5.0' })
  assert.equal((await updater.check()).currentNpm, manifest.version)
  assert.match((await updater.runPipeline()).error.message, /自行更新/)
  assert.equal(fs.existsSync(path.join(home, '.dsh-tools')), false)
  assert.equal(fs.existsSync(path.join(home, '.dsh/runtime')), false)
  manifest.engines.node = '>=999'
  write()
  await assert.rejects(connection.isBuilt(), /要求 Node.js/)
  fs.unlinkSync(entry)
  await assert.rejects(connection.isBuilt(), /无法验证/)
  settings.ssh.runtimeMode = 'managed'
  assert.equal(await connection.isBuilt(), false)
})

test('Mac launcher following Desktop current is not a second installation', posix, async t => {
  const { home, settings, connection, bin } = fixture(t)
  settings.ssh.runtimeMode = 'ask'
  const launcher = path.join(home, '.dsh/bin/dsh')
  fs.mkdirSync(path.dirname(launcher), { recursive: true })
  fs.writeFileSync(launcher, '#!/bin/sh\nCURRENT="$HOME/.dsh/runtime/current"\ntouch "$HOME/ran"\n', { mode: 0o755 })
  fs.symlinkSync(launcher, path.join(bin, 'dsh'))
  assert.equal(await probeRemoteDsh(settings, connection.remoteRun), null)
  assert.equal(fs.existsSync(path.join(home, 'ran')), false)
  settings.ssh.runtimeMode = 'existing'
  await assert.rejects(connection.isBuilt(), /托管/)
})

test('an SSH failure or invalid path never authorizes installation', async t => {
  const { settings } = fixture(t)
  await assert.rejects(probeRemoteDsh(settings, async () => ({ code: 255, lines: [] })), /SSH/)
  settings.ssh.dshPath = 'relative/path'
  await assert.rejects(probeRemoteDsh(settings, () => assert.fail()), /绝对路径/)
})

test('SSH adopts a live Desktop service even when the chosen installation differs', posix, async t => {
  const { settings, connection } = fixture(t)
  const server = require('node:http').createServer((req, res) => res.end('<html>__DSH_BOOT__</html>'))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { connection.stopHealthMonitor(); server.close(); server.closeAllConnections() })
  const port = server.address().port
  connection.resolvedTools = () => ({ ssh: '/usr/bin/true' })
  connection.ensureRemoteMachineId = async () => '12345678'
  connection.existingDsh = async () => ({ version: '0.4.0-rc.1' })
  connection.readRemoteState = async () => ({ port, pid: 1234, version: 'npm0.4.0-rc.1' })
  connection.remoteProbePort = async () => true
  connection.startTunnelOnFreePort = async () => { connection.localPort = port }
  let spared
  connection.reapStrayRemoteHosts = async (_, pid) => { spared = pid }
  connection.reapRemoteHosts = async () => assert.fail('must not stop a shared service')
  connection.launchRemoteService = async () => assert.fail('must not spawn a second service')
  await connection.connectSsh(settings)
  assert.equal(connection.status.state, 'ready')
  assert.equal(spared, 1234)
})
