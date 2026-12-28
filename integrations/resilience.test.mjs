import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, ServerResponse } from 'node:http'
import { json } from 'node:stream/consumers'
import test from 'node:test'
import { openProvider, relayStream } from './provider.mjs'

const chat = { model: 'main', messages: [{ role: 'user', content: 'Hello' }], reasoning_effort: 'high' }
const responses = { model: 'main', input: 'Hello', reasoning: { effort: 'high' } }
const frame = data => 'data: ' + JSON.stringify(data) + '\r\n\r\n'
const chunk = (delta, finish_reason = null) => frame({ choices: [{ index: 0, delta, finish_reason }] })
const text = chunk({ content: '🍵お茶' })
const end = chunk({}, 'stop') + 'data: [DONE]\n\n'
const reply = { model: 'main', choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }

async function server(t, respond) {
  const upstream = createServer(respond)
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  t.after(() => {
    upstream.close()
    upstream.closeAllConnections()
  })
  return 'http://127.0.0.1:' + upstream.address().port + '/v1'
}

async function gateway(t, respond, env = {}, effort) {
  const base = await server(t, respond)
  const models = [{ id: 'main', efforts: ['high'] }, { id: 'other', efforts: [] }]
  const original = process.env
  let gw
  try {
    process.env = { ...original, GEMINI_WEB_RECORD: '0', GEMINI_WEB_FALLBACK: '0',
      GEMINI_WEB_FALLBACK_API_KEY: '', GEMINI_WEB_IDLE_TIMEOUT_MS: '600000', ...env }
    gw = await openProvider(base, 'primary-key', models, { token: 'client-key', effort })
  } finally {
    process.env = original
  }
  t.after(gw.close)
  const headers = { authorization: 'Bearer ' + gw.token }
  const send = body => fetch(gw.base + ('input' in body ? '/responses' : '/chat/completions'), {
    method: 'POST', headers, body: JSON.stringify(body),
  })
  const metrics = () => fetch(gw.base + '/metrics', { headers }).then(r => r.json())
  return { send, metrics, models }
}

function fallback(base) {
  return { GEMINI_WEB_FALLBACK: '1', GEMINI_WEB_FALLBACK_BASE_URL: base, GEMINI_WEB_FALLBACK_MODEL: 'backup' }
}

const google = thinking_config => ({ extra_body: { google: { thinking_config } } })
const update = effort => ({ type: 'configuration_update', reasoning: { effort } })

test('effective thinking is checked against the catalog and reported metadata for both protocols', async t => {
  const received = []
  let reported = 'high'
  const { send, metrics } = await gateway(t, async (req, res) => {
    received.push(await json(req))
    res.end(JSON.stringify(req.url === '/v1/responses'
      ? { status: 'completed', output: [], reasoning: { effort: reported } }
      : { ...reply, reasoning_effort: reported }))
  })
  const plain = { model: 'main', messages: chat.messages }
  const nested = { ...plain, ...google({ thinking_level: 'high' }) }
  const configured = { model: 'main', input: [update('low'), update('high')] }
  for (const body of [
    { ...plain, reasoning: { effort: 'high' } }, { ...plain, reasoning: 'high' }, nested,
    { ...responses, reasoning: 'high' }, configured,
    { ...responses, reasoning: { summary: 'auto' }, reasoning_effort: 'high' },
  ]) {
    assert.equal((await send(body)).status, 200)
    assert.equal((await metrics()).recent[0].requestedThinking, 'high')
  }
  assert.deepEqual(received.at(-1).reasoning, { summary: 'auto', effort: 'high' })
  reported = 'low'
  for (const body of [nested, configured, { ...plain, reasoning: 'high' }, { ...responses, reasoning: 'high' }]) {
    assert.equal((await send(body)).status, 502)
  }
  const budget = { ...plain, ...google({ thinking_budget: 0 }) }
  assert.equal((await send(budget)).status, 200)
  assert.deepEqual(received.at(-1), budget)
  const row = (await metrics()).recent[0]
  assert.equal(row.requestedThinking, null)
  assert.equal(row.reportedThinking, 'low')
})

test('conflicting effort selectors and numeric overrides fail before either endpoint receives a request', async t => {
  const config = fallback(await server(t, assert.fail))
  const { send, models } = await gateway(t, assert.fail, config)
  const plain = { model: 'main', messages: chat.messages }
  for (const body of [
    { ...plain, reasoning: 'low' }, { ...plain, ...google({ thinking_level: 'low' }) },
    { ...responses, reasoning: 'low' }, { model: 'main', input: [update('low')] },
  ]) assert.equal((await send(body)).status, 400)
  models[0].efforts.push('low')
  for (const body of [
    { ...chat, reasoning: 'low' }, { ...chat, ...google({ thinking_level: 'low' }) },
    { ...chat, ...google({ thinking_budget: 0 }) },
    { ...plain, reasoning: 'high', ...google({ thinking_budget: -1 }) },
    { ...plain, ...google({ thinking_budget: 100, thinking_level: 'high' }) },
    { ...responses, input: [update('low')] },
  ]) assert.equal((await send(body)).status, 400)
  const pinned = await gateway(t, assert.fail, config, 'high')
  pinned.models[0].efforts.push('low')
  for (const body of [
    { ...plain, ...google({ thinking_budget: 0 }) }, { ...plain, ...google({ thinking_level: 'low' }) },
    { ...plain, reasoning: 'low' }, { model: 'main', input: [update('low')] },
  ]) assert.equal((await pinned.send(body)).status, 400)
})

test('a pin replaces the ordinary client default without spreading a string into the Responses object', async t => {
  const received = []
  const { send, metrics } = await gateway(t, async (req, res) => {
    received.push(await json(req))
    res.end(JSON.stringify(req.url === '/v1/responses' ? { status: 'completed', output: [] } : reply))
  }, {}, 'high')
  assert.equal((await send({ ...chat, reasoning_effort: 'low' })).status, 200)
  assert.equal((await send({ ...responses, reasoning: 'low' })).status, 200)
  assert.deepEqual(received, [chat, responses])
  assert.deepEqual((await metrics()).recent.map(row => row.requestedThinking), ['high', 'high'])
})

test('SSE handles split UTF-8, CRLF, final unterminated lines, bounded input and early cancellation', async () => {
  const input = Buffer.from(': private\r\n: ping\r\n' + text + end.trimEnd())
  const data = []
  const finish = await relayStream(Array.from(input, byte => Buffer.of(byte)), chat,
    value => data.push(value), undefined, () => data.push('ping'))
  assert.equal(finish, 'stop')
  assert.deepEqual(data, ['ping', text.slice(5).trim(), chunk({}, 'stop').slice(5).trim(), '[DONE]'])
  assert.equal(await relayStream([text, end], chat, () => {}), 'stop')
  const block = Buffer.alloc(1024 * 1024, 65)
  await assert.rejects(relayStream(Array(33).fill(block), chat, assert.fail), /too large/)
  let closed = false
  const body = new ReadableStream({
    start(controller) { controller.enqueue(Buffer.from(end)) },
    cancel() { closed = true },
  })
  await relayStream(body, chat, () => {})
  assert.ok(closed)
})

test('a blocked HTTP write pauses even the next frame in the same chunk', { timeout: 5000 }, async t => {
  const { send } = await gateway(t, (req, res) => res.end(text + text + end))
  const { promise, resolve } = Promise.withResolvers()
  const write = ServerResponse.prototype.write
  const writes = []
  t.mock.method(ServerResponse.prototype, 'write', function (...args) {
    const result = write.apply(this, args)
    if (this.req.headers.authorization !== 'Bearer client-key') return result
    writes.push(args[0])
    if (writes.length > 1) return result
    resolve(this)
    return false
  })
  const response = send({ ...chat, stream: true })
  const downstream = await promise
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(writes.length, 1)
  downstream.emit('drain')
  assert.equal(await (await response).text(), (text + text + end).replaceAll('\r', ''))
})

test('idle expiry and downstream cancellation close upstream and finalize separate traces', { timeout: 5000 }, async t => {
  const closures = []
  const { send, metrics } = await gateway(t, (req, res) => {
    closures.push(once(res, 'close'))
    if (closures.length === 2) res.write(': ping\n\n')
  }, { GEMINI_WEB_IDLE_TIMEOUT_MS: '250' })
  assert.equal((await send(chat)).status, 504)
  await closures[0]
  const stream = await send({ ...chat, stream: true })
  await stream.body.cancel()
  await closures[1]
  const rows = await metrics()
  assert.equal(rows.active, 0)
  assert.equal(rows.errors, 1)
  assert.equal(rows.cancelled, 1)
  assert.equal(rows.recent[1].reason, 'idle_timeout')
  assert.equal(rows.recent[0].ttftMs, null)
})

test('the breaker isolates models, allows a single probe and recovers after success', { timeout: 5000 }, async t => {
  const { promise, resolve } = Promise.withResolvers()
  let attempts = 0
  const { send } = await gateway(t, async (req, res) => {
    if ((await json(req)).model === 'other') return res.end(JSON.stringify({ ...reply, model: 'other' }))
    if (++attempts <= 3) return res.writeHead(503).end()
    if (attempts === 4) return resolve(res)
    res.end(JSON.stringify(reply))
  })
  for (let i = 0; i < 3; i++) assert.equal((await send(chat)).status, 503)
  const open = await send(chat)
  assert.equal(open.status, 503)
  assert.equal(open.headers.get('retry-after'), '30')
  assert.equal(attempts, 3)
  assert.equal((await send({ model: 'other', messages: chat.messages })).status, 200)
  const now = performance.now.bind(performance)
  t.mock.method(performance, 'now', () => now() + 31000)
  const probing = send(chat)
  const probe = await promise
  assert.equal((await send(chat)).status, 503)
  assert.equal(attempts, 4)
  probe.end(JSON.stringify(reply))
  assert.equal((await probing).status, 200)
  assert.equal((await send(chat)).status, 200)
  assert.equal(attempts, 5)
})

test('fallback is opt-in, keeps credentials separate, and validates the destination model', async t => {
  const seen = []
  const backup = await server(t, async (req, res) => {
    seen.push([req.url, req.headers.authorization, await json(req)])
    res.end(JSON.stringify({ ...reply, model: seen.length === 1 ? 'backup' : 'unexpected' }))
  })
  const unavailable = (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer primary-key')
    res.writeHead(503).end()
  }
  const config = { ...fallback(backup), GEMINI_WEB_FALLBACK_API_KEY: 'dedicated' }
  const disabled = await gateway(t, unavailable, { ...config, GEMINI_WEB_FALLBACK: '0' })
  assert.equal((await disabled.send(chat)).status, 503)
  assert.equal(seen.length, 0)
  const { send, metrics } = await gateway(t, unavailable, config)
  assert.equal((await (await send(chat)).json()).model, 'backup')
  assert.deepEqual(seen, [['/v1/chat/completions', 'Bearer dedicated', { ...chat, model: 'backup' }]])
  const row = (await metrics()).recent[0]
  assert.equal(row.fallback, true)
  assert.equal(row.requestedModel, 'main')
  assert.equal(row.reportedModel, 'backup')
  assert.equal((await send(chat)).status, 502)
  assert.equal(seen.length, 2)
})

test('invalid fallback URLs or credentials fail at startup before any request', async t => {
  for (const [url, key] of [
    ['http://example.invalid/v1', 'dedicated'], ['https://example.invalid/v1', ''],
    ['https://user:pass@example.invalid/v1', 'dedicated'], ['http://localhost/v1?token=x', 'dedicated'],
    ['http://localhost/v1', 'primary-key'], ['http://localhost/v1', 'client-key'],
  ]) {
    await assert.rejects(gateway(t, assert.fail, { ...fallback(url), GEMINI_WEB_FALLBACK_API_KEY: key }), /fallback/i)
  }
})

test('missing Responses history is actionable and stateful requests never switch backends', async t => {
  let calls = 0
  const backup = await server(t, assert.fail)
  const { send } = await gateway(t, (req, res) => {
    if (++calls === 1) return res.writeHead(404).end(JSON.stringify({ error: { code: 'not_found', message: 'private' } }))
    res.writeHead(503).end()
  }, fallback(backup))
  const continuation = { ...responses, previous_response_id: 'private-id' }
  const missing = await send(continuation)
  assert.equal(missing.status, 400)
  const { error } = await missing.json()
  assert.equal(error.code, 'previous_response_not_found')
  assert.equal(error.type, 'invalid_request_error')
  assert.equal(error.param, 'previous_response_id')
  assert.match(error.message, /full conversation history/)
  assert.doesNotMatch(JSON.stringify(error), /private/)
  assert.equal((await send(continuation)).status, 503)
  assert.equal((await send({ ...chat, conversation_id: 'private-id' })).status, 503)
  assert.equal(calls, 3)
})

test('semantic errors, mismatched metadata and timeouts after text or pending tools never fall back', { timeout: 5000 }, async t => {
  const backup = await server(t, assert.fail)
  const scripts = [
    res => res.writeHead(429).end(),
    res => res.writeHead(503).end(JSON.stringify({ error: { code: 'invalid_request' } })),
    res => res.writeHead(503).end('{"error":{"message":"private","code":"invalid_request",' + 'x'.repeat(65536)),
    res => res.end(JSON.stringify({ ...reply, reasoning: { effort: 'low' } })),
    res => res.end(frame({ type: 'response.completed', response: { status: 'completed', output: [], reasoning_effort: 'low' } })),
    res => res.write(text),
    res => res.write(chunk({ tool_calls: [{ index: 0, id: 'one', type: 'function', function: { name: 'read', arguments: '{}' } }] })),
  ]
  const { send } = await gateway(t, (req, res) => scripts.shift()(res), {
    ...fallback(backup), GEMINI_WEB_IDLE_TIMEOUT_MS: '250',
  })
  for (const status of [429, 503, 503, 502]) assert.equal((await send(chat)).status, status)
  assert.equal((await send({ ...responses, stream: true })).status, 502)
  const partial = await (await send({ ...chat, stream: true })).text()
  assert.match(partial, /お茶.*timed out/s)
  assert.doesNotMatch(partial, /DONE/)
  assert.equal((await send({ ...chat, stream: true })).status, 504)
  assert.equal(scripts.length, 0)
})

test('a pre-header timeout can switch a fresh Responses stream to a keyless local model', { timeout: 5000 }, async t => {
  const backup = await server(t, async (req, res) => {
    assert.equal(req.url, '/v1/responses')
    assert.equal(req.headers.authorization, undefined)
    assert.deepEqual(await json(req), { ...responses, stream: true, model: 'backup' })
    res.end(frame({ type: 'response.completed', response: { model: 'backup', status: 'completed', output: [] } }))
  })
  const { send, metrics } = await gateway(t, () => {}, { ...fallback(backup), GEMINI_WEB_IDLE_TIMEOUT_MS: '250' })
  const response = await send({ ...responses, stream: true })
  assert.match(await response.text(), /event: response.completed\ndata: .*"model":"backup"/)
  const { recent } = await metrics()
  assert.equal(recent[0].fallback, true)
  assert.equal(recent[0].status, 'success')
  assert.equal(recent[0].ttftMs, null)
})

test('both protocols withhold schema-invalid tool calls until final validation', async t => {
  const spec = { name: 'read', parameters: { type: 'object', required: ['path'] } }
  const command = { name: 'read', arguments: '{}' }
  const item = { type: 'function_call', id: 'fc', namespace: 'files', call_id: 'call', ...command }
  const { send } = await gateway(t, (req, res) => {
    if (req.url === '/v1/responses') return res.end(frame({
      type: 'response.completed', response: { status: 'completed', output: [item] },
    }))
    res.end(chunk({ tool_calls: [{ index: 0, id: 'call', type: 'function', function: command }] }, 'tool_calls') +
      'data: [DONE]\n\n')
  })
  for (const request of [
    { ...chat, tools: [{ type: 'function', function: spec }] },
    { ...responses, tools: [{ type: 'namespace', name: 'files', tools: [{ type: 'function', ...spec }] }] },
  ]) {
    const rejected = await send({ ...request, stream: true })
    assert.equal(rejected.status, 502)
    assert.doesNotMatch(await rejected.text(), /"read"|arguments|\[DONE\]/)
    spec.parameters.required = []
    const accepted = await send({ ...request, stream: true })
    assert.equal(accepted.status, 200)
    assert.match(await accepted.text(), /"name":"read"/)
    spec.parameters.required = ['path']
  }
})

test('a partial batch flushes before another read and before a later error, without releasing tools', { timeout: 5000 }, async t => {
  let upstream
  const { send } = await gateway(t, (req, res) => {
    upstream = res
    res.write(text + chunk({ content: 'second' }))
  })
  const response = await send({ ...chat, stream: true })
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let output = ''
  while (!output.includes('second')) {
    const { value, done } = await reader.read()
    assert.equal(done, false)
    output += value
  }
  upstream.end(chunk({ content: 'third' }) + chunk({ tool_calls: [
    { index: 0, id: 'one', type: 'function', function: { name: 'read', arguments: '{}' } },
  ] }) + frame({ error: { code: 'context_length_exceeded', message: 'private' } }))
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    output += value
  }
  assert.match(output, /お茶.*second.*third.*context_length_exceeded/s)
  assert.doesNotMatch(output, /tool_calls|private|\[DONE\]/)
})

test('HTTP error bodies and headers cannot supply metrics metadata', async t => {
  const { send, metrics } = await gateway(t, (req, res) => {
    res.writeHead(400, { 'X-Provider-Model': 'private-header' }).end(JSON.stringify({
      message: { model: 'private-body', reasoning_effort: 'low', usage: { input_tokens: 12345 } },
      error: { code: 'invalid_request' },
    }))
  })
  assert.equal((await send(chat)).status, 400)
  const { recent } = await metrics()
  assert.equal(recent[0].reportedModel, null)
  assert.equal(recent[0].providerModel, null)
  assert.equal(recent[0].reportedThinking, null)
  assert.equal(recent[0].inputTokens, null)
})

const task = { model: 'gemini-helium-task', messages: chat.messages, stream: true,
  tools: [{ type: 'function', function: { name: 'read' } }] }

test('Task stops prolonged pre-answer reasoning without leaking the completion or retrying it', async t => {
  const thoughts = chunk({ reasoning_content: 'prep' }) + chunk({ reasoning: 'are\r\n\nrun\nverify' })
  let attempts = 0
  const { send, models, metrics } = await gateway(t, (req, res) => {
    attempts++
    res.end(chunk({ role: 'assistant', content: '' }) + thoughts + chunk({ content: 'committed' }) + end)
  }, { GEMINI_WEB_TASK_MAX_THOUGHT_STEPS: '2' })
  models.push({ id: task.model, efforts: [] })
  const body = await (await send(task)).text()
  assert.doesNotMatch(body, /committed|\[DONE\]|verify/)
  const { error } = JSON.parse(body.trim().split('data: ').at(-1))
  assert.equal(error.code, 'thinking_runaway')
  assert.equal(error.retryable, true)
  assert.equal(error.thoughtSteps, 3)
  assert.equal(error.thoughtChars, 'prepare\r\n\nrun\nverify'.length)
  assert.ok(error.elapsedMs >= 0)
  assert.equal(attempts, 1)
  assert.equal((await metrics()).recent[0].reason, 'thinking_runaway')
  for (const change of [{ model: 'main' }, { tools: [] }, { tool_choice: 'none' }]) {
    assert.match(await (await send({ ...task, ...change })).text(), /\[DONE\]/)
  }
})

test('Task thought timer survives keepalives and stops on actual output', { timeout: 5000 }, async t => {
  let answer = false
  const { send, models } = await gateway(t, (req, res) => {
    res.write(chunk({ reasoning_content: 'plan' }) + (answer ? text : ''))
    const ping = setInterval(() => res.write(': ping\n\n'), 15)
    const finish = setTimeout(() => res.end(end), 300)
    res.on('close', () => { clearInterval(ping); clearTimeout(finish) })
  }, { GEMINI_WEB_TASK_MAX_THOUGHT_MS: '100' })
  models.push({ id: task.model, efforts: [] })
  assert.match(await (await send(task)).text(), /thinking_runaway/)
  answer = true
  assert.match(await (await send(task)).text(), /\[DONE\]/)
})

test('Task checks buffered answers and Responses summaries, and sends bounded output limits upstream', async t => {
  const requests = []
  const thought = 'x'.repeat(2401)
  const snapshot = { status: 'completed', output: [
    { type: 'reasoning', summary: [{ text: thought }] }, { type: 'message', content: [{ text: 'committed' }] },
  ] }
  const { send, models } = await gateway(t, async (req, res) => {
    const body = await json(req)
    requests.push(body)
    if (body.stream) return res.end(frame({ type: 'response.created' }) +
      frame({ type: 'response.reasoning_summary_text.delta', delta: thought }) +
      frame({ type: 'response.completed', response: snapshot }))
    res.end(JSON.stringify(body.input ? snapshot : {
      choices: [{ message: { reasoning_content: thought, content: 'committed' }, finish_reason: 'stop' }],
    }))
  })
  models.push({ id: task.model, contextWindow: 1048576, efforts: [] })
  const input = { model: task.model, tools: [{ type: 'function', name: 'read' }], input: 'fix' }
  for (const body of [{ ...task, stream: false }, { ...task, stream: false, max_completion_tokens: 123 },
    { ...input, max_output_tokens: 1048576 }]) {
    const response = await send(body)
    assert.equal(response.status, 502)
    assert.equal((await response.json()).error.code, 'thinking_runaway')
  }
  const body = await (await send({ ...input, stream: true })).text()
  assert.match(body, /response.failed.*thinking_runaway/)
  assert.doesNotMatch(body, /committed|response.completed/)
  assert.equal(requests[0].max_tokens, 65536)
  assert.equal(requests[1].max_completion_tokens, 123)
  assert.equal(requests[1].max_tokens, undefined)
  assert.equal(requests[2].max_output_tokens, 65536)
  assert.equal(requests[3].max_output_tokens, 65536)
})

test('Task accepts reasoning at the exact limit and never counts a repeated Responses snapshot twice', async t => {
  const item = { type: 'reasoning', summary: [{ text: '考🪴' }] }
  const output = [item, { type: 'message', content: [{ text: 'ready' }] }]
  const response = { status: 'completed', output }
  const { send, models } = await gateway(t, async (req, res) => {
    const body = await json(req)
    if (!body.stream) return res.end(JSON.stringify(response))
    res.end(frame({ type: 'response.reasoning_summary_text.delta', delta: '考🪴' }) +
      frame({ type: 'response.output_item.done', item }) + frame({ type: 'response.completed', response }))
  }, { GEMINI_WEB_TASK_MAX_THOUGHT_CHARS: '2' })
  models.push({ id: task.model, efforts: [] })
  const input = { model: task.model, tools: [{ type: 'function', name: 'read' }], input: 'check' }
  assert.deepEqual(await (await send(input)).json(), response)
  assert.match(await (await send({ ...input, stream: true })).text(), /response.completed/)
})

test('the agent returns a Task guard failure once, without executing or replaying it', async t => {
  let requests = 0
  const url = await server(t, (req, res) => {
    requests++
    res.end(chunk({ role: 'assistant' }) + chunk({ reasoning_content: 'x'.repeat(2401) }) + end)
  })
  const registry = { definitions: () => task.tools, execute: assert.fail }
  const gw = await openProvider(url, 'primary-key', [{ id: task.model, efforts: [] }],
    { agent: { token: 'agent-token', registry } })
  t.after(gw.close)
  const reply = await fetch(gw.base + '/agent/completions', {
    method: 'POST', headers: { authorization: 'Bearer agent-token' },
    body: JSON.stringify({ model: task.model, messages: task.messages }),
  })
  assert.equal(reply.status, 502)
  const { error } = await reply.json()
  assert.equal(error.code, 'thinking_runaway')
  assert.equal(error.retryable, true)
  assert.equal(error.thoughtChars, 2401)
  assert.equal(requests, 1)
})
