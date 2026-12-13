// Started only by verify-local.mjs in its disposable Core home.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { promisify } from 'node:util'

const home = process.env.FOLIRA_PICGO_FIXTURE
assert.equal(process.cwd(), home)
assert.equal(process.env.HOME, home)
assert.equal(process.env.FOLIRA_PARENT_SECRET, undefined)
const require = createRequire(join(home, 'package.json'))
require(join(home, 'offline.cjs'))
const { PicGo } = require('picgo')
const ctx = new PicGo(join(home, '.picgo/config.json'))
const host = '127.0.0.1'

async function withServer (test) {
  const secret = randomBytes(32).toString('hex')
  const port = await ctx.server.listen(41931, host, true, secret)
  assert.ok(Number.isInteger(port))
  try {
    await test(port, secret)
  } finally {
    await ctx.server.shutdown()
    // Even a failed assertion must release the listener.
    const check = createServer()
    check.listen(port, host)
    await once(check, 'listening')
    await promisify(check.close.bind(check))()
  }
}

await assert.rejects(withServer(() => { throw Error('simulated failure') }), /simulated failure/)
await withServer(async (port, secret) => {
  const { stdout } = await promisify(execFile)(process.argv[2], [
    '--ignored', '--exact', 'commands::picgo::tests::offline_picgo_http'
  ], {
    cwd: home,
    env: { ...process.env, FOLIRA_PICGO_FIXTURE_PORT: String(port), FOLIRA_PICGO_TEST_SECRET: secret },
    windowsHide: true,
    timeout: 60000
  })
  assert.match(stdout, /1 passed/)
})
console.log('HTTP verified against the authenticated Core loopback server')
