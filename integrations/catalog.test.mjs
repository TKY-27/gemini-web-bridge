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
    if (req.url === '/readyz') {
      res.end(JSON.stringify(state.ready))
    } else if (req.url === '/v1/models') {
      state.discoveries++
      await state.hold
      res.end(JSON.stringify({ data: state.data }))
      if (state.next) state.data = state.next
    } else {
      state.completions++
      if (state.reply) res.end(JSON.stringify(state.reply))
      else res.writeHead(503).end('{}')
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
    object: 'model', id: 'gemini-argon-task', display_name: 'gemini-argon-task', context_window: 65536, max_tokens: 32768,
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
  await assert.rejects(run(serve, '--doctor'), error => {
    assert.equal(error.code, 1)
    assert.match(error.stderr, /Saved registrations differ from backend/)
    assert.doesNotMatch(error.stderr, /--refresh/)
    return true
  })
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

test('a new model or effort is discovered before the first completion, even with a fresh cache', async t => {
  const { state, run, start } = await fixture(t)
  await run(configure, '--service')
  const request = await start()
  await request('/models')
  const send = effort => request('/chat/completions', {
    method: 'POST', body: JSON.stringify({ model: chat.id, reasoning_effort: effort, messages: [{ role: 'user', content: 'hi' }] }),
  })
  state.data = [chat]
  state.reply = { choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }
  assert.equal((await send('low')).status, 200)
  assert.equal(state.completions, 1)
  state.data = [{ ...chat, thinking_levels: ['medium'] }]
  assert.equal((await send('medium')).status, 200)
  assert.equal(state.completions, 2)
  assert.equal((await send('high')).status, 400)
  assert.equal(state.completions, 2)
})

test('Pi loads live models at startup and in the picker without rewriting the saved list', async t => {
  const { state, file, run, start } = await fixture(t)
  await run(configure, '--service')
  const original = readFileSync(file)
  const extension = new URL('./pi-extension/index.mjs', import.meta.url)
  const firstModel = () => run('--input-type=module', '-e', `
    import register from '${extension}'
    await register({ on() {}, registerProvider(name, config) { console.log(config.models[0].id) } })
  `)
  assert.equal((await firstModel()).stdout.trim(), 'gemini-auto')
  await start()
  state.data = [chat]
  state.next = [{ id: 'gemini-neon', thinking_levels: ['high'] }]
  const probe = `
    import register from '${extension}'
    let provider
    await register({ on() {}, registerProvider(name, config) { provider = config } })
    const [first] = provider.models
    const [next] = await provider.refreshModels()
    console.log(JSON.stringify([first.id, first.maxTokens, next.id, next.thinkingLevelMap.high]))
  `
  const { stdout } = await run('--input-type=module', '-e', probe)
  assert.deepEqual(JSON.parse(stdout), [chat.id, 65536, 'gemini-neon', 'high'])
  const gate = Promise.withResolvers()
  state.hold = gate.promise
  try {
    assert.equal((await firstModel()).stdout.trim(), 'gemini-neon')
  } finally {
    gate.resolve()
  }
  assert.deepEqual(readFileSync(file), original)
})

test('setup page reports guest, imported and empty catalogs without exposing gateway credentials', async t => {
  const { state, saved, run, start } = await fixture(t)
  await run(configure, '--service')
  const request = await start()
  const { port, token, url } = saved()
  const base = 'http://127.0.0.1:' + port
  const headers = { 'Sec-Fetch-Site': 'same-origin' }
  const status = async () => (await fetch(base + '/ui/status', { headers })).json()
  for (const [path, mime] of [['/', 'text/html'], ['/app.css', 'text/css'], ['/font.css', 'text/css'], ['/app.js', 'text/javascript']]) {
    const response = await fetch(base + path)
    assert.equal(response.status, 200)
    assert.ok(response.headers.get('content-type').startsWith(mime))
    assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'none'/)
    assert.ok(!(await response.text()).includes(token))
  }
  assert.equal((await request('/models', { headers: {} })).status, 401)
  assert.equal((await fetch(base + '/ui/status')).status, 403)
  assert.equal((await fetch(base + '/ui/status', { headers: { ...headers, Origin: 'https://example.org' } })).status, 403)
  state.ready = { accounts: 0, available: 0 }
  assert.equal((await status()).account, 'guest')
  state.ready = { accounts: 1, available: 1, private: token }
  state.data = [chat]
  assert.deepEqual(await status(), {
    backendUrl: new URL('/', url).href, customSettings: true, online: true, account: 'ready', active: 0, waiting: 0,
    models: [{ id: chat.id, name: chat.id, efforts: ['low', 'high'] }],
  })
  state.data = []
  state.ready = { accounts: 1, available: 0 }
  const empty = await status()
  assert.equal(empty.online, true)
  assert.equal(empty.account, 'unavailable')
  assert.deepEqual(empty.models, [])
  assert.equal((await (await request('/models')).json()).data[0].id, chat.id)
})

test('Pi offloads old Task results only for its own read-enabled route and cleans up on shutdown', async t => {
  const { env, run } = await fixture(t)
  await run(configure, '--service')
  const extension = new URL('./pi-extension/index.mjs', import.meta.url)
  env.TMPDIR = env.HOME
  await run('--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import { existsSync, readFileSync, statSync } from 'node:fs'
    import register from '${extension}'
    const hooks = {}
    const model = { id: 'gemini-neon-task' }
    await register({
      registerProvider(provider, config) { Object.assign(model, { provider, baseUrl: config.baseUrl }) },
      on(event, fn) { hooks[event] = fn },
    })
    const original = 'start' + 'x'.repeat(400000) + 'end'
    const payload = {
      model: model.id, tools: [{ type: 'function', function: { name: 'read' } }],
      messages: [{ role: 'system', content: 'rules' }, { role: 'user', content: 'fix' },
        { role: 'assistant', tool_calls: [{ id: 'a' }] }, { role: 'tool', tool_call_id: 'a', content: original },
        { role: 'assistant', tool_calls: [{ id: 'b' }] }, { role: 'tool', tool_call_id: 'b', content: original.slice(-4000) }],
    }
    const send = (body = payload, route = model) => hooks.before_provider_request({ payload: body }, { model: route })
    assert.equal(send(payload, { ...model, provider: 'other' }), undefined)
    assert.equal(send({ ...payload, tools: [] }), undefined)
    assert.equal(send({ ...payload, messages: payload.messages.slice(-2) }), undefined)
    const next = send()
    assert.equal(payload.messages[3].content, original)
    assert.deepEqual(next.messages.slice(0, 3), payload.messages.slice(0, 3))
    assert.deepEqual(next.messages.slice(4), payload.messages.slice(4))
    assert.equal(next.messages[3].tool_call_id, 'a')
    assert.ok(JSON.stringify(next).length < 10000)
    assert.deepEqual(send(), next)
    const file = next.messages[3].content.split('[Full text: ')[1].split(']')[0]
    assert.equal(readFileSync(file, 'utf8'), original)
    if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600)
    hooks.session_shutdown()
    assert.equal(existsSync(file), false)
  `)
})
