import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { PassThrough, Readable } from 'node:stream'
import { text } from 'node:stream/consumers'
import test from 'node:test'

import { connectMcp, createMcpToolset } from './mcp-client.mjs'
import { serveMcp } from './mcp-server.mjs'

const serverModule = new URL('./mcp-server.mjs', import.meta.url).href
const child = {
  name: 'Local server', command: process.execPath,
  args: ['--input-type=module', '-e', `
    import { serveMcp } from '${serverModule}'
    const parameters = { type: 'object', required: ['op'], properties: { op: { type: 'string' } } }
    let cancelled = 0
    let running = false
    await serveMcp({
      tools: [{ name: 'fixture', description: 'Test', parameters, readOnly: true }],
      async executeTool({ name, args }, { signal }) {
        const result = text => ({ isError: false, content: [{ type: 'text', text }] })
        switch (args.op) {
          case 'error': return { ...result('failed'), isError: true }
          case 'crash': throw new Error('private details')
          case 'env': return result(JSON.stringify([process.env.GEMINI_WEB_API_KEY, process.env.GWB_KEY,
            process.env.OPENAI_API_KEY, process.env.FIXTURE_VAR, process.env.NODE_OPTIONS]))
          case 'status': return result(JSON.stringify({ running, cancelled }))
          case 'wait':
            running = true
            await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
            cancelled++
            running = false
            signal.throwIfAborted()
          case 'exit': process.stderr.write('fixture stopped', () => process.exit(3)); await new Promise(() => {})
          default: return { isError: false, content: [
            { type: 'text', text: name + ': ' + args.op },
            { type: 'json', value: { ok: true } },
            { type: 'image', mimeType: 'image/png', data: Buffer.from('89504e470d0a1a0a', 'hex') },
            { type: 'file', mimeType: 'application/octet-stream', filename: 'a #1.bin', data: Buffer.from([0, 255]) },
          ] }
        }
      },
    })
  `],
}

test('stdio negotiates, calls tools, validates schemas and preserves binary blocks', async t => {
  const client = await connectMcp(child)
  t.after(() => client.close())
  assert.deepEqual(client.serverInfo, { name: 'gemini-web-bridge', version: '0.2.0' })
  assert.deepEqual(client.capabilities, { tools: { listChanged: false } })
  assert.deepEqual(await client.ping(), {})
  assert.deepEqual(await client.listTools(), [{
    name: 'fixture', description: 'Test',
    inputSchema: { type: 'object', required: ['op'], properties: { op: { type: 'string' } } },
    annotations: { readOnlyHint: true, destructiveHint: false },
  }])
  assert.deepEqual(await client.callTool('fixture', { op: '日本語\nline' }), {
    isError: false, content: [
      { type: 'text', text: 'fixture: 日本語\nline' }, { type: 'text', text: '{"ok":true}' },
      { type: 'image', mimeType: 'image/png', data: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]) },
      { type: 'file', mimeType: 'application/octet-stream', filename: 'a #1.bin', data: Buffer.from([0, 255]) },
    ],
  })
  assert.deepEqual(await client.callTool('fixture', { op: 'error' }), {
    isError: true, content: [{ type: 'text', text: 'failed' }],
  })
  await assert.rejects(client.callTool('fixture', { op: 1 }), { code: -32602, message: /\/op must be string/ })
  await assert.rejects(client.callTool('missing', {}), { code: -32602 })
  await assert.rejects(client.callTool('fixture', { op: 'crash' }), { code: -32603, message: 'Internal error' })
  await assert.rejects(client.listPrompts(), { code: -32601 })
})

test('stdio cancels a running tool by id and remains usable after cancellation and timeout', async t => {
  const client = await connectMcp(child)
  t.after(() => client.close())
  const controller = new AbortController()
  const status = async () => JSON.parse((await client.callTool('fixture', { op: 'status' })).content[0].text)
  const waiting = client.callTool('fixture', { op: 'wait' }, { signal: controller.signal })
  assert.deepEqual(await status(), { running: true, cancelled: 0 })
  controller.abort()
  await assert.rejects(waiting, { name: 'AbortError' })
  assert.deepEqual(await status(), { running: false, cancelled: 1 })
  await assert.rejects(client.callTool('fixture', { op: 'wait' }, { timeoutMs: 50 }), { name: 'TimeoutError' })
  assert.deepEqual(await status(), { running: false, cancelled: 2 })
})

test('stdio sanitizes child environment and always rejects loader overrides', async t => {
  const original = process.env.GEMINI_WEB_API_KEY
  process.env.GEMINI_WEB_API_KEY = 'fixture-secret'
  t.after(() => {
    if (original === undefined) delete process.env.GEMINI_WEB_API_KEY
    else process.env.GEMINI_WEB_API_KEY = original
  })
  const client = await connectMcp({ ...child, env: { GWB_KEY: 'private', OPENAI_API_KEY: 'private', FIXTURE_VAR: 'ok' } })
  t.after(() => client.close())
  assert.deepEqual(JSON.parse((await client.callTool('fixture', { op: 'env' })).content[0].text),
    [null, null, null, 'ok', null])
  for (const key of ['DYLD_INSERT_LIBRARIES', 'LD_PRELOAD', 'NODE_OPTIONS', 'PYTHONPATH', 'BASH_ENV', 'ENV']) {
    await assert.rejects(connectMcp({ ...child, env: { [key]: 'invalid' } }, {
      policy: { childEnv: env => env },
    }), /Unsafe MCP environment/)
  }
})

test('stdio rejects all pending requests with stderr on premature exit', async t => {
  const client = await connectMcp(child)
  t.after(() => client.close())
  await Promise.all(['wait', 'exit'].map(op => assert.rejects(client.callTool('fixture', { op }), /fixture stopped/)))
  await assert.rejects(client.ping(), /fixture stopped/)
})

test('server preserves framing after invalid requests and negotiates an older client version', async () => {
  const output = new PassThrough()
  const input = Readable.from([
    '{\nnull\n{"jsonrpc":"2.0","id":4,"method":"initialize","params":{"protocolVersion":"2024-11-05"}}\n',
    '{"jsonrpc":"2.0","method":"notifications/initialized"}\n{"jsonrpc":"2.0","id":"x","method":"tools/list"}\n',
  ])
  await serveMcp({ input, output, tools: { definitions: () => [] } })
  output.end()
  const replies = (await text(output)).trim().split('\n').map(line => JSON.parse(line))
  assert.equal(replies.length, 4)
  assert.deepEqual(replies.slice(0, 2).map(reply => [reply.id, reply.error.code]), [[null, -32700], [null, -32600]])
  assert.equal(replies[2].result.protocolVersion, '2024-11-05')
  assert.deepEqual(replies[3], { jsonrpc: '2.0', id: 'x', result: { tools: [] } })
})

async function loopback(t, handler) {
  const requests = []
  const server = createServer(async (req, res) => {
    const data = await text(req)
    const message = data ? JSON.parse(data) : undefined
    requests.push({ method: req.method, path: req.url, headers: req.headers, message })
    handler(req, res, message)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    return new Promise(resolve => server.close(resolve))
  })
  return { url: 'http://127.0.0.1:' + server.address().port + '/mcp', requests }
}

const init = {
  protocolVersion: '2025-06-18', serverInfo: { name: 'remote', version: '1' },
  capabilities: { tools: {}, resources: {}, prompts: {} },
}
const reply = (id, result) => JSON.stringify({ jsonrpc: '2.0', id, result })
function json(res, id, result) {
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(reply(id, result))
}

test('streamable HTTP propagates negotiation, correlates multiline SSE, paginates and deletes session', async t => {
  const { url, requests } = await loopback(t, (req, res, message) => {
    if (req.method === 'DELETE' || !message?.id) return res.writeHead(202).end()
    const { id, method, params } = message
    if (method === 'initialize') {
      res.setHeader('mCp-SeSSion-ID', 'session-1')
      return json(res, id, init)
    }
    if (method === 'tools/list') {
      if (!params.cursor) return json(res, id, { tools: [{ name: 'first' }], nextCursor: 'next' })
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(': keepalive\r\n\r\nevent: message\r\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\r\n\r\n')
      res.write('event: message\r\ndata: {"jsonrpc":"2.0",\r\ndata: "id":' + id + ',"result":{"tools":[{"name":"second"}]}}\r\n\r\n')
      return // A completed request must not wait for the SSE connection to close.
    }
    if (method === 'prompts/list') return json(res, id, { prompts: [{ name: 'hello' }] })
    if (method === 'prompts/get') return json(res, id, { messages: [params] })
    json(res, id, { content: [
      { type: 'audio', mimeType: 'audio/wav', data: 'AP8=' },
      { type: 'resource', resource: { uri: 'custom:thing', text: 'note' } },
    ], structuredContent: { total: 2 } })
  })
  const client = await connectMcp({ name: 'web', url, headers: { Authorization: 'Bearer test' } })
  t.after(() => client.close())
  assert.deepEqual(await client.listTools(), [{ name: 'first' }, { name: 'second' }])
  assert.deepEqual(await client.listPrompts(), [{ name: 'hello' }])
  assert.deepEqual(await client.getPrompt('hello', { who: 'world' }), {
    messages: [{ name: 'hello', arguments: { who: 'world' } }],
  })
  assert.deepEqual(await client.callTool('first', {}), { isError: false, content: [
    { type: 'file', mimeType: 'audio/wav', filename: 'audio.wav', data: Buffer.from([0, 255]) },
    { type: 'text', text: 'note' }, { type: 'json', value: { total: 2 } },
  ] })
  await client.close()
  assert.equal(requests[0].message.params.protocolVersion, '2025-11-25')
  assert.equal(requests[0].headers.accept, 'application/json, text/event-stream')
  assert.equal(requests[1].message.method, 'notifications/initialized')
  assert.equal(requests[3].message.params.cursor, 'next')
  for (const { headers } of requests.slice(1)) {
    assert.equal(headers['mcp-session-id'], 'session-1')
    assert.equal(headers['mcp-protocol-version'], '2025-06-18')
    assert.equal(headers.authorization, 'Bearer test')
  }
  assert.equal(requests.at(-1).method, 'DELETE')
})

for (const status of [400, 404, 405, 'explicit']) {
  test('legacy SSE correlates messages after ' + status + ' selection', async t => {
    let stream
    const ids = new Map()
    const { url, requests } = await loopback(t, (req, res, message) => {
      if (req.method === 'GET') {
        stream = res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        return stream.write('event: endpoint\ndata: /messages?sid=abc\n\n')
      }
      if (req.url === '/mcp') return res.writeHead(status).end()
      res.writeHead(202).end()
      if (!message.id) return
      const emit = (id, result) => stream.write('event: message\ndata: ' + reply(id, result) + '\n\n')
      if (message.method === 'initialize') return emit(message.id, init)
      ids.set(message.method, message.id)
      if (ids.size === 2) {
        emit(ids.get('prompts/list'), { prompts: [{ name: 'prompt' }] })
        emit(ids.get('tools/list'), { tools: [{ name: 'tool' }] })
      }
    })
    const client = await connectMcp({ name: 'old', url, transport: status === 'explicit' ? 'sse' : 'http' })
    t.after(() => client.close())
    assert.deepEqual(await Promise.all([client.listTools(), client.listPrompts()]), [[{ name: 'tool' }], [{ name: 'prompt' }]])
    const offset = status === 'explicit' ? 0 : 1
    assert.equal(requests[offset].method, 'GET')
    assert.equal(requests[offset].headers.accept, 'text/event-stream')
    assert.equal(requests.length, offset + 5)
    for (const post of requests.slice(offset + 1)) assert.equal(post.path, '/messages?sid=abc')
  })
}

test('MCP rejects cross-origin SSE endpoints and redirects before forwarding headers', async t => {
  const other = await loopback(t, (req, res) => res.writeHead(401).end())
  for (const redirect of [true, false]) {
    const { url } = await loopback(t, (req, res) => {
      if (redirect) return res.writeHead(307, { Location: other.url }).end()
      if (req.method === 'POST') return res.writeHead(404).end()
      res.writeHead(200, { 'Content-Type': 'text/event-stream' }).write('event: endpoint\ndata: ' + other.url + '\n\n')
    })
    await assert.rejects(connectMcp({ name: 'remote', url, headers: { Authorization: 'Bearer test' } }),
      redirect ? /fetch failed|redirect/i : /cross-origin/)
  }
  assert.equal(other.requests.length, 0)
})

test('HTTP denies invalid URLs and respects policy before making requests', async t => {
  const { url, requests } = await loopback(t, (req, res) => res.writeHead(401).end())
  for (const target of ['http://example.com', 'https://169.254.169.254', 'file:///tmp/a',
    url + '#fragment', url.replace('http://', 'http://user:pw@')]) {
    await assert.rejects(connectMcp({ name: 'bad', url: target }), /Invalid MCP URL/)
  }
  await assert.rejects(connectMcp({ name: 'bad', url, allowLoopback: false }), /Invalid MCP URL/)
  await assert.rejects(connectMcp({ name: 'denied', url }, {
    policy: { checkUrl(value, options) {
      assert.equal(value, url)
      assert.deepEqual(options, { allowLoopback: true })
      throw new Error('policy denied')
    } },
  }), /policy denied/)
  assert.equal(requests.length, 0)
})

test('HTTP never falls back after auth failure or mid-session errors', async t => {
  for (const status of [401, 403, 500]) {
    const { url, requests } = await loopback(t, (req, res) => res.writeHead(status).end())
    await assert.rejects(connectMcp({ name: 'web', url }), new RegExp('HTTP ' + status))
    assert.deepEqual(requests.map(item => item.method), ['POST'])
  }
  const { url, requests } = await loopback(t, (req, res, message) => {
    if (message?.method === 'initialize') return json(res, message.id, init)
    res.writeHead(message?.id ? 405 : 202).end()
  })
  const client = await connectMcp({ name: 'web', url })
  t.after(() => client.close())
  await assert.rejects(client.listTools(), /HTTP 405/)
  assert.deepEqual(requests.map(item => item.method), ['POST', 'POST', 'POST'])
})

test('toolset discovers configured tools, gates dynamic connection, maps names and reads resources', async t => {
  const { url, requests } = await loopback(t, (req, res, message) => {
    if (!message?.id) return res.writeHead(202).end()
    const { id, method, params } = message
    if (method === 'initialize') {
      res.setHeader('Mcp-Session-Id', 'tools')
      return json(res, id, init)
    }
    if (method === 'tools/list') return json(res, id, { tools: [
      { name: 'do thing', inputSchema: { type: 'object' } },
      { name: 'do/thing', annotations: { destructiveHint: false } }, { name: 'z'.repeat(140) },
    ] })
    if (method === 'tools/call') return json(res, id, { content: [{ type: 'text', text: params.name }] })
    if (method === 'resources/list') return json(res, id, { resources: [{ uri: 'test:example', name: 'sample' }] })
    json(res, id, { contents: [{ text: params.uri }, { uri: 'test:///data.bin', blob: 'AQI=' }] })
  })
  const toolset = createMcpToolset({ servers: [child], allowDynamicConnect: true })
  t.after(() => toolset.close())
  await toolset.init()
  const find = name => toolset.tools.find(tool => tool.name === name)
  const local = find('mcp__Local_server__fixture')
  assert.equal(local.readOnly, true)
  assert.equal(local.gate, 'mcp_read')
  assert.equal((await local.execute({ op: 'error' })).isError, true)
  const connect = find('mcp_connect')
  const config = { name: '1 remote', url }
  await assert.rejects(connect.execute(config), /approval/)
  await assert.rejects(connect.execute(config, { policy: { authorize: () => false } }), /denied/)
  assert.equal(requests.length, 0)
  const approvals = []
  const result = await connect.execute(config, { policy: { authorize: request => { approvals.push(request) } } })
  assert.equal(approvals[0].gate, 'mcp_connect')
  assert.deepEqual(approvals[0].details, config)
  assert.equal(toolset.clients.size, 2)
  const names = result.content[0].value.tools
  assert.equal(names[0], 'mcp__1_remote__do_thing')
  assert.equal(new Set(names).size, 3)
  for (const name of names) assert.match(name, /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/)
  assert.equal(find(names[0]).gate, 'mcp_call')
  assert.equal(find(names[0]).readOnly, false)
  assert.equal(find(names[1]).destructive, false)
  assert.equal((await find(names[1]).execute({})).content[0].text, 'do/thing')
  const server = config.name
  assert.deepEqual((await find('mcp_list_resources').execute({ server })).content,
    [{ type: 'json', value: [{ uri: 'test:example', name: 'sample' }] }])
  assert.deepEqual((await find('mcp_read_resource').execute({ server, uri: 'test:example' })).content, [
    { type: 'text', text: 'test:example' },
    { type: 'file', filename: 'data.bin', data: Buffer.from([1, 2]), mimeType: 'application/octet-stream' },
  ])
  await toolset.close()
  assert.equal(toolset.clients.size, 0)
  assert.equal(requests.at(-1).method, 'DELETE')
  await assert.rejects(local.execute({ op: 'closed' }), /closed/)
})

test('HTTP timeout cancels the active request and repeated cursors stop pagination', { timeout: 5000 }, async t => {
  const cancelled = Promise.withResolvers()
  const { url, requests } = await loopback(t, (req, res, message) => {
    if (message.method === 'initialize') return json(res, message.id, init)
    if (message.method === 'tools/list') return json(res, message.id, { tools: [], nextCursor: 'same' })
    if (message.method === 'tools/call') return
    if (message.method === 'notifications/cancelled') cancelled.resolve(message.params)
    res.writeHead(202).end()
  })
  const client = await connectMcp({ name: 'remote', url, callTimeoutMs: 100 })
  t.after(() => client.close())
  await assert.rejects(client.listTools(), /pagination/)
  assert.equal(requests.filter(r => r.message.method === 'tools/list').length, 2)
  await assert.rejects(client.callTool('blocked', {}), { name: 'TimeoutError' })
  const params = await cancelled.promise
  assert.equal(params.requestId, requests.find(r => r.message.method === 'tools/call').message.id)
  assert.match(params.reason, /timeout/i)
})

test('dynamic stdio approval is explicit and environment values stay out of the prompt', async t => {
  const toolset = createMcpToolset({ allowDynamicConnect: true })
  t.after(() => toolset.close())
  const connect = toolset.tools.find(tool => tool.name === 'mcp_connect')
  const config = { ...child, env: { FIXTURE_VAR: 'secret-value' } }
  await connect.execute(config, { policy: {
    authorize(request) {
      assert.equal(request.details.command, process.execPath)
      assert.deepEqual(request.details.args, child.args)
      assert.deepEqual(request.details.env, ['FIXTURE_VAR'])
      assert.ok(!JSON.stringify(request).includes('secret-value'))
    },
    childEnv: overrides => ({ ...overrides, FIXTURE_VAR: 'policy' }),
  } })
  const local = toolset.tools.find(tool => tool.name === 'mcp__Local_server__fixture')
  assert.deepEqual(JSON.parse((await local.execute({ op: 'env' })).content[0].text), [null, null, null, 'policy', null])
})

test('malformed or oversized child frames terminate initialization', async () => {
  for (const [code, expected] of [
    ["process.stdout.write('not-json\\n')", SyntaxError],
    ["process.stdout.write('x'.repeat(16 * 1024 * 1024 + 1))", /frame too large/],
  ]) {
    await assert.rejects(connectMcp({ name: 'bad', command: process.execPath,
      args: ['-e', "process.stdin.once('data', () => { " + code + " })"] }), expected)
  }
})
