import assert from 'node:assert/strict'
import { once } from 'node:events'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'

import { compactAgentHistory, createAgentSession, runAgentLoop } from './agent-loop.mjs'
import { detectImageMime, detectMimeType, encodeMcpToolResult, encodeToolResult, jsonResult, textResult } from './agent-media.mjs'
import { createPolicy, PermissionDeniedError } from './agent-policy.mjs'
import { createToolRegistry } from './agent-tools.mjs'
import { connectMcp } from './mcp-client.mjs'
import { serveMcp } from './mcp-server.mjs'
import { openProvider } from './provider.mjs'
import { createComputerTools } from './tools-computer.mjs'
import { createWorkspaceTools } from './tools-workspace.mjs'

const PNG_1X1 = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
)

function tempDir(t, prefix = 'gwb-agent-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('policy enforces workspace roots, symlinks, URL rules, child env allowlist, and approval modes', async t => {
  const workspace = tempDir(t, 'gwb-ws-')
  const outside = tempDir(t, 'gwb-out-')
  writeFileSync(join(workspace, 'safe.txt'), 'ok')
  writeFileSync(join(outside, 'secret.txt'), 'nope')
  symlinkSync(join(outside, 'secret.txt'), join(workspace, 'escape.txt'))

  const readOnly = createPolicy({ root: workspace, mode: 'read-only' })
  assert.ok(readOnly.resolvePath('safe.txt', { mustExist: true }).endsWith('safe.txt'))
  assert.throws(() => readOnly.resolvePath('../secret.txt'), PermissionDeniedError)
  assert.throws(() => readOnly.resolvePath('escape.txt'), PermissionDeniedError)
  assert.throws(() => readOnly.resolvePath('new/file.txt', { write: true }), /read-only/)
  await readOnly.authorize({ tool: 'fs_read', gate: 'fs_read', readOnly: true })
  await assert.rejects(readOnly.authorize({ tool: 'fs_write', gate: 'fs_write', readOnly: false }), /read-only/)

  // URL checks
  assert.equal(readOnly.checkUrl('http://127.0.0.1:8080/test'), 'http://127.0.0.1:8080/test')
  assert.throws(() => readOnly.checkUrl('file:///etc/passwd'), /scheme/)
  assert.throws(() => readOnly.checkUrl('http://169.254.169.254/latest/meta-data/'), /metadata/)
  assert.throws(() => readOnly.checkUrl('https://user:pass@example.com/'), /credentials/)
  const hostFiltered = createPolicy({ root: workspace, blockedHosts: ['evil.example'], allowLoopback: false })
  assert.throws(() => hostFiltered.checkUrl('https://api.evil.example/v1'), /blocked/)
  assert.throws(() => hostFiltered.checkUrl('http://127.0.0.1:3000/'), /Loopback/)
  assert.throws(() => hostFiltered.checkUrl('http://127.0.0.1:3000/', { allowLoopback: true }), /Loopback/)

  // Child env sanitization
  const dirtyEnv = {
    PATH: '/usr/bin:/bin',
    HOME: workspace,
    LC_ALL: 'en_US.UTF-8',
    GEMINI_WEB_API_KEY: 'secret-upstream',
    GWB_RUN_TOKEN: 'secret-gateway',
    OPENAI_API_KEY: 'secret-openai',
    DYLD_INSERT_LIBRARIES: '/tmp/bad.dylib',
    NODE_OPTIONS: '--inspect',
    RANDOM_UNLISTED_SECRET: 'hidden',
  }
  const envPolicy = createPolicy({ root: workspace, baseEnv: dirtyEnv })
  const clean = envPolicy.childEnv({ CUSTOM_FLAG: '1' })
  assert.equal(clean.PATH, '/usr/bin:/bin')
  assert.equal(clean.LC_ALL, 'en_US.UTF-8')
  assert.equal(clean.CUSTOM_FLAG, '1')
  assert.ok(clean.GEMINI_WORKSPACE_DIR.endsWith(workspace.split('/').at(-1)))
  for (const key of ['GEMINI_WEB_API_KEY', 'GWB_RUN_TOKEN', 'OPENAI_API_KEY', 'DYLD_INSERT_LIBRARIES', 'NODE_OPTIONS', 'RANDOM_UNLISTED_SECRET']) {
    assert.equal(clean[key], undefined)
  }
  assert.throws(() => envPolicy.childEnv({ DYLD_LIBRARY_PATH: '/bad' }), /Blocked unsafe/)
  assert.throws(() => envPolicy.childEnv({ PYTHONPATH: '/bad' }), /Blocked unsafe/)

  // Interactive session approval ('always') and cancellation
  let prompts = 0
  const interactive = createPolicy({
    root: workspace,
    mode: 'interactive',
    approve: async () => {
      prompts++
      return 'always'
    },
  })
  await interactive.authorize({ tool: 'cli_exec', gate: 'cli_exec', readOnly: false })
  await interactive.authorize({ tool: 'cli_exec', gate: 'cli_exec', readOnly: false })
  assert.equal(prompts, 1)

  const noApprover = createPolicy({ root: workspace, mode: 'interactive' })
  await assert.rejects(noApprover.authorize({ tool: 'cli_exec', gate: 'cli_exec', readOnly: false }), /no interactive approval/)

  // High-risk gates remain gated in full-auto unless explicitly allowlisted
  const fullAuto = createPolicy({ root: workspace, mode: 'full-auto' })
  await fullAuto.authorize({ tool: 'cli_exec', gate: 'cli_exec', readOnly: false })
  await assert.rejects(fullAuto.authorize({ tool: 'browser_evaluate_script', gate: 'browser_script', readOnly: false }), /Approval required/)
})

test('multimodal media encoder handles images, files, text limits, and non-vision model fallbacks', () => {
  assert.equal(detectImageMime(PNG_1X1), 'image/png')
  assert.equal(detectMimeType(Buffer.from('%PDF-1.7\n'), 'doc.bin'), 'application/pdf')
  assert.equal(detectMimeType(Buffer.from('glTF\x02\x00\x00\x00'), 'mesh.glb'), 'model/gltf-binary')

  const multimodalResult = {
    isError: false,
    content: [
      { type: 'json', value: { rendered: true, frame: 1 } },
      { type: 'image', mimeType: 'image/png', data: PNG_1X1, path: '/tmp/preview.png', label: 'preview' },
      { type: 'file', mimeType: 'application/pdf', filename: 'spec.pdf', data: Buffer.from('%PDF-1.7\n') },
      { type: 'file', mimeType: 'model/gltf-binary', filename: 'scene.glb', data: Buffer.from('glTF1234') },
    ],
  }

  const chatMsg = encodeToolResult(multimodalResult, {
    api: 'chat', callId: 'call_1', model: { id: 'gemini-auto', input: ['text', 'image'] },
  })
  assert.equal(chatMsg.role, 'tool')
  assert.equal(chatMsg.tool_call_id, 'call_1')
  assert.equal(chatMsg.content.length, 3)
  assert.equal(chatMsg.content[0].type, 'text')
  assert.match(chatMsg.content[0].text, /"rendered":true/)
  assert.match(chatMsg.content[0].text, /File "scene\.glb" \(model\/gltf-binary.*binary format kept on disk as metadata/)
  assert.equal(chatMsg.content[1].type, 'image_url')
  assert.ok(chatMsg.content[1].image_url.url.startsWith('data:image/png;base64,'))
  assert.equal(chatMsg.content[2].type, 'file')
  assert.equal(chatMsg.content[2].file.filename, 'spec.pdf')

  const respItem = encodeToolResult(multimodalResult, {
    api: 'responses', callId: 'call_2', model: { id: 'gemini-auto', input: ['text', 'image'] },
  })
  assert.equal(respItem.type, 'function_call_output')
  assert.equal(respItem.output.length, 3)
  assert.equal(respItem.output[0].type, 'input_text')
  assert.equal(respItem.output[1].type, 'input_image')
  assert.equal(respItem.output[2].type, 'input_file')

  // Non-image model omits binary attachments safely
  const textOnlyModelMsg = encodeToolResult(multimodalResult, {
    api: 'chat', callId: 'call_3', model: { id: 'text-only', input: ['text'] },
  })
  assert.equal(typeof textOnlyModelMsg.content, 'string')
  assert.match(textOnlyModelMsg.content, /Image omitted: model does not support image input/)

  // UTF-8 safe truncation on multi-byte characters
  const japanese = '日本語のマルチバイト文字列テスト'.repeat(100)
  const truncated = encodeToolResult(textResult(japanese), { api: 'chat', callId: 'call_4', maxTextBytes: 120 })
  assert.ok(!truncated.content.includes('\ufffd'))
  assert.match(truncated.content, /truncated \d+ bytes/)

  const failed = textResult('output.wav', true)
  assert.match(encodeToolResult(failed, { callId: 'r' }).content, /^Error:.*\noutput\.wav$/)
  assert.match(encodeToolResult(failed, { api: 'responses', callId: 'r' }).output, /^Error:.*\noutput\.wav$/)

  const mcp = encodeMcpToolResult(multimodalResult)
  assert.equal(mcp.isError, false)
  assert.equal(mcp.content[1].type, 'image')
  assert.equal(mcp.content[2].type, 'resource')
})

function sseTurn({ model = 'gemini-auto', content = '', reasoning = '', toolCalls = [], finish = null, usage = null }) {
  const frames = [
    { id: 'c1', object: 'chat.completion.chunk', model, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] },
  ]
  if (reasoning) {
    frames.push({ id: 'c1', object: 'chat.completion.chunk', model, choices: [{ index: 0, delta: { reasoning_content: reasoning }, finish_reason: null }] })
  }
  if (content) {
    frames.push({ id: 'c1', object: 'chat.completion.chunk', model, choices: [{ index: 0, delta: { content }, finish_reason: null }] })
  }
  if (toolCalls.length) {
    frames.push({ id: 'c1', object: 'chat.completion.chunk', model, choices: [{ index: 0, delta: { tool_calls: toolCalls }, finish_reason: null }] })
  }
  frames.push({
    id: 'c1', object: 'chat.completion.chunk', model,
    choices: [{ index: 0, delta: {}, finish_reason: finish ?? (toolCalls.length ? 'tool_calls' : 'stop') }],
  })
  if (usage) {
    frames.push({ id: 'c1', object: 'chat.completion.chunk', model, choices: [], usage })
  }
  return frames.map(f => 'data: ' + JSON.stringify(f) + '\n\n').join('') + 'data: [DONE]\n\n'
}

test('reasoning without a final answer or tool call cannot complete an agent task', async t => {
  const upstream = createServer((req, res) => res.end(sseTurn({ reasoning: 'I saved output.wav' })))
    .listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  t.after(() => upstream.close())
  await assert.rejects(runAgentLoop({
    endpoint: 'http://127.0.0.1:' + upstream.address().port, model: 'gemini-auto',
    messages: [{ role: 'user', content: 'Save output.wav' }], registry: createToolRegistry(),
  }), { code: 'invalid_completion' })
})

test('agent loop executes multi-tool workflow, returns multimodal images, recovers from overflow, and stops stalls', async t => {
  const workspace = tempDir(t)
  const policy = createPolicy({ root: workspace, mode: 'full-auto' })
  const registry = createToolRegistry({ policy })

  const order = []
  registry.register([
    {
      name: 'inspect_meta',
      category: 'workspace',
      description: 'Read metadata a',
      parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
      readOnly: true,
      execute: async ({ key }) => {
        order.push('inspect:' + key)
        return jsonResult({ key, value: 42 })
      },
    },
    {
      name: 'render_preview',
      category: 'blender',
      description: 'Render preview PNG',
      parameters: { type: 'object', properties: { frame: { type: 'integer', minimum: 1 } }, required: ['frame'] },
      readOnly: false,
      gate: 'blender_render',
      execute: async ({ frame }) => {
        order.push('render:' + frame)
        return {
          isError: false,
          content: [
            { type: 'json', value: { ok: true, frame } },
            { type: 'image', mimeType: 'image/png', data: PNG_1X1, label: 'frame-' + frame },
          ],
        }
      },
    },
  ])

  const upstreamBodies = []
  let requestIndex = 0
  const upstream = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    upstreamBodies.push(body)
    requestIndex++

    if (requestIndex === 1) {
      // Turn 1: two parallel read-only calls + one mutating render call
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      return res.end(sseTurn({
        reasoning: 'Inspecting first, then rendering.',
        toolCalls: [
          { index: 0, id: 'call_a', type: 'function', function: { name: 'inspect_meta', arguments: '{"key":"alpha"}' } },
          { index: 1, id: 'call_b', type: 'function', function: { name: 'inspect_meta', arguments: '{"key":"beta"}' } },
          { index: 2, id: 'call_r', type: 'function', function: { name: 'render_preview', arguments: '{"frame":1}' } },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 },
      }))
    }
    if (requestIndex === 2) {
      // Verify multimodal image arrived inside role=tool message in exact call order!
      const toolMsgs = body.messages.filter(m => m.role === 'tool')
      assert.deepEqual(toolMsgs.map(m => m.tool_call_id), ['call_a', 'call_b', 'call_r'])
      assert.ok(Array.isArray(toolMsgs[2].content))
      assert.equal(toolMsgs[2].content[1].type, 'image_url')
      // Simulate context overflow once to verify automatic checkpoint compaction & retry
      res.writeHead(400, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ error: { code: 'context_length_exceeded', message: 'overflow' } }))
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end(sseTurn({
      content: 'Workflow complete: frame 1 verified!',
      usage: { prompt_tokens: 80, completion_tokens: 20, total_tokens: 100 },
    }))
  }).listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  t.after(() => {
    upstream.close()
    upstream.closeAllConnections()
  })

  const events = []
  const session = createAgentSession({
    endpoint: 'http://127.0.0.1:' + upstream.address().port,
    model: 'gemini-auto',
    modelInfo: { id: 'gemini-auto', input: ['text', 'image'] },
    systemPrompt: 'You are a helpful agent.',
    registry,
    onEvent: e => events.push(e.type),
  })

  const outcome = await session.send('Inspect alpha/beta and render frame 1')
  assert.equal(outcome.status, 'completed')
  assert.equal(outcome.text, 'Workflow complete: frame 1 verified!')
  assert.equal(outcome.steps, 2)
  assert.equal(outcome.toolCalls.length, 3)
  assert.equal(outcome.usage.totalTokens, 240)
  assert.ok(events.includes('compaction'))
  assert.equal(order.at(-1), 'render:1')

  // Verify stall detection when a tool fails identically 3 times
  let stallTurn = 0
  const stallServer = createServer((req, res) => {
    stallTurn++
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end(sseTurn({
      toolCalls: [{ index: 0, id: 'bad_' + stallTurn, type: 'function', function: { name: 'render_preview', arguments: '{"frame":0}' } }],
    }))
  }).listen(0, '127.0.0.1')
  await once(stallServer, 'listening')
  t.after(() => {
    stallServer.close()
    stallServer.closeAllConnections()
  })

  const stalled = await runAgentLoop({
    endpoint: 'http://127.0.0.1:' + stallServer.address().port,
    model: 'gemini-auto',
    messages: [{ role: 'user', content: 'Loop broken call' }],
    registry,
    maxSteps: 10,
  })
  assert.equal(stalled.status, 'stalled')
  assert.equal(stalled.steps, 3)

  // Verify compactAgentHistory directly
  const bloated = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'initial task' },
    { role: 'assistant', content: null, tool_calls: [{ id: '1', type: 'function', function: { name: 'x', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: '1', content: [{ type: 'text', text: 'snap 1' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } }] },
    ...Array.from({ length: 8 }, (_, i) => ({ role: 'user', content: 'msg ' + i })),
  ]
  const compacted = compactAgentHistory(bloated, { keepRecentMessages: 4 })
  assert.equal(typeof compacted[3].content, 'string')
  assert.match(compacted[3].content, /earlier inline image\(s\) compacted/)
})

test('provider validates Responses native client tools and enforces dedicated agent token & no-fallback on /v1/agent/completions', async t => {
  const workspace = tempDir(t)
  const policy = createPolicy({ root: workspace, mode: 'full-auto' })
  const registry = createToolRegistry({ policy })
  registry.register({
    name: 'local_calc',
    description: 'Multiply two integers',
    parameters: {
      type: 'object',
      properties: { a: { type: 'integer' }, b: { type: 'integer' } },
      required: ['a', 'b'],
    },
    readOnly: true,
    execute: async ({ a, b }) => jsonResult({ product: a * b }),
  })

  let upstreamMode = 'responses_native'
  let chatStep = 0
  const fallbackServer = createServer((req, res) => {
    assert.fail('Fallback endpoint must NEVER be called for /v1/agent/completions')
  }).listen(0, '127.0.0.1')
  await once(fallbackServer, 'listening')
  t.after(() => {
    fallbackServer.close()
    fallbackServer.closeAllConnections()
  })

  const upstream = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)

    if (req.url === '/v1/responses') {
      const output = upstreamMode === 'responses_native'
        ? [
            { type: 'local_shell_call', id: 'sh_1', call_id: 'c_sh', status: 'completed', action: { type: 'exec', command: ['ls', '-la'], env: {} } },
            { type: 'apply_patch_call', id: 'ap_1', call_id: 'c_ap', status: 'completed', operation: { type: 'update_file', path: 'a.js', diff: '@@\n-a\n+b' } },
            { type: 'computer_call', id: 'cu_1', call_id: 'c_cu', status: 'completed', actions: [{ type: 'screenshot' }] },
            { type: 'mcp_call', id: 'mcp_1', status: 'completed', name: 'git_status', server_label: 'git', arguments: '{}', output: 'clean' },
          ]
        : [{ type: 'local_shell_call', id: 'sh_bad', call_id: 'c_bad', status: 'completed', action: { type: 'exec', command: [] } }]
      const response = { id: 'resp_1', model: body.model, status: 'completed', output }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      return res.end('data: ' + JSON.stringify({ type: 'response.completed', response }) + '\n\n')
    }

    if (upstreamMode === 'fail_503') {
      res.writeHead(503).end()
      return
    }

    chatStep++
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    if (chatStep % 2 === 1) {
      res.end(sseTurn({
        model: body.model,
        toolCalls: [{ index: 0, id: 'tc_1', type: 'function', function: { name: 'local_calc', arguments: '{"a":6,"b":7}' } }],
        usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
      }))
    } else {
      res.end(sseTurn({
        model: body.model,
        content: '6 * 7 = 42',
        usage: { prompt_tokens: 30, completion_tokens: 8, total_tokens: 38 },
      }))
    }
  }).listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  t.after(() => {
    upstream.close()
    upstream.closeAllConnections()
  })

  const models = [{ id: 'gemini-auto', efforts: ['high'], input: ['text', 'image'] }]
  const upstreamUrl = 'http://127.0.0.1:' + upstream.address().port + '/v1'

  // 1. Without agent option, /v1/agent/completions is 404
  const plainGw = await openProvider(upstreamUrl, undefined, models, { token: 'infer-token' })
  t.after(plainGw.close)
  const disabledRes = await fetch(plainGw.base + '/agent/completions', {
    method: 'POST',
    headers: { Authorization: 'Bearer infer-token', 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-auto', messages: [{ role: 'user', content: 'hi' }] }),
  })
  assert.equal(disabledRes.status, 404)

  // 2. Rejects shared token between inference and agent
  await assert.rejects(
    openProvider(upstreamUrl, undefined, models, { token: 'same-tok', agent: { token: 'same-tok', registry } }),
    /dedicated non-empty agent token/,
  )

  // 3. Responses native tools validation
  const okResp = await fetch(plainGw.base + '/responses', {
    method: 'POST',
    headers: { Authorization: 'Bearer infer-token', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'gemini-auto',
      input: 'Run tools',
      stream: true,
      tools: [{ type: 'local_shell' }, { type: 'apply_patch' }, { type: 'computer' }, { type: 'mcp' }],
    }),
  })
  assert.equal(okResp.status, 200)
  const sseText = await okResp.text()
  assert.match(sseText, /"local_shell_call"/)
  assert.match(sseText, /"apply_patch_call"/)
  assert.match(sseText, /"computer_call"/)
  assert.match(sseText, /"mcp_call"/)

  upstreamMode = 'responses_bad'
  const badResp = await fetch(plainGw.base + '/responses', {
    method: 'POST',
    headers: { Authorization: 'Bearer infer-token', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'gemini-auto',
      input: 'Run bad shell',
      stream: true,
      tools: [{ type: 'local_shell' }],
    }),
  })
  assert.equal(badResp.status, 502)

  // 4. Dedicated /v1/agent/completions with privilege separation & no-fallback enforcement
  const prevEnv = process.env
  let agentGw
  try {
    process.env = {
      ...prevEnv,
      GEMINI_WEB_FALLBACK: '1',
      GEMINI_WEB_FALLBACK_BASE_URL: 'http://127.0.0.1:' + fallbackServer.address().port + '/v1',
      GEMINI_WEB_FALLBACK_MODEL: 'backup-model',
    }
    agentGw = await openProvider(upstreamUrl, undefined, models, {
      token: 'infer-only',
      agent: { token: 'agent-only', registry },
    })
  } finally {
    process.env = prevEnv
  }
  t.after(agentGw.close)

  // Inference token cannot invoke /v1/agent/completions; agent token cannot invoke /v1/models
  assert.equal((await fetch(agentGw.base + '/agent/completions', {
    method: 'POST',
    headers: { Authorization: 'Bearer infer-only', 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-auto', messages: [{ role: 'user', content: 'calc' }] }),
  })).status, 401)
  assert.equal((await fetch(agentGw.base + '/models', {
    headers: { Authorization: 'Bearer agent-only' },
  })).status, 401)

  // Non-streaming multi-step agent completion
  upstreamMode = 'agent_ok'
  const syncRes = await fetch(agentGw.base + '/agent/completions', {
    method: 'POST',
    headers: { Authorization: 'Bearer agent-only', 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-auto', messages: [{ role: 'user', content: 'What is 6*7?' }] }),
  })
  assert.equal(syncRes.status, 200)
  const syncJson = await syncRes.json()
  assert.equal(syncJson.choices[0].message.content, '6 * 7 = 42')
  assert.equal(syncJson.gwb_agent.steps, 2)
  assert.equal(syncJson.gwb_agent.tool_calls[0].name, 'local_calc')

  // Streaming multi-step agent completion with X-GWB-Agent-Events: 1
  const streamRes = await fetch(agentGw.base + '/agent/completions', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer agent-only',
      'Content-Type': 'application/json',
      'X-GWB-Agent-Events': '1',
    },
    body: JSON.stringify({
      model: 'gemini-auto',
      stream: true,
      stream_options: { include_usage: true },
      messages: [{ role: 'user', content: 'What is 6*7?' }],
    }),
  })
  assert.equal(streamRes.status, 200)
  const streamBody = await streamRes.text()
  assert.match(streamBody, /"gwb_agent_event":\{"type":"tool_call"/)
  assert.match(streamBody, /6 \* 7 = 42/)
  assert.match(streamBody, /"total_tokens":68/)
  assert.match(streamBody, /data: \[DONE\]/)

  // 503 on primary MUST NOT fall back to external provider during agent runs
  upstreamMode = 'fail_503'
  const failRes = await fetch(agentGw.base + '/agent/completions', {
    method: 'POST',
    headers: { Authorization: 'Bearer agent-only', 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-auto', messages: [{ role: 'user', content: 'test no fallback' }] }),
  })
  assert.equal(failRes.status, 503)
})

test('cross-review regressions: Windows Computer Use stdin payload, guest 503 media downgrade, save_path gate, grandchild timeout, and MCP hardening', async t => {
  const workspace = tempDir(t, 'gwb-reg-')

  // 1. Windows Computer Use driver under createPolicy passes payload over stdin without UNSAFE_ENV
  if (process.platform !== 'win32') {
    const mockBinDir = join(workspace, 'mock-win-bin')
    mkdirSync(mockBinDir, { recursive: true })
    const fakePs = join(mockBinDir, 'powershell.exe')
    writeFileSync(
      fakePs,
      `#!/usr/bin/env node
let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', c => { raw += c; });
process.stdin.on('end', () => {
  const payload = raw ? JSON.parse(raw) : {};
  const enc = process.argv[process.argv.indexOf('-EncodedCommand') + 1] || '';
  const script = Buffer.from(enc, 'base64').toString('utf16le');
  if (script.includes('PrimaryScreen.Bounds')) {
    process.stdout.write(JSON.stringify({ x: 0, y: 0, width: 1920, height: 1080 }));
  } else {
    process.stdout.write(JSON.stringify({ ok: true, received: payload }));
  }
});
`,
    )
    chmodSync(fakePs, 0o755)
    const winPolicy = createPolicy({
      root: workspace,
      mode: 'full-auto',
      baseEnv: { PATH: `${mockBinDir};${process.env.PATH}` },
    })
    const winReg = createToolRegistry({ policy: winPolicy })
    const winSuite = createComputerTools({ platform: 'win32' })
    winReg.register(winSuite.tools)
    const moveRes = await winReg.execute({ id: 'w1', name: 'computer_move', args: { x: 500, y: 500 } })
    assert.equal(moveRes.isError, false, JSON.stringify(moveRes))
    assert.equal(moveRes.content[0].value.point.x, 960)
    assert.equal(moveRes.content[0].value.point.y, 540)
  }

  // 2. Read-only screenshot with save_path triggers fs_write authorization
  const roPolicy = createPolicy({ root: workspace, mode: 'read-only' })
  const roReg = createToolRegistry({ policy: roPolicy })
  const diSuite = createComputerTools({
    platform: 'darwin',
    driver: {
      platform: 'darwin',
      takeScreenshot: async () => ({ data: PNG_1X1, mimeType: 'image/png', bounds: { x: 0, y: 0, width: 100, height: 100 } }),
    },
  })
  roReg.register(diSuite.tools)
  const okShot = await roReg.execute({ id: 's1', name: 'computer_take_screenshot', args: {} })
  assert.equal(okShot.isError, false)
  const blockedSave = await roReg.execute({ id: 's2', name: 'computer_take_screenshot', args: { save_path: 'overwrite.png' } })
  assert.equal(blockedSave.isError, true)
  assert.match(JSON.stringify(blockedSave), /read-only/i)

  // 3. Guest-session HTTP 503 on inline image upload automatically downgrades to text metadata & repeated streamed function.name does not concatenate
  let turnRequests = 0
  const guestUpstream = createServer(async (req, res) => {
    let raw = ''
    for await (const c of req) raw += c
    const body = JSON.parse(raw)
    turnRequests++

    if (turnRequests === 1) {
      // Stream repeated identical function.name chunks ("snap" then "snap")
      const frames = [
        { id: 'g1', object: 'chat.completion.chunk', model: 'gemini-auto', choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] },
        { id: 'g1', object: 'chat.completion.chunk', model: 'gemini-auto', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'tc_snap', type: 'function', function: { name: 'snap', arguments: '{' } }] }, finish_reason: null }] },
        { id: 'g1', object: 'chat.completion.chunk', model: 'gemini-auto', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: 'snap', arguments: '}' } }] }, finish_reason: null }] },
        { id: 'g1', object: 'chat.completion.chunk', model: 'gemini-auto', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
      ]
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end(frames.map(f => 'data: ' + JSON.stringify(f) + '\n\n').join('') + 'data: [DONE]\n\n')
      return
    }

    const hasInlineImage = body.messages.some(m => Array.isArray(m.content) && m.content.some(p => p?.type === 'image_url'))
    if (hasInlineImage) {
      res.writeHead(503, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: '访客会话不能上传附件，需要可用的登录账号' } }))
      return
    }

    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end(sseTurn({ content: 'Recovered cleanly with metadata placeholder!' }))
  })
  guestUpstream.listen(0, '127.0.0.1')
  await once(guestUpstream, 'listening')
  t.after(() => {
    guestUpstream.closeAllConnections()
    guestUpstream.close()
  })

  const snapPolicy = createPolicy({ root: workspace, mode: 'full-auto' })
  const snapReg = createToolRegistry({ policy: snapPolicy })
  snapReg.register([{
    name: 'snap',
    category: 'browser',
    description: 'Take snapshot image',
    parameters: { type: 'object', properties: {} },
    readOnly: true,
    execute: async () => ({
      isError: false,
      content: [
        { type: 'json', value: { ok: true, width: 1 } },
        { type: 'image', mimeType: 'image/png', data: PNG_1X1, label: 'shot' },
      ],
    }),
  }])

  const guestRun = await runAgentLoop({
    endpoint: 'http://127.0.0.1:' + guestUpstream.address().port + '/v1/chat/completions',
    token: 'tok',
    model: 'gemini-auto',
    modelInfo: { id: 'gemini-auto', input: ['text', 'image'] },
    messages: [{ role: 'user', content: 'Take a snap' }],
    registry: snapReg,
  })
  assert.equal(guestRun.status, 'completed')
  assert.equal(guestRun.text, 'Recovered cleanly with metadata placeholder!')
  assert.equal(turnRequests, 3)

  // Session preserves partial tool history if a later model call fails
  const failUpstream = createServer((req, res) => {
    if (req.url === '/first') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end(sseTurn({
        toolCalls: [{ index: 0, id: 'c_side', type: 'function', function: { name: 'snap', arguments: '{}' } }],
      }))
      return
    }
    res.writeHead(500, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'boom' } }))
  })
  let failTurn = 0
  const sessionUpstream = createServer((_req, res) => {
    failTurn++
    if (failTurn === 1) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end(sseTurn({
        toolCalls: [{ index: 0, id: 'c_side', type: 'function', function: { name: 'snap', arguments: '{}' } }],
      }))
    } else {
      res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'boom' } }))
    }
  })
  failUpstream.close()
  sessionUpstream.listen(0, '127.0.0.1')
  await once(sessionUpstream, 'listening')
  t.after(() => {
    sessionUpstream.closeAllConnections()
    sessionUpstream.close()
  })

  const sess = createAgentSession({
    endpoint: 'http://127.0.0.1:' + sessionUpstream.address().port + '/v1/chat/completions',
    token: 'tok',
    model: 'gemini-auto',
    registry: snapReg,
  })
  await assert.rejects(sess.send('run snap then fail'), /boom/)
  assert.ok(sess.messages.some(m => m.role === 'tool' && m.tool_call_id === 'c_side'))

  // 4. Grandchild holding stdout pipe open does not stall cli_exec timeout
  const wsSuite = createWorkspaceTools({ root: workspace, policy: snapPolicy })
  t.after(() => wsSuite.close())
  const cliExec = wsSuite.tools.find(tool => tool.name === 'cli_exec')
  const t0 = Date.now()
  const timedOut = await cliExec.execute({
    command: process.execPath,
    args: ['-e', 'const { spawn } = require("node:child_process"); spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { stdio: "inherit" }); setTimeout(() => {}, 5000);'],
    timeout_ms: 250,
  }, { policy: snapPolicy })
  const elapsed = Date.now() - t0
  assert.ok(elapsed < 2500, `Expected prompt timeout, took ${elapsed}ms`)
  assert.match(JSON.stringify(timedOut), /timed_out|timeout/i)

  // 5. MCP client answers server ping + ignores stray banner; MCP server enforces maxFrame and aborts on stdin EOF
  const pingServerScript = join(workspace, 'ping-mcp.mjs')
  writeFileSync(
    pingServerScript,
    `import { createInterface } from 'node:readline';
process.stdout.write('Starting custom MCP server banner...\\n');
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let pendingCallId = null;
for await (const line of rl) {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'pinger', version: '1.0' } } }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'echo', description: 'echo', inputSchema: { type: 'object', properties: {} } }] } }) + '\\n');
  } else if (msg.method === 'tools/call') {
    pendingCallId = msg.id;
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'ping' }) + '\\n');
  } else if (msg.id === 99 && msg.result) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: pendingCallId, result: { content: [{ type: 'text', text: 'pong-ok' }] } }) + '\\n');
  }
}
`,
  )
  const mcpClient = await connectMcp({
    name: 'pinger',
    command: process.execPath,
    args: [pingServerScript],
  }, { policy: snapPolicy })
  t.after(() => mcpClient.close())
  const pongRes = await mcpClient.callTool('echo', {})
  assert.equal(pongRes.content[0].text, 'pong-ok')

  // MCP server maxFrame check & EOF abort on hanging tool
  const hugeReg = createToolRegistry({ policy: snapPolicy })
  hugeReg.register([
    {
      name: 'huge_blob',
      category: 'workspace',
      description: 'Return >16MiB output',
      parameters: { type: 'object', properties: {} },
      readOnly: true,
      execute: async () => ({
        isError: false,
        content: [{ type: 'file', mimeType: 'application/pdf', filename: 'big.pdf', data: Buffer.alloc(13 * 1024 * 1024, 0x41) }],
      }),
    },
    {
      name: 'hang_until_abort',
      category: 'workspace',
      description: 'Wait for abort signal',
      parameters: { type: 'object', properties: {} },
      readOnly: true,
      execute: async (_args, ctx) => {
        await once(ctx.signal, 'abort')
        return textResult('aborted')
      },
    },
  ])
  const srvIn = new PassThrough()
  const srvOut = new PassThrough()
  const outLines = []
  srvOut.setEncoding('utf8')
  let outBuf = ''
  srvOut.on('data', chunk => {
    outBuf += chunk
    let idx
    while ((idx = outBuf.indexOf('\n')) !== -1) {
      outLines.push(JSON.parse(outBuf.slice(0, idx)))
      outBuf = outBuf.slice(idx + 1)
    }
  })
  const serveDone = serveMcp({ tools: hugeReg, input: srvIn, output: srvOut })
  srvIn.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } } }) + '\n')
  srvIn.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
  srvIn.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'huge_blob', arguments: {} } }) + '\n')
  while (outLines.length < 2) await new Promise(r => setTimeout(r, 20))
  const hugeReply = outLines.find(m => m.id === 2)
  assert.equal(hugeReply.error.code, -32603)
  assert.match(hugeReply.error.message, /exceeded maximum frame size/)

  // Start hanging tool then close stdin -> server must abort in-flight call and resolve promptly
  srvIn.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'hang_until_abort', arguments: {} } }) + '\n')
  await new Promise(r => setTimeout(r, 30))
  srvIn.end()
  await serveDone
})
