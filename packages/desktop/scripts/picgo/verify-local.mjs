// Opt-in integration test. npm may only read its cache. The real CLI and
// its standalone HTTP server both use a disposable PicGo home and a plugin
// that returns an .invalid URL without connecting to a provider.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const desktop = fileURLToPath(new URL('../../', import.meta.url))
const windows = process.platform === 'win32'
function run (cmd, args, cwd, env = process.env) {
  const result = spawnSync(cmd, args, { cwd, env, encoding: 'utf8', windowsHide: true, timeout: 300000, maxBuffer: 32 * 1024 * 1024 })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(result.stderr + result.stdout)
  return result.stdout
}

const output = run('cargo', [
  'test', '--offline', '--locked', '--lib', '--no-run', '--message-format=json'
], join(desktop, 'src-tauri'))
const binary = output.trim().split('\n').map(line => JSON.parse(line))
  .find(record => record.executable && record.target?.name === 'folira_lib')?.executable
assert.ok(binary, 'Missing Rust test binary')

const temp = join(desktop, '../../.tmp')
mkdirSync(temp, { recursive: true })
function withHome (test) {
  const scratch = mkdtempDisposableSync(join(temp, 'folira-picgo-'))
  try {
    test(scratch.path)
  } finally {
    scratch.remove()
    assert.ok(!existsSync(scratch.path))
  }
}

function environment (home, parent) {
  const env = { HOME: home, USERPROFILE: home, LOCALAPPDATA: home, APPDATA: home, TEMP: home, TMP: home, TMPDIR: home }
  for (const key of ['PATH', 'PATHEXT', 'SystemRoot', 'ComSpec', 'WINDIR', 'LANG', 'LC_ALL']) {
    if (parent[key]) env[key] = parent[key]
  }
  return env
}

assert.throws(() => withHome(() => { throw Error('cleanup check') }), /cleanup check/)
const cache = process.env.npm_config_cache || (windows ? join(process.env.LOCALAPPDATA, 'npm-cache') : join(homedir(), '.npm'))
withHome(home => {
  const config = join(home, '.picgo')
  const saveJson = (file, data) => writeFileSync(file, JSON.stringify(data))
  const preload = join(home, 'offline.cjs')
  const base = environment(home, process.env)
  assert.deepEqual(environment(home, { PATH: 'bin', FOLIRA_PARENT_SECRET: 'hidden', NODE_OPTIONS: 'hidden' }), environment(home, { PATH: 'bin' }))
  const npmEnv = { ...base, npm_config_cache: cache, npm_config_update_notifier: 'false', npm_config_offline: 'true' }
  saveJson(join(home, 'package.json'), { private: true })
  const args = ['install', '--prefix', '.', '--package-lock=true', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--registry=https://registry.npmjs.org', 'picgo@3.2.0']
  if (windows) run('cmd.exe', ['/d', '/c', 'npm.cmd', ...args], home, npmEnv)
  else run('npm', args, home, npmEnv)
  const lock = JSON.parse(readFileSync(join(home, 'package-lock.json'), 'utf8'))
  const pkg = lock.packages['node_modules/picgo']
  assert.equal(pkg.integrity, 'sha512-wZINcVuF8oP5c7CFMzhegVjMj87GguG/VTJ13VGuPVkvzaNKyYsvGsB8h2zFLlm6Jc12QPbKb40oFHIPJ3sEoA==')

  const plugin = 'picgo-plugin-folira-local'
  const dir = join(config, 'node_modules', plugin)
  mkdirSync(dir, { recursive: true })
  saveJson(join(config, 'config.json'), {
    picBed: { uploader: 'folira-local', current: 'folira-local' },
    picgoPlugins: { [plugin]: true }
  })
  saveJson(join(config, 'package.json'), { name: 'picgo-plugins', dependencies: { [plugin]: '1.0.0' } })
  saveJson(join(dir, 'package.json'), { name: plugin, version: '1.0.0', main: 'index.js' })
  function localUploader (ctx) {
    return {
      register () {
        ctx.helper.uploader.register('folira-local', {
          name: 'Folira local',
          async handle (context) {
            for (const item of context.output) {
              if (!Buffer.isBuffer(item.buffer)) throw Error('missing image')
              if (item.fileName === 'failure.png') throw Error('network unreachable')
              item.imgUrl = 'https://example.invalid/' + encodeURIComponent(item.fileName)
              delete item.buffer
            }
            return context
          }
        })
      }
    }
  }
  writeFileSync(join(dir, 'index.js'), 'module.exports = ' + localUploader.toString())
  writeFileSync(preload, "require('node:net').Socket.prototype.connect = function () { throw Error('offline fixture') }")
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==', 'base64')
  for (const name of ['中文 路径.png', 'failure.png']) writeFileSync(join(home, name), png)

  const env = {
    ...base,
    FOLIRA_PICGO_FIXTURE: home,
    NODE_OPTIONS: '--require="' + preload.replaceAll('\\', '/') + '"'
  }
  const test = (name, environment) => run(binary, ['--ignored', '--exact', name, '--nocapture'], home, environment)
  const cli = test('commands::picgo_core::tests::offline_picgo_cli', env)
  assert.match(cli, /1 passed/)
  console.log('CLI verified with picgo@3.2.0 and local plugin')

  const output = run(process.execPath, [join(desktop, 'scripts/picgo/http-fixture.mjs'), binary], home, env)
  assert.match(output, /HTTP verified/)
  console.log('HTTP verified with temporary authentication and failure cleanup')
})
