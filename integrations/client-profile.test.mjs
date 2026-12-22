import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { json } from 'node:stream/consumers'
import test from 'node:test'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const cli = join(import.meta.dirname, 'gemini-web.mjs')

test('client profiles preserve existing Codex settings', async t => {
  const home = mkdtempSync(join(tmpdir(), 'gwb clients '))
  t.after(() => rmSync(home, { recursive: true, maxRetries: 3 }))
  const env = { HOME: home, USERPROFILE: home, PATH: process.env.PATH, CODEX_HOME: join(home, 'custom codex'),
    XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local/share'), XDG_CACHE_HOME: join(home, '.cache') }
  const options = { cwd: home, env, timeout: 20000 }
  const dir = join(home, '.gemini-web-bridge')
  mkdirSync(dir)
  mkdirSync(env.CODEX_HOME)
  const defaults = join(env.CODEX_HOME, 'config.toml')
  writeFileSync(defaults, 'model = "ordinary-model"\n')
  let legacy = true
  let token = 'fixture-original'
  const gateway = createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer ' + token) return res.writeHead(401).end()
    if (req.url === '/v1/diagnostics') return res.writeHead(legacy ? 404 : 200).end('{"waiting":0}')
    if (req.url.startsWith('/v1/models?')) return res.end('{"models":[]}')
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [
      { id: 'fixture', context_window: 131072, max_tokens: 8192 },
    ] }))
    if (req.url !== '/v1/responses' || (await json(req)).model !== 'fixture') return res.writeHead(400).end()
    const item = { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: 'PROFILE_OK', annotations: [] }] }
    const response = { id: 'resp_1', object: 'response', model: 'fixture', status: 'completed', output: [item] }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end([{ type: 'response.output_item.done', output_index: 0, item }, { type: 'response.completed', response }]
      .map(e => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join(''))
  }).listen(0, '127.0.0.1')
  await once(gateway, 'listening')
  t.after(() => gateway.close())
  const port = gateway.address().port
  const save = () => writeFileSync(join(dir, 'config.json'), JSON.stringify({ port, token }))
  const create = id => exec(process.execPath, [cli, 'codex-profile', '--model', id], options)
  writeFileSync(join(dir, 'config.json'), '{"token":"private-token",}')
  await assert.rejects(create('fixture'), error =>
    error.stderr.includes('Cannot read the installed bridge configuration') && !error.stderr.includes('private-token'))
  save()
  await assert.rejects(create('fixture'), /make connect/)
  legacy = false
  await assert.rejects(create('unknown'), /Model unavailable/)
  await create('fixture')
  const path = join(env.CODEX_HOME, 'gemini-web.config.toml')
  const profile = readFileSync(path, 'utf8')
  assert.ok(!profile.includes(token))
  assert.match(profile, /model_context_window = 131072/)
  token = 'fixture-rotated'
  save()
  const skip = process.env.RUN_CODING_CLIS !== '1'
  await t.test('Codex loads the profile with a rotated gateway token', { skip }, async () => {
    const run = exec('codex', ['-p', 'gemini-web', 'exec', '--skip-git-repo-check', '--ephemeral', 'Hello'], options)
    run.child.stdin.end()
    assert.match((await run).stdout, /PROFILE_OK/)
  })
  await t.test('OpenCode applies the context cap and keeps the output limit', { skip }, async () => {
    env.GEMINI_WEB_BASE_URL = 'http://127.0.0.1:' + port + '/v1'
    env.GEMINI_WEB_API_KEY = token
    env.GEMINI_WEB_CONTEXT_LIMIT = '65536'
    const { stdout } = await exec(process.execPath, [cli, 'opencode', '--model', 'fixture', '--', 'debug', 'config'], options)
    const provider = JSON.parse(stdout).find(row => row.info?.providers?.['gemini-web-local']).info.providers['gemini-web-local']
    assert.deepEqual(provider.models.fixture.limit, { context: 65536, output: 8192 })
  })
  writeFileSync(path, '# user edits\n')
  await assert.rejects(create('fixture'), /EEXIST/)
  assert.equal(readFileSync(path, 'utf8'), '# user edits\n')
  assert.equal(readFileSync(defaults, 'utf8'), 'model = "ordinary-model"\n')
})
