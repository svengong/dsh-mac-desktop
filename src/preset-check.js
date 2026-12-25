'use strict'

// Run with the candidate's Node and dependencies, locally or over SSH. Both
// installers stage in <home>/runtime/<version> and supply a disposable DSH_HOME.
// --dump-config alone checks the shipped profile, not the user's default preset.
function checkWebPreset() {
  const fs = require('node:fs')
  const path = require('node:path')
  const home = path.resolve('../..')
  const web = path.join(home, 'profiles', 'web')
  const manifest = path.join(web, 'package.json')
  if (!fs.existsSync(manifest)) return

  // Use DSH's own patch semantics, without booting plugins or evaluating !!js.
  // loadProfileDirectory can migrate package.json, so give it a private copy.
  const anchor = path.resolve('node_modules/@deepseek-ai/dsh/package.json')
  const runtime = require('node:module').createRequire(anchor)
  const boot = runtime('@deepseek-ai/dsh-app-boot')
  const dir = path.join(process.env.DSH_HOME, 'preset-check', 'web')
  fs.mkdirSync(dir, { recursive: true })
  fs.copyFileSync(manifest, path.join(dir, 'package.json'))
  const modules = path.join(web, 'node_modules')
  if (fs.existsSync(modules)) fs.symlinkSync(modules, path.join(dir, 'node_modules'), 'junction')
  const compat = path.join(web, boot.PROFILE_COMPATIBILITY_FILENAME)
  if (fs.existsSync(compat)) fs.copyFileSync(compat, path.join(dir, boot.PROFILE_COMPATIBILITY_FILENAME))
  const profile = boot.loadProfileDirectory('dsh', dir, anchor)
  const entries = boot.composeEntries([
    ...profile.layers.map(layer => layer.patches),
    ...[web, home].map(root => boot.loadOptionalPatches('dsh', path.join(root, 'cordis.patch.yml')) ?? []),
  ])
  const enabled = row => row.disabled === undefined || row.disabled === false
  const registry = entries.find(row => enabled(row) && row.name === '@deepseek-ai/dsh-agent-preset-registry')?.config
  const id = registry?.selectedDefault ?? registry?.default
  if (typeof id !== 'string') return
  const preset = entries.find(row => enabled(row) && row.name === '@deepseek-ai/dsh-agent-preset' && row.config?.id === id)
  if (!preset) return

  const retired = new Set(['@deepseek-ai/dsh-workflow-ptc', '@deepseek-ai/dsh-tool-workflow', '@deepseek-ai/dsh-tool-ralph'])
  const missing = new Set()
  function visit(rows) {
    if (!Array.isArray(rows)) return
    for (const row of rows) {
      if (!enabled(row)) continue
      if (row.group || row.name === 'cordis:group') visit(row.config)
      if (!retired.has(row.name)) continue
      try {
        runtime.resolve(row.name)
      } catch {
        try { require('node:module').createRequire(manifest).resolve(row.name) }
        catch { missing.add(row.name) }
      }
    }
  }
  visit(preset.config.plugins)
  if (missing.size) {
    const label = /^[\w.-]{1,80}$/.test(id) ? '「' + id + '」' : ''
    console.error('Error: 默认预设' + label + '依赖新版本缺少的插件：' + [...missing].join('、')
      + '。已保留当前运行时。请先更新自定义预设或切换到标准预设，再重试升级。')
    process.exitCode = 1
  }
}

// Older CLIs may not expose the composer. Only a confirmed incompatibility
// should veto an upgrade. Never forward errors containing user YAML or secrets.
const PRESET_CHECK = `try { (${checkWebPreset.toString()})() } catch { console.log('未能检查自定义预设兼容性。') }`

module.exports = { PRESET_CHECK }
