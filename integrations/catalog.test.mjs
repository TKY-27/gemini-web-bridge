import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const serve = join(import.meta.dirname, 'serve.mjs')
const configure = join(import.meta.dirname, 'installer/configure.mjs')
const chat = { id: 'gemini-argon-task', input_modalities: ['text', 'image', 'audio', 'video', 'file'],
  context_window: 1000000, thinking_levels: ['low', 'high'], available_account_count: 1 }

async function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'gwb-catalog-'))
  const file = join(home, '.gemini-web-bridge/config.json')
  const state = { data: [{ id: 'gemini-auto' }], discoveries: 0, completions: 0 }
  const backend = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, undefined)
    if (req.url === '/v1/models') {
      state.discoveries++
      await state.hold
      res.end(JSON.stringify({ data: state.data }))
    } else {
      state.completions++
      res.writeHead(503).end('{}')
    }
  }).listen(0, '127.0.0.1')
  await once(backend, 'listening')
  let gateway
  t.after(async () => {
    if (gateway?.exitCode === null) {
      const exit = once(gateway, 'exit')
      gateway.kill()
      await exit
    }
    backend.close()
    rmSync(home, { recursive: true, force: true, maxRetries: 3 })
  })
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const port = probe.address().port
  await new Promise(resolve => probe.close(resolve))
  const env = { HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot,
    GEMINI_WEB_BASE_URL: 'http://127.0.0.1:' + backend.address().port + '/v1',
    GEMINI_WEB_BRIDGE_PORT: String(port) }
  const run = (...args) => exec(process.execPath, args, { env })
  const saved = () => JSON.parse(readFileSync(file))
  async function start() {
    gateway = spawn(process.execPath, [serve], { env, stdio: ['ignore', 'pipe', 'inherit'] })
    await once(gateway.stdout, 'data')
    state.discoveries = 0
    const headers = { Authorization: 'Bearer ' + saved().token }
    const base = 'http://127.0.0.1:' + port + '/v1'
    return (path, options) => fetch(base + path, { headers, ...options })
  }
  return { state, file, saved, env, run, start }
}

test('registration identifies new chat models, retains caps and preserves unrelated settings', async t => {
  const { state, file, saved, env, run } = await fixture(t)
  env.GEMINI_WEB_CONTEXT_LIMIT = '32768'
  await run(configure, '--service')
  writeFileSync(file, JSON.stringify({ ...saved(), custom: { keep: true } }))
  delete env.GEMINI_WEB_CONTEXT_LIMIT
  state.data = [
    chat, { id: 'gemini-new', output_modalities: ['text'], context_length: 8192 },
    { id: 'gemini-unknown' }, { id: 'gemini-art', input_modalities: ['text', 'image'] },
    { id: 'gemini-auto', output_modalities: ['image'] }, { ...chat, id: 'gemini-argon-task-local' },
    { ...chat, id: 'gemini-alias', alias_of: 'gemini-canvas' }, { ...chat, id: 'gemini-argon-deep-research' },
    { ...chat, id: 'gemini-x/../../profile' }, { ...chat, id: 'gemini-unavailable', available_account_count: 0 },
    { ...chat, id: 'gemini-huge', max_tokens: 32768 },
  ]
  await run(configure, '--service', '--install')
  assert.deepEqual(saved().models.map(m => [m.id, m.contextWindow]), [['gemini-argon-task', 32768], ['gemini-new', 8192]])
  assert.deepEqual(saved().custom, { keep: true })
  assert.equal(saved().contextLimit, '32768')
})

test('authenticated discovery and forced refresh atomically replace the live list only', { timeout: 15000 }, async t => {
  const { state, file, env, run, start } = await fixture(t)
  env.GEMINI_WEB_CONTEXT_LIMIT = '65536'
  await run(configure, '--service')
  const original = readFileSync(file)
  delete env.GEMINI_WEB_CONTEXT_LIMIT
  const request = await start()
  const list = async () => (await (await request('/models')).json()).data
  state.data = [chat]
  assert.equal((await request('/models/refresh', { method: 'POST', headers: {} })).status, 401)
  await run(serve, '--check')
  assert.equal(state.discoveries, 0)
  const entries = await Promise.all(Array.from({ length: 8 }, list))
  assert.equal(state.discoveries, 1)
  for (const entry of entries) assert.deepEqual(entry, [{
    object: 'model', id: 'gemini-argon-task', display_name: 'gemini-argon-task', context_window: 65536,
    input_modalities: ['text', 'image'], thinking_levels: ['low', 'high'],
  }])
  for (const bad of [[], [chat, chat], [{ id: 'gemini-auto' }, { id: 'gemini-bad', input_modalities: [true] }]]) {
    state.data = bad
    assert.equal((await request('/models/refresh', { method: 'POST' })).status, 503)
    assert.deepEqual(await list(), entries[0])
  }
  state.data = [{ id: 'gemini-neon', context_length: 4096 }]
  assert.match((await run(serve, '--refresh')).stdout, /gemini-neon/)
  assert.deepEqual((await list()).map(m => [m.id, m.context_window]), [['gemini-neon', 4096]])
  assert.deepEqual(readFileSync(file), original)
})

test('busy discovery leaves completions responsive and preserves the breaker of an unchanged model', { timeout: 15000 }, async t => {
  const { state, run, start } = await fixture(t)
  await run(configure, '--service')
  const request = await start()
  const complete = () => request('/chat/completions', {
    method: 'POST', body: JSON.stringify({ model: 'gemini-auto', messages: [{ role: 'user', content: 'hi' }] }),
  })
  const gate = Promise.withResolvers()
  state.hold = gate.promise
  state.data.push(chat)
  try {
    for (let i = 0; i < 3; i++) assert.equal((await complete()).status, 503)
    assert.equal(state.discoveries, 1)
    assert.equal(state.completions, 3)
  } finally {
    gate.resolve()
  }
  assert.equal((await (await request('/models')).json()).data.length, 2)
  assert.equal((await complete()).status, 503)
  assert.equal(state.completions, 3)
})
