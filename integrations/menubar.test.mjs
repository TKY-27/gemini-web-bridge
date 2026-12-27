import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

const run = promisify(execFile)

test('macOS menu isolates shared quota from authenticated metrics and clears failed readings',
  { skip: process.platform !== 'darwin' }, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'bridge-menu-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const binary = join(dir, 'MenuTests')
    await run('swiftc', ['-swift-version', '6', 'integrations/macos/BridgeMenu.swift',
      'integrations/macos/QuotaBackend.swift', 'integrations/macos/tests/MenuTests.swift', '-o', binary])

    let metrics = 0
    let snapshots = 0
    let pending
    const server = createServer((req, res) => {
      if (req.url === '/v1/metrics') {
        assert.equal(req.headers.authorization, 'Bearer fixture')
        res.end(JSON.stringify({ active: 1, success: ++metrics, errors: 3 }))
        if (metrics === 2) pending?.()
        return
      }
      assert.equal(req.url, '/api/accounts/usage')
      assert.equal(req.headers.authorization, undefined)
      assert.equal(req.headers.cookie, undefined)
      if (++snapshots > 1) return res.writeHead(302, { Location: '/unexpected' }).end()
      // Only a second metrics poll can release the first quota response.
      pending = () => res.end(JSON.stringify({ accounts: [
        { state: 'unavailable' },
        { state: 'ready', usage: { fetched_at: new Date(), weekly: { used_ratio: 0.2, reset_at: new Date(Date.now() + 60000) } } },
      ] }))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => server.close())
    const { port } = server.address()
    const file = join(dir, 'config.json')
    writeFileSync(file, JSON.stringify({ port, token: 'fixture', url: 'http://127.0.0.1:' + port + '/v1' }))
    await run(binary, [file], { timeout: 15000 })
    assert.ok(metrics >= 2 && snapshots >= 2)
  })
