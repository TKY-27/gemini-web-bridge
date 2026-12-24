import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'
import test from 'node:test'
import { promisify } from 'node:util'
import { createMonitor } from './monitor.mjs'
import { openProvider } from './provider.mjs'

delete process.env.GEMINI_WEB_FALLBACK
delete process.env.GEMINI_WEB_IDLE_TIMEOUT_MS

const run = promisify(execFile)
const model = { id: 'fixture', efforts: ['high'], contextWindow: 8000 }
const request = { model: 'fixture', reasoning_effort: 'high', stream: true, messages: [{ role: 'user', content: 'private-input' }] }
const completion = { request, body: Buffer.from(JSON.stringify(request)) }
const input = { model: 'fixture', reasoning: { effort: 'high' }, stream: true, input: 'private-input' }
const responses = { responses: true, request: input, body: JSON.stringify(input) }

function home(t, enabled = false) {
  const dir = mkdtempSync(join(tmpdir(), 'monitor-'))
  const old = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, GEMINI_WEB_RECORD: process.env.GEMINI_WEB_RECORD }
  process.env.HOME = process.env.USERPROFILE = dir
  delete process.env.GEMINI_WEB_RECORD
  if (enabled) process.env.GEMINI_WEB_RECORD = '1'
  t.after(() => {
    for (const [name, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    rmSync(dir, { recursive: true, force: true })
  })
  assert.equal(homedir(), dir)
  return join(dir, '.gemini-web-bridge')
}

test('authenticated snapshots and live updates isolate metadata from chat and credentials', { timeout: 8000 }, async t => {
  const dir = home(t)
  let finish
  const upstream = createServer((req, res) => {
    res.setHeader('X-Provider-Model', '4 Neon High')
    res.write('data: {"choices":[{"index":0,"delta":{"role":"assistant"}}]}\n\n')
    finish = () => res.end('data: {"model":"fixture","reasoning_effort":"high","choices":[{"index":0,"delta":{"content":"private-output"}}]}\n\n' +
      'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n' +
      'data: {"choices":[],"usage":{"prompt_tokens":400,"completion_tokens":8}}\n\ndata: [DONE]\n\n')
  })
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  t.after(() => upstream.close())
  const gateway = await openProvider('http://127.0.0.1:' + upstream.address().port, 'private-key', [model])
  t.after(gateway.close)
  const url = gateway.base + '/metrics'
  const headers = { authorization: 'Bearer ' + gateway.token }
  assert.equal((await fetch(url)).status, 401)
  const push = await fetch(url, { headers: { ...headers, accept: 'text/event-stream' } })
  assert.equal(push.headers.get('cache-control'), 'no-store')
  const stream = Readable.fromWeb(push.body)
  const lines = createInterface({ input: stream })[Symbol.asyncIterator]()
  async function update() {
    let line = await lines.next()
    if (!line.value) line = await lines.next()
    return JSON.parse(line.value.slice(6))
  }
  assert.equal((await update()).active, 0)
  const response = await fetch(gateway.base + '/chat/completions', { method: 'POST', headers, body: completion.body })
  const running = await update()
  assert.equal(running.active, 1)
  assert.equal(running.sessions[0].ttftMs, null)
  assert.equal(running.sessions[0].requestedThinking, 'high')
  finish()
  assert.match(await response.text(), /private-output/)
  const done = await update()
  stream.destroy()
  assert.equal(done.success, 1)
  assert.equal(done.active, 0)
  assert.equal(done.inputTokens, 400)
  assert.equal(done.outputTokens, 8)
  assert.equal(done.estimatedInput, 0)
  assert.equal(done.recent[0].reportedModel, 'fixture')
  assert.equal(done.recent[0].reportedThinking, 'high')
  assert.equal(done.recent[0].providerModel, '4 Neon High')
  assert.ok(done.recent[0].ttftMs >= 100)
  assert.doesNotMatch(JSON.stringify([running, done]), /private-|Bearer/)
  assert.ok(!JSON.stringify(done).includes(gateway.token))
  assert.ok(!existsSync(dir))

  mkdirSync(dir)
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ port: Number(new URL(url).port), token: gateway.token }))
  const { stdout, stderr } = await run(process.execPath, ['integrations/dashboard.mjs', '--once'])
  assert.match(stdout, /1 succeeded \(100.0%\)/)
  assert.match(stdout, /Context 400 \/ 8,000 \(5.0%\)/)
  assert.ok(!(stdout + stderr).includes(gateway.token))
})

async function monitorServer(t) {
  const monitor = createMonitor()
  const server = createServer(monitor.route)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const snapshot = () => fetch('http://127.0.0.1:' + server.address().port + '/v1/metrics').then(r => r.json())
  return { ...monitor, snapshot }
}

test('estimates, fallback metadata, redacted failures and cancellations stay distinct with bounded history', async t => {
  home(t)
  const { start, snapshot } = await monitorServer(t)
  for (let i = 0; i < 33; i++) start(completion, model).end('cancelled')
  const trace = start(responses, model)
  trace.observe({ provider_model: 'primary' }, true)
  trace.fallback(JSON.stringify({ ...input, model: 'alternate' }))
  trace.observe({ type: 'response.output_text.delta', delta: 'abcdefgh' })
  trace.first()
  const current = (await snapshot()).sessions[0]
  assert.equal(current.estimatedOutput, 2)
  assert.equal(current.outputTokens, null)
  assert.equal(current.providerModel, null)
  assert.equal(current.contextWindow, null)
  assert.equal(current.reportedThinking, null)
  trace.observe({ type: 'response.completed', response: { model: 'alternate', reasoning: { effort: 'low' }, usage: { input_tokens: 9, output_tokens: 7 } } })
  trace.end('error', 'private-error')
  trace.end('success')
  const data = await snapshot()
  assert.equal(data.errors, 1)
  assert.equal(data.success, 0)
  assert.equal(data.cancelled, 33)
  assert.equal(data.recent.length, 32)
  assert.equal(data.recent[0].fallback, true)
  assert.equal(data.recent[0].requestedModel, 'fixture')
  assert.equal(data.recent[0].reportedModel, 'alternate')
  assert.equal(data.recent[0].reportedThinking, 'low')
  assert.equal(data.outputTokens, 7)
  assert.equal(data.estimatedOutput, 0)
  assert.doesNotMatch(JSON.stringify(data), /private-/)
})

test('opt-in files replay only upstream frames, preserve failures and stop at private storage bounds', async t => {
  const dir = join(home(t, true), 'recordings')
  const { start, snapshot } = await monitorServer(t)
  const frame = { choices: [{ delta: { content: 'private-output' } }] }
  const trace = start(completion, model)
  trace.observe({ provider_model: 'header only' }, true)
  trace.observe(frame)
  await trace.end('success')
  const file = join(dir, '1.json')
  assert.deepEqual(JSON.parse(readFileSync(file)).request, request)
  if (process.getuid) {
    assert.equal(statSync(dir).mode & 0o777, 0o700)
    assert.equal(statSync(file).mode & 0o777, 0o600)
  }
  const replay = i => run(process.execPath, ['integrations/replay.mjs', join(dir, i + '.json')])
  assert.equal((await replay(1)).stdout, 'data: {"choices":[{"delta":{"content":"private-output"}}]}\n\ndata: [DONE]\n\n')

  const fail = start(completion, model)
  fail.observe(frame)
  await fail.end('error')
  await assert.rejects(replay(2), error => error.code === 1 && !error.stdout.includes('[DONE]') && error.stderr.includes('error'))
  const response = start(responses, model)
  response.observe({ type: 'response.completed', response: { status: 'completed' } })
  await response.end('success')
  assert.equal((await replay(3)).stdout, 'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n')
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file)), frames: [{ error: { message: 'private-error' } }] }))
  await assert.rejects(replay(1), error => error.code === 1 && !error.stdout && !error.stderr.includes('private-error'))
  const large = start(completion, model)
  large.observe({ text: 'a'.repeat(1024 * 1024) })
  await large.end('success')
  assert.equal(readdirSync(dir).length, 3)
  for (let i = 4; i <= 32; i++) writeFileSync(join(dir, i + '.json'), 'existing')
  await start(completion, model).end('success')
  assert.equal(readFileSync(join(dir, '32.json'), 'utf8'), 'existing')
  assert.equal(readdirSync(dir).length, 32)
  assert.deepEqual((await snapshot()).recording, { enabled: true, saved: 3, skipped: 2 })
})

test('unsafe Unix recording permissions skip capture without failing the request', { skip: !process.getuid }, async t => {
  const dir = join(home(t, true), 'recordings')
  mkdirSync(dir, { recursive: true })
  chmodSync(dir, 0o755)
  const { start, snapshot } = await monitorServer(t)
  const trace = start(completion, model)
  trace.observe({ choices: [{ delta: { content: 'private-output' } }] })
  await trace.end('success')
  assert.deepEqual(readdirSync(dir), [])
  const data = await snapshot()
  assert.equal(data.success, 1)
  assert.equal(data.recording.skipped, 1)
})

test('only protocol metadata reaches metrics and terminal Responses output counts once', async t => {
  home(t)
  const { start, snapshot } = await monitorServer(t)
  const chat = start(completion, model)
  chat.observe({ message: { model: 'private-message' }, response: { model: 'private-response' },
    reasoning: { effort: 'private-alias' }, output_config: { effort: 'high' }, thinking: { type: 'enabled' } })
  chat.end('error')
  const terminal = { type: 'response.completed', response: {
    output: [{ type: 'message', content: [{ type: 'output_text', text: 'abcdefgh' }] }],
  } }
  for (const streamed of [false, true]) {
    const trace = start(responses, model)
    if (streamed) trace.observe({ type: 'response.output_text.delta', delta: 'abcdefgh' })
    trace.observe(terminal)
    trace.end('success')
  }
  const data = await snapshot()
  assert.doesNotMatch(JSON.stringify(data), /private-/)
  assert.equal(data.recent[2].reportedThinking, null)
  assert.deepEqual(data.recent.map(r => r.estimatedOutput), [2, 2, null])
})

test('reported effort prefers the protocol field, then the alternate alias, then thinking_level', async t => {
  home(t)
  const { start, snapshot } = await monitorServer(t)
  for (const [params, fields] of [
    [completion, { reasoning_effort: 'medium', reasoning: { effort: 'low' }, thinking_level: 'high' }],
    [responses, { reasoning: { effort: 'minimal' }, reasoning_effort: 'low', thinking_level: 'high' }],
    [completion, { reasoning: { effort: 'low' }, thinking_level: 'high' }],
    [responses, { reasoning_effort: 'medium', thinking_level: 'high' }],
    [completion, { thinking_level: 'high' }],
  ]) {
    const trace = start(params, model)
    trace.observe(params.responses ? { type: 'response.completed', response: fields } : fields)
    trace.end('success')
  }
  assert.deepEqual((await snapshot()).recent.map(r => r.reportedThinking), ['high', 'medium', 'low', 'minimal', 'medium'])
})

test('retry and fallback clear prior metadata and capture only the final wire request and frames', async t => {
  const dir = join(home(t, true), 'recordings')
  const { start, snapshot } = await monitorServer(t)
  const final = { choices: [{ delta: { content: 'done' }, finish_reason: 'stop' }] }
  for (const fallback of [false, true]) {
    const trace = start(completion, model)
    trace.observe({ model: 'old', provider_model: 'old provider', reasoning_effort: 'low',
      usage: { prompt_tokens: 8, completion_tokens: 4 }, error: { code: 'rate_limit_exceeded' } })
    const expected = fallback ? { ...request, model: 'backup' } : request
    if (fallback) trace.fallback(JSON.stringify(expected))
    else trace.retry()
    trace.observe(final)
    await trace.end('success')
    const row = (await snapshot()).recent[0]
    assert.equal(row.reportedModel, null)
    assert.equal(row.reportedThinking, null)
    assert.equal(row.providerModel, null)
    assert.equal(row.inputTokens, null)
    assert.equal(row.estimatedOutput, 1)
    assert.equal(row.contextWindow, fallback ? null : 8000)
    const saved = JSON.parse(readFileSync(join(dir, fallback ? '2.json' : '1.json')))
    assert.deepEqual(saved.request, expected)
    assert.deepEqual(saved.frames, [final])
    assert.equal(saved.fallback, fallback)
  }
})
