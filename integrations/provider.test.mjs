import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, ServerResponse } from 'node:http'
import test from 'node:test'
import { openProvider, relayStream } from './provider.mjs'

// Scripted failures must never use the developer's backup endpoint or recording directory.
delete process.env.GEMINI_WEB_FALLBACK
delete process.env.GEMINI_WEB_RECORD
delete process.env.GEMINI_WEB_IDLE_TIMEOUT_MS

const request = {
  model: 'fixture', reasoning_effort: 'high', messages: [{ role: 'user', content: 'Read' }],
  tools: [{ type: 'function', function: { name: 'read' } }],
}
const call = { index: 0, id: 'one', type: 'function', function: { name: 'read', arguments: '{"path":"a"}' } }
const event = (delta, finish_reason = null) => 'data: ' +
  JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] }) + '\r\n\r\n'
const done = 'data: [DONE]\n\n'
const tool = (...calls) => event({ tool_calls: calls })
const end = event({}, 'tool_calls')

test('invalid or incomplete streams never release tool instructions', async () => {
  for (const [data, reason] of [
    [tool(call) + end, /Missing stream terminator/],
    [tool(call) + done, /Incomplete response/],
    [tool(call) + event({}, 'length') + done, /Incomplete response/],
    [tool({ ...call, function: { name: 'write', arguments: '{}' } }) + end + done, /Invalid tool call/],
    [tool({ ...call, function: { name: 'read', arguments: '{"path":' } }) + end + done, SyntaxError],
    [tool(call, { ...call, index: 1 }) + end + done, /Invalid tool call/],
    [tool({ ...call, index: 1 }) + end + done, /Invalid index/],
    [tool(call) + tool({ index: 0, id: 'other' }) + end + done, /Inconsistent tool call/],
    [tool(call) + 'data: {"model":"other","choices":[]}\n\n' + end + done, /mismatched model/],
  ]) {
    const seen = []
    await assert.rejects(relayStream(new Response(data).body, request, d => seen.push(d)), reason)
    assert.deepEqual(seen, [])
  }
})

test('multiple tool IDs and fragmented JSON survive the stream', async () => {
  const first = tool({ ...call, function: { name: 'read', arguments: '{"path":' } })
  const second = tool({ index: 0, function: { arguments: '"file"}' } }, { ...call, id: 'two', index: 1 })
  const seen = []
  await relayStream(new Response(first + second + end + done).body, request, d => seen.push(d))
  assert.deepEqual(seen, [first, second, end, done].map(frame => frame.replace(/^data: /, '').trimEnd()))
})

test('stream activity including keepalives refreshes the idle timeout', async () => {
  const chunks = [': keepalive\n\n', event({ content: 'ok' }, 'stop'), done]
  let refreshes = 0
  const seen = []
  await relayStream(chunks.map(chunk => Buffer.from(chunk)), request, data => seen.push(data), {
    refresh() { refreshes++ },
  })
  assert.equal(refreshes, chunks.length)
  assert.equal(seen.length, 2)
})

async function localGateway(t, respond) {
  const upstream = createServer(respond)
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  t.after(() => upstream.close())
  const gateway = await openProvider('http://127.0.0.1:' + upstream.address().port, 'test-key',
    [{ id: 'fixture', efforts: ['high'] }])
  t.after(gateway.close)
  const headers = { authorization: 'Bearer ' + gateway.token }
  const send = body => fetch(gateway.base + '/chat/completions', { method: 'POST', headers, body: JSON.stringify(body) })
  return { gateway, headers, send }
}

test('an unfinished response stays active after the upstream reply is complete', { timeout: 5000 }, async t => {
  const reply = { choices: [{ message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }] }
  const { gateway, headers, send } = await localGateway(t, (req, res) => res.end(JSON.stringify(reply)))
  const status = () => fetch(gateway.base + '/diagnostics', { headers }).then(r => r.json())

  // Delay only the downstream finish. OS socket buffers can absorb even multi-megabyte replies.
  const end = ServerResponse.prototype.end
  let finish
  t.mock.method(ServerResponse.prototype, 'end', function (...args) {
    if (this.req.headers.authorization !== headers.authorization || this.req.method !== 'POST') {
      return end.apply(this, args)
    }
    finish = () => end.apply(this, args)
    this.flushHeaders()
    return this
  })

  const response = await send(request)
  assert.equal(response.status, 200)
  assert.equal((await status()).active, 1)
  finish()
  assert.deepEqual(await response.json(), reply)
  assert.equal((await status()).active, 0)
})

test('local gateway enforces its catalog, per-run authorization and reply metadata', async t => {
  let count = 0
  const { gateway, headers, send } = await localGateway(t, (req, res) => {
    count++
    assert.equal(req.headers.authorization, 'Bearer test-key')
    res.end(JSON.stringify({ model: 'fixture', reasoning_effort: count === 1 ? 'high' : 'low',
      choices: [{ message: { role: 'assistant', tool_calls: [call] }, finish_reason: 'tool_calls' }] }))
  })
  assert.equal((await fetch(gateway.base + '/models')).status, 401)
  const catalog = await (await fetch(gateway.base + '/models', { headers })).json()
  assert.deepEqual(catalog.data[0].thinking_levels, ['high'])
  assert.equal((await send({ ...request, reasoning_effort: 'low' })).status, 400)
  assert.equal(count, 0)
  const reply = await (await send(request)).json()
  assert.deepEqual(reply.choices[0].message.tool_calls, [call])
  assert.equal((await send(request)).status, 502)
})

const overflow = { error: { type: 'invalid_request_error', code: 'context_length_exceeded',
  message: 'Your input exceeds the context window of this model.' } }

test('a ping reaches the client before a pending tool finishes', { timeout: 5000 }, async t => {
  let upstream
  const { send } = await localGateway(t, (req, res) => {
    upstream = res
    res.write(tool(call) + ': private detail\n\n: ping\n\n')
  })
  const response = await send({ ...request, stream: true })
  upstream.end(end + done)
  assert.equal(await response.text(), ': ping\n\n' + (tool(call) + end + done).replaceAll('\r', ''))
})

test('only explicit context errors trigger compaction, without echoing upstream details', async t => {
  const cases = [
    [400, 'context_length_exceeded', overflow],
    [413, 'context_window_exceeded', overflow],
    [422, 'context_length_exceeded', overflow],
    [400, 'invalid_request', { error: { message: 'Model endpoint returned HTTP 400' } }],
    [429, 'context_length_exceeded', { error: { message: 'Model endpoint returned HTTP 429' } }],
  ]
  let index = 0
  const { send } = await localGateway(t, (req, res) => {
    const [status, code] = cases[index++]
    res.writeHead(status).end(JSON.stringify({ error: { code, message: 'context_length_exceeded: private input' } }))
  })
  for (const [status, , expected] of cases) {
    const response = await send(request)
    assert.equal(response.status, status)
    assert.deepEqual(await response.json(), expected)
  }
})

test('unverified deliveries fail without exposing upstream text or retrying the task', async t => {
  const error = { code: 'unverified_delivery', message: 'private filename' }
  let attempts = 0
  const { send, gateway, headers } = await localGateway(t, (req, res) => {
    attempts++
    if (req.url === '/responses') {
      const failure = { type: 'response.failed', response: { status: 'failed', error } }
      return res.end('data: {"type":"response.created"}\n\ndata: ' + JSON.stringify(failure) + '\n\n')
    }
    res.writeHead(422).end(JSON.stringify({ error }))
  })
  const response = await send(request)
  assert.equal(response.status, 422)
  const detail = (await response.json()).error
  assert.equal(detail.code, 'unverified_delivery')
  assert.doesNotMatch(detail.message, /private/)
  const stream = await fetch(gateway.base + '/responses', { method: 'POST', headers,
    body: JSON.stringify({ model: 'fixture', input: 'Save the file', stream: true }) })
  const body = await stream.text()
  assert.match(body, /response.failed.*unverified_delivery/)
  assert.doesNotMatch(body, /private|response.completed/)
  assert.equal(attempts, 2)
})

test('context errors discard pending tools before and after the first streamed event', async t => {
  const error = JSON.stringify({ error: { code: 'context_window_exceeded', message: 'private input' } })
  let body = error
  const { send } = await localGateway(t, (req, res) => res.end(body))
  assert.deepEqual(await (await send(request)).json(), overflow)
  const stream = { ...request, stream: true }
  body = tool(call) + 'data: ' + error + '\n\n' + done
  const early = await send(stream)
  assert.equal(early.status, 400)
  assert.deepEqual(await early.json(), overflow)
  const role = event({ role: 'assistant' })
  body = role + body
  const late = await send(stream)
  assert.equal(late.status, 200)
  assert.equal(await late.text(), role.replaceAll('\r', '') + 'data: ' + JSON.stringify(overflow) + '\n\n')
})

test('history, tool IDs and usage survive a round trip without rewriting', { timeout: 5000 }, async t => {
  const usage = 'data: {"choices":[],"usage":{"prompt_tokens":42000,"completion_tokens":25,"total_tokens":42025}}\n\n'
  const reply = event({ content: 'ok' }, 'stop').replaceAll('\r', '') + usage + done
  let received = ''
  const { send } = await localGateway(t, async (req, res) => {
    req.setEncoding('utf8')
    for await (const chunk of req) received += chunk
    res.write(reply) // The gateway should finish at [DONE] even if the connection stays open.
  })
  const body = { ...request, stream: true, stream_options: { include_usage: true }, messages: [
    ...request.messages, { role: 'assistant', tool_calls: [call] },
    { role: 'tool', tool_call_id: call.id, content: '結果'.repeat(50000) },
  ] }
  assert.equal(await (await send(body)).text(), reply)
  assert.equal(received, JSON.stringify(body))
})

test('rate limits preserve the cooldown without leaking upstream details or pending calls', async t => {
  let streaming = false
  const { send } = await localGateway(t, (req, res) => {
    if (!streaming) return res.writeHead(429, { 'Retry-After': '6050' }).end('private')
    res.end(': ping\n\n' + tool(call) + 'data: {"error":{"code":"rate_limit_exceeded","message":"private. Please try again in 6050s."}}\n\n')
  })
  const response = await send(request)
  assert.equal(response.status, 429)
  assert.equal(response.headers.get('retry-after'), '6050')
  const expected = { error: { code: 'rate_limit_exceeded', message: 'Model endpoint returned HTTP 429. Please try again in 6050s.' } }
  assert.deepEqual(await response.json(), expected)
  streaming = true
  assert.equal(await (await send({ ...request, stream: true })).text(), ': ping\n\ndata: ' + JSON.stringify(expected) + '\n\n')
})

test('Responses only releases validated final calls and rejects truncated streams', async t => {
  const item = { type: 'function_call', id: 'fc_1', call_id: 'c1', name: 'read', arguments: '{}' }
  const reply = { model: 'fixture', status: 'completed', output: [item] }
  const frame = event => 'data: ' + JSON.stringify(event) + '\n\n'
  let body = frame({ type: 'response.output_item.done', item: { ...item, name: 'write' } })
  const { gateway, headers } = await localGateway(t, (req, res) => {
    assert.equal(req.url, '/responses')
    res.end(body)
  })
  const send = (stream = true) => fetch(gateway.base + '/responses', { method: 'POST', headers,
    body: JSON.stringify({ model: 'fixture', input: 'Read', stream, tools: [{ type: 'function', name: 'read' }] }) })
  assert.equal((await send()).status, 502)
  body += frame({ type: 'response.completed', response: reply })
  const events = (await (await send()).text()).split('\n').filter(l => l.startsWith('data:')).map(l => JSON.parse(l.slice(5)))
  assert.deepEqual(events.filter(e => e.type === 'response.output_item.done').map(e => e.item), [item])
  assert.deepEqual(events.at(-1).response, reply)
  body = JSON.stringify(reply)
  assert.deepEqual(await (await send(false)).json(), reply)
  for (const invalid of [{ status: 'incomplete' }, { name: 'write' }, { arguments: '[]' }, { call_id: '' }]) {
    body = frame({ type: 'response.completed', response: { ...reply, output: [{ ...item, ...invalid }] } })
    assert.equal((await send()).status, 502)
  }
})

test('DSH waits once before replaying the same request, never after output', { timeout: 6000 }, async t => {
  const attempts = []
  const limited = 'data: {"error":{"code":"rate_limit_exceeded","message":"private. Please try again in 1s."}}\n\n'
  const { gateway, headers, send } = await localGateway(t, async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    attempts.push(body)
    if (attempts.length === 1) return res.end(event({ role: 'assistant', content: '' }) + limited)
    if (attempts.length === 2) return res.end(event({ content: 'resumed' }, 'stop') + done)
    res.end(event({ content: 'partial' }) + limited)
  })
  headers['X-GWB-Wait'] = '7200'
  const status = () => fetch(gateway.base + '/diagnostics', { headers }).then(r => r.json())
  assert.equal((await fetch(gateway.base + '/diagnostics')).status, 401)
  const start = Date.now()
  const response = await send({ ...request, stream: true })
  const info = await status()
  assert.equal(info.active, 1)
  assert.equal(info.waiting, 1)
  assert.equal(info.lastIssue.reason, 'cooldown')
  assert.doesNotMatch(JSON.stringify(info), /private|Read|test-key/)
  assert.equal(await response.text(), ': ping\n\n' + event({ content: 'resumed' }, 'stop').replaceAll('\r', '') + done)
  assert.ok(Date.now() - start >= 990)
  assert.equal((await status()).active, 0)
  assert.equal((await status()).waiting, 0)
  assert.equal(attempts[0], attempts[1])
  const partial = await (await send({ ...request, stream: true })).text()
  assert.match(partial, /partial.*rate_limit_exceeded/s)
  assert.equal(attempts.length, 3)
})

test('cooldown respects the wait budget and cancels on disconnect', { timeout: 5000 }, async t => {
  const { gateway, headers, send } = await localGateway(t, (req, res) => {
    res.writeHead(429, { 'Retry-After': '6050' }).end()
  })
  headers['X-GWB-Wait'] = '60'
  assert.equal((await send({ ...request, stream: true })).status, 429)
  headers['X-GWB-Wait'] = '7200'
  const response = await send({ ...request, stream: true })
  assert.equal(response.status, 200)
  await response.body.cancel()
  for (let i = 0; i < 20; i++) {
    const status = await fetch(gateway.base + '/diagnostics', { headers })
    if ((await status.json()).waiting === 0) return
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.fail('disconnected request is still waiting')
})

test('Responses honors required and forbidden web searches', async t => {
  const { gateway, headers } = await localGateway(t, (req, res) => {
    res.end(JSON.stringify({ status: 'completed', output: [{ type: 'web_search_call', status: 'completed' }] }))
  })
  const send = tool_choice => fetch(gateway.base + '/responses', { method: 'POST', headers,
    body: JSON.stringify({ model: 'fixture', input: 'Query', tools: [{ type: 'web_search' }], tool_choice }) })
  assert.equal((await send('none')).status, 502)
  assert.equal((await send('required')).status, 200)
})

test('a failed cooldown retry ends with a sanitized SSE error', { timeout: 5000 }, async t => {
  let count = 0
  const { headers, send } = await localGateway(t, (req, res) => {
    if (++count === 1) return res.writeHead(429, { 'Retry-After': '1' }).end()
    res.writeHead(503, { 'Retry-After': '5' }).end('private')
  })
  headers['X-GWB-Wait'] = '10'
  const text = await (await send({ ...request, stream: true })).text()
  assert.equal(count, 2)
  assert.match(text, /503.*Retry after 5 seconds/)
  assert.doesNotMatch(text, /private|\[DONE\]/)
})
