import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

import { buildBubblewrapArgs, probeSandboxCapabilities } from './agent-sandbox.mjs'
import { createPolicy, PermissionDeniedError } from './agent-policy.mjs'
import { createToolRegistry } from './agent-tools.mjs'
import { connectMcp } from './mcp-client.mjs'
import { openProvider } from './provider.mjs'
import { createWorkspaceTools } from './tools-workspace.mjs'
import { createDashboard } from './ui.mjs'

const exec = promisify(execFile)
const cli = join(import.meta.dirname, 'gemini-web.mjs')

function tempHome(t) {
  const dir = mkdtempSync(join(tmpdir(), 'gwb-agent-cli-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('tools list, check, add and trust work offline without a running Gemini backend', async t => {
  const home = tempHome(t)
  const ws = join(home, 'workspace')
  mkdirSync(join(ws, '.gwb', 'tools'), { recursive: true })
  writeFileSync(join(ws, '.gwb', 'tools', 'echo_msg.json'), JSON.stringify({
    name: 'echo_msg',
    description: 'Echo a message cleanly',
    command: process.execPath,
    args: ['-e', 'console.log(process.argv[1])', '{{msg}}'],
    parameters: {
      type: 'object',
      required: ['msg'],
      additionalProperties: false,
      properties: { msg: { type: 'string' } },
    },
    readOnly: true,
  }))

  const env = { ...process.env, HOME: home, USERPROFILE: home, GEMINI_WEB_BASE_URL: 'http://127.0.0.1:1/v1' }

  // Before trust, workspace manifest is skipped with a warning
  const beforeCheck = JSON.parse((await exec(process.execPath, [cli, 'tools', 'check', '--workspace', ws, '--json'], { env })).stdout)
  assert.equal(beforeCheck.workspace.available, true)
  assert.equal(beforeCheck.plugins.skipped.length, 1)

  // Trust workspace manifest
  const trustOut = JSON.parse((await exec(process.execPath, [cli, 'tools', 'trust', '--workspace', ws, '--json'], { env })).stdout)
  assert.equal(trustOut.trusted.length, 1)

  // Add a user-level custom CLI tool via `tools add`
  const addOut = JSON.parse((await exec(process.execPath, [
    cli, 'tools', 'add',
    '--name', 'node_ver',
    '--command', process.execPath,
    '--description', 'Print Node version',
    '--arg', '--version',
    '--read-only',
    '--json',
  ], { env })).stdout)
  assert.ok(readFileSync(addOut.file, 'utf8').includes('"node_ver"'))

  // Now `tools list` includes both built-in suites and trusted/user custom manifests
  const listed = JSON.parse((await exec(process.execPath, [
    cli, 'tools', 'list', '--workspace', ws, '--tools', 'workspace,plugins', '--json',
  ], { env })).stdout)
  const names = listed.tools.map(tool => tool.name)
  assert.ok(names.includes('fs_read_file'))
  assert.ok(names.includes('echo_msg'))
  assert.ok(names.includes('node_ver'))
})

test('mcp-serve exposes Bridge tools over clean stdio JSON-RPC and enforces workspace confinement', async t => {
  const home = tempHome(t)
  const ws = join(home, 'ws')
  mkdirSync(ws, { recursive: true })
  writeFileSync(join(ws, 'hello.txt'), 'Hello from MCP Bridge!\n')

  const client = await connectMcp({
    name: 'bridge-local',
    command: process.execPath,
    args: [cli, 'mcp-serve', '--tools', 'workspace', '--policy', 'read-only', '--workspace', ws],
    env: { HOME: home },
  })
  t.after(() => client.close())

  const tools = await client.listTools()
  assert.ok(tools.some(tool => tool.name === 'fs_read_file'))
  assert.ok(tools.some(tool => tool.name === 'fs_write_file'))

  const readRes = await client.callTool('fs_read_file', { path: 'hello.txt' })
  assert.equal(readRes.isError, false)
  assert.match(JSON.stringify(readRes.content), /Hello from MCP Bridge!/)

  // Write is denied under --policy read-only
  const writeRes = await client.callTool('fs_write_file', { path: 'blocked.txt', content: 'nope' })
  assert.equal(writeRes.isError, true)
  assert.match(JSON.stringify(writeRes.content), /read-only/i)
})

test('gemini-web.mjs agent executes multi-step cross-tool workflow (workspace + custom plugin + MCP) end-to-end', async t => {
  const home = tempHome(t)
  const ws = join(home, 'project')
  mkdirSync(ws, { recursive: true })
  writeFileSync(join(ws, 'input.txt'), 'bridge-agent-2026')

  // Spin up a remote Streamable HTTP MCP server for the agent to call alongside workspace tools!
  const mcpHttp = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    if (req.method === 'DELETE') return res.writeHead(202).end()
    const msg = raw ? JSON.parse(raw) : null
    if (!msg?.id) return res.writeHead(202).end()
    const reply = result => res.writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }))
    if (msg.method === 'initialize') {
      res.setHeader('Mcp-Session-Id', 's-e2e')
      return reply({
        protocolVersion: '2025-11-25',
        serverInfo: { name: 'hash-mcp', version: '1.0.0' },
        capabilities: { tools: {} },
      })
    }
    if (msg.method === 'tools/list') {
      return reply({
        tools: [{
          name: 'uppercase',
          description: 'Uppercase text',
          inputSchema: { type: 'object', required: ['value'], properties: { value: { type: 'string' } } },
          annotations: { readOnlyHint: true },
        }],
      })
    }
    if (msg.method === 'tools/call') {
      return reply({ content: [{ type: 'text', text: String(msg.params.arguments.value).toUpperCase() }] })
    }
  }).listen(0, '127.0.0.1')
  await once(mcpHttp, 'listening')
  t.after(() => {
    mcpHttp.close()
    mcpHttp.closeAllConnections()
  })

  // Scripted Gemini Web2API backend driving a 3-turn multi-tool workflow
  let turn = 0
  const backend = createServer(async (req, res) => {
    if (req.url === '/v1/models') {
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        data: [{
          id: 'gemini-auto',
          display_name: 'Auto',
          available_account_count: 1,
          input_modalities: ['text', 'image', 'audio', 'video', 'file'],
          thinking_levels: ['high'],
        }],
      }))
    }
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    turn++
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const emit = (delta, finish = null) => 'data: ' + JSON.stringify({
      id: 'c_' + turn, object: 'chat.completion.chunk', model: body.model,
      choices: [{ index: 0, delta, finish_reason: finish }],
    }) + '\n\n'

    if (turn === 1) {
      // Call fs_read_file
      return res.end(
        emit({ role: 'assistant', content: '' }) +
        emit({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'fs_read_file', arguments: '{"path":"input.txt"}' } }] }) +
        emit({}, 'tool_calls') +
        'data: [DONE]\n\n',
      )
    }
    if (turn === 2) {
      assert.match(JSON.stringify(body.messages.at(-1)), /bridge-agent-2026/)
      // Call remote MCP tool + fs_write_file
      return res.end(
        emit({ role: 'assistant', content: '' }) +
        emit({
          tool_calls: [
            { index: 0, id: 'call_2', type: 'function', function: { name: 'mcp__hash__uppercase', arguments: '{"value":"bridge-agent-2026"}' } },
            { index: 1, id: 'call_3', type: 'function', function: { name: 'fs_write_file', arguments: '{"path":"out.txt","content":"BRIDGE-AGENT-2026"}' } },
          ],
        }) +
        emit({}, 'tool_calls') +
        'data: [DONE]\n\n',
      )
    }
    res.end(
      emit({ role: 'assistant', content: '' }) +
      emit({ content: 'DONE: BRIDGE-AGENT-2026' }) +
      emit({}, 'stop') +
      'data: [DONE]\n\n',
    )
  }).listen(0, '127.0.0.1')
  await once(backend, 'listening')
  t.after(() => {
    backend.close()
    backend.closeAllConnections()
  })

  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    GEMINI_WEB_BASE_URL: 'http://127.0.0.1:' + backend.address().port + '/v1',
  }
  const mcpSpec = `hash=http://127.0.0.1:${mcpHttp.address().port}/mcp`
  const { stdout } = await exec(process.execPath, [
    cli, 'agent',
    '--model', 'gemini-auto',
    '--thinking', 'high',
    '--tools', 'workspace,mcp',
    '--mcp', mcpSpec,
    '--yes',
    '--workspace', ws,
    '--json',
    '-p', 'Read input.txt, uppercase via MCP, and write out.txt',
  ], { env })

  const summary = JSON.parse(stdout)
  assert.equal(summary.status, 'completed')
  assert.equal(summary.text, 'DONE: BRIDGE-AGENT-2026')
  assert.equal(summary.steps, 3)
  assert.equal(summary.toolCalls.length, 3)
  assert.equal(readFileSync(join(ws, 'out.txt'), 'utf8'), 'BRIDGE-AGENT-2026')
})

test('dashboard serves /ui/capabilities with same-origin guard while keeping /ui/status contract unchanged', async t => {
  const models = [{ id: 'gemini-auto', name: 'Auto', efforts: [] }]
  let gw
  const dashboard = createDashboard('http://127.0.0.1:0/v1', 'http://127.0.0.1:18007/v1', async () => models, models, false)
  // Bind ephemeral provider, then recreate dashboard with exact listening base
  const tempGw = await openProvider('http://127.0.0.1:18007/v1', undefined, models)
  const port = new URL(tempGw.base).port
  tempGw.close()
  void dashboard

  const boundModels = [{ id: 'gemini-auto', name: 'Auto', efforts: [] }]
  let actualBase
  const dynamicDashboard = (req, res, active, waiting) => {
    const handler = createDashboard(actualBase, 'http://127.0.0.1:18007/v1', async () => boundModels, boundModels, false)
    return handler(req, res, active, waiting)
  }
  gw = await openProvider('http://127.0.0.1:18007/v1', undefined, boundModels, { dashboard: dynamicDashboard })
  actualBase = gw.base
  t.after(gw.close)
  void port

  const origin = new URL(gw.base).origin
  assert.equal((await fetch(origin + '/ui/capabilities')).status, 403)
  const capRes = await fetch(origin + '/ui/capabilities', { headers: { 'Sec-Fetch-Site': 'same-origin' } })
  assert.equal(capRes.status, 200)
  const caps = await capRes.json()
  assert.equal(caps.workspace, true)
  assert.equal(typeof caps.sandbox, 'boolean')
  assert.equal(typeof caps.sandboxBackend, 'string')
  assert.equal(typeof caps.blender, 'boolean')
  assert.equal(typeof caps.browser, 'boolean')
  assert.equal(typeof caps.computer, 'boolean')
  assert.ok(!JSON.stringify(caps).includes(gw.token))

  const html = await (await fetch(origin + '/')).text()
  assert.match(html, /id="view-agent"/)
  assert.match(html, /id="agent-sandbox"/)
})

test('OS kernel sandbox enforces workspace write confinement, secret-dir read denial, strict fallback, and Bubblewrap builder', async t => {
  const home = tempHome(t)
  const ws = join(home, 'sandbox-ws')
  const outside = join(home, 'outside-dir')
  mkdirSync(ws, { recursive: true })
  mkdirSync(outside, { recursive: true })

  // Unit verification of Linux Bubblewrap namespace argument builder
  const bwrapArgs = buildBubblewrapArgs({
    command: '/usr/bin/python3',
    args: ['app.py'],
    writableRoots: ['/work/project'],
    scratchDir: '/tmp/gwb-sbx-1',
    readOnlyDenyDirs: ['/home/user/.gemini-web2api'],
    networkMode: 'deny',
    cwd: '/work/project',
  })
  assert.ok(bwrapArgs.includes('--ro-bind'))
  assert.ok(bwrapArgs.includes('--unshare-net'))
  assert.ok(bwrapArgs.includes('/work/project'))
  assert.ok(bwrapArgs.includes('/home/user/.gemini-web2api'))

  // Strict sandbox fails closed on unsupported platforms, whereas auto degrades gracefully
  const unsupportedStrict = createPolicy({ root: ws, mode: 'full-auto', sandbox: 'strict', platform: 'win32' })
  t.after(() => unsupportedStrict.close())
  assert.throws(
    () => unsupportedStrict.wrapCommand('cmd.exe', ['/c', 'ver']),
    err => err instanceof PermissionDeniedError && err.code === 'SANDBOX_UNAVAILABLE',
  )
  const unsupportedAuto = createPolicy({ root: ws, mode: 'full-auto', sandbox: 'auto', platform: 'win32' })
  t.after(() => unsupportedAuto.close())
  assert.equal(unsupportedAuto.wrapCommand('cmd.exe', ['/c', 'ver']).sandboxed, false)

  // Live kernel sandbox test when Seatbelt or Bubblewrap is available on the host
  const hostCaps = probeSandboxCapabilities()
  if (hostCaps.available) {
    const strictPolicy = createPolicy({
      root: ws,
      mode: 'full-auto',
      sandbox: 'strict',
      sandboxNetwork: 'deny',
    })
    t.after(() => strictPolicy.close())
    const reg = createToolRegistry({ policy: strictPolicy })
    const suite = createWorkspaceTools({ root: ws, policy: strictPolicy })
    t.after(() => suite.close())
    reg.register(suite.tools)

    // 1. Writing inside workspace succeeds inside the kernel sandbox
    const okWrite = await reg.execute({
      id: 'sbx1',
      name: 'cli_exec',
      args: {
        command: process.execPath,
        args: ['-e', 'require("node:fs").writeFileSync(process.argv[1], "sandbox-ok")', join(ws, 'inside.txt')],
      },
    })
    assert.equal(okWrite.isError, false, JSON.stringify(okWrite))
    assert.equal(readFileSync(join(ws, 'inside.txt'), 'utf8'), 'sandbox-ok')

    // 2. Writing outside workspace is blocked by the OS kernel (EPERM / EROFS)
    const outsideTarget = join(outside, 'escaped.txt')
    const deniedWrite = await reg.execute({
      id: 'sbx2',
      name: 'cli_exec',
      args: {
        command: process.execPath,
        args: ['-e', 'require("node:fs").writeFileSync(process.argv[1], "pwned")', outsideTarget],
      },
    })
    assert.equal(deniedWrite.isError, true)
    assert.equal(existsSync(outsideTarget), false)

    // 3. Outbound network under sandboxNetwork: 'deny' is blocked by the OS kernel
    const deniedNet = await reg.execute({
      id: 'sbx3',
      name: 'cli_exec',
      args: {
        command: process.execPath,
        args: ['-e', 'fetch("https://example.com").then(() => process.exit(0), () => process.exit(42))'],
      },
    })
    assert.equal(deniedNet.isError, true)
    assert.equal(deniedNet.content[0].value.exitCode, 42)
  }
})

test('auth status distinguishes missing account data, disabled accounts, guest and offline', async t => {
  const home = tempHome(t)
  let accounts
  const backend = createServer((req, res) => {
    if (req.url === '/api/accounts') {
      if (!accounts) return res.writeHead(403).end()
      return res.end(JSON.stringify({ accounts }))
    }
    if (req.url === '/v1/models') return res.end('{"data":[]}')
    res.writeHead(404).end()
  }).listen(0, '127.0.0.1')
  await once(backend, 'listening')
  t.after(() => backend.close())
  const env = { HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot,
    GEMINI_WEB_BASE_URL: 'http://127.0.0.1:' + backend.address().port + '/v1' }
  const status = async () => JSON.parse((await exec(process.execPath, [cli, 'auth', 'status', '--json'], { env })).stdout)
  const locked = await status()
  assert.equal(locked.online, true)
  assert.equal(locked.adminLocked, true)
  assert.equal(locked.sessionMode, 'unknown')
  await assert.rejects(exec(process.execPath, [cli, 'auth', 'verify'], { env }), /Account access denied/)
  accounts = [{ enabled: false, state: 'available' }]
  const disabled = await status()
  assert.equal(disabled.availableAccounts, 0)
  assert.equal(disabled.visionUploadsReady, false)
  accounts = []
  assert.equal((await status()).sessionMode, 'guest')
  await new Promise(resolve => backend.close(resolve))
  const offline = await status()
  assert.equal(offline.online, false)
  assert.equal(offline.sessionMode, 'unknown')
  const { stdout } = await exec(process.execPath, [cli, 'auth', 'status'], { env })
  assert.match(stdout, /unknown .*backend unavailable/)
  assert.doesNotMatch(stdout, /Guest Fallback/)
})

test('gemini-web.mjs auth status, cookie update (file/stdin only), verify, and Bridge hot-refresh work end-to-end', async t => {
  const home = tempHome(t)
  let accountState = 'auth_required'
  let refreshedBridge = 0

  const mockBridge = createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/v1/models/refresh') {
      if (req.headers.authorization !== 'Bearer bridge-tok') return res.writeHead(401).end()
      refreshedBridge++
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ models: ['gemini-auto', 'gemini-carbon', 'gemini-neon'] }))
      return
    }
    res.writeHead(404).end()
  }).listen(0, '127.0.0.1')
  await once(mockBridge, 'listening')
  t.after(() => {
    mockBridge.closeAllConnections()
    mockBridge.close()
  })

  const mockBackend = createServer(async (req, res) => {
    if (req.url === '/readyz') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        accounts: 1,
        available: accountState === 'available' ? 1 : 0,
        status: 'ready',
        version: 'v0.2.4-test',
      }))
      return
    }
    if (req.url === '/api/accounts' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        accounts: [{
          account_id: 'user-gmail-com',
          email: 'user@gmail.com',
          state: accountState,
          tier: 'ultra',
          enabled: true,
          source: 'cookie',
          models: ['gemini-auto', 'gemini-carbon', 'gemini-neon'],
          last_error: accountState === 'available' ? '' : 'Session expired',
        }],
      }))
      return
    }
    if (req.url === '/api/accounts/user-gmail-com/cookie' && req.method === 'POST') {
      let raw = ''
      for await (const c of req) raw += c
      const body = JSON.parse(raw)
      if (body.cookies?.includes('__Secure-1PSID=') && body.cookies?.includes('SAPISID=')) {
        accountState = 'available'
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ account: { account_id: 'user-gmail-com', state: 'available' } }))
      } else {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'Missing required Google cookies' } }))
      }
      return
    }
    if (req.url === '/api/accounts/user-gmail-com/verify' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ account: { account_id: 'user-gmail-com', state: accountState } }))
      return
    }
    if (req.url === '/v1/models') {
      const ids = accountState === 'available'
        ? ['gemini-auto', 'gemini-carbon', 'gemini-neon']
        : ['gemini-auto']
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        object: 'list',
        data: ids.map(id => ({ id, object: 'model', input_modalities: ['text', 'image'] })),
      }))
      return
    }
    res.writeHead(404).end()
  }).listen(0, '127.0.0.1')
  await once(mockBackend, 'listening')
  t.after(() => {
    mockBackend.closeAllConnections()
    mockBackend.close()
  })

  const backendV1 = `http://127.0.0.1:${mockBackend.address().port}/v1`
  mkdirSync(join(home, '.gemini-web-bridge'), { recursive: true })
  writeFileSync(join(home, '.gemini-web-bridge', 'config.json'), JSON.stringify({
    url: backendV1,
    port: mockBridge.address().port,
    token: 'bridge-tok',
    models: [{ id: 'gemini-auto', name: 'gemini-auto', reasoning: true, efforts: [], input: ['text', 'image'] }],
  }))

  const env = { ...process.env, HOME: home, USERPROFILE: home, GEMINI_WEB_BASE_URL: backendV1 }

  // 1. Initial status reports auth_required and visionUploadsReady: false
  const statusBefore = JSON.parse((await exec(process.execPath, [cli, 'auth', 'status', '--json'], { env })).stdout)
  assert.equal(statusBefore.sessionMode, 'auth_required')
  assert.equal(statusBefore.visionUploadsReady, false)

  // 2. Passing raw cookie on argv is strictly rejected to protect process listings
  await assert.rejects(
    exec(process.execPath, [cli, 'auth', 'cookie', '__Secure-1PSID=secret'], { env }),
    /Refusing cookie value on command-line arguments/,
  )

  // 3. Updating cookie via --file activates authenticated session and hot-refreshes Bridge gateway
  const cookieFile = join(home, 'cookie.txt')
  writeFileSync(cookieFile, 'Cookie: __Secure-1PSID=fake_psid; SAPISID=fake_sapisid\n', { mode: 0o600 })
  const cookieRes = JSON.parse((await exec(process.execPath, [cli, 'auth', 'cookie', '--file', cookieFile, '--json'], { env })).stdout)
  assert.equal(cookieRes.ok, true)
  assert.equal(cookieRes.updatedInPlace, true)
  assert.equal(cookieRes.snapshot.sessionMode, 'authenticated')
  assert.equal(cookieRes.snapshot.visionUploadsReady, true)
  assert.deepEqual(cookieRes.snapshot.models, ['gemini-auto', 'gemini-carbon', 'gemini-neon'])
  assert.equal(refreshedBridge, 1)

  // 4. Verify command succeeds and triggers hot-refresh
  const verifyRes = JSON.parse((await exec(process.execPath, [cli, 'auth', 'verify', '--json'], { env })).stdout)
  assert.equal(verifyRes.ok, true)
  assert.equal(refreshedBridge, 2)
})

test('keepalive.sh skips healthy sessions, re-imports only configured accounts from CDP, and reports failed tasks', async t => {
  const home = tempHome(t)
  const keepalive = join(import.meta.dirname, 'backend', 'keepalive.sh')
  let available = 1
  let taskMode = 'done'
  let taskState = 'running'
  let taskPolls = 0
  let refreshedBridge = 0
  const discoverAddresses = []
  const imports = []

  const mockBridge = createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/v1/models/refresh') {
      if (req.headers.authorization !== 'Bearer bridge-tok') return res.writeHead(401).end()
      refreshedBridge++
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ models: ['gemini-auto', 'gemini-carbon'] }))
      return
    }
    res.writeHead(404).end()
  }).listen(0, '127.0.0.1')
  await once(mockBridge, 'listening')
  t.after(() => {
    mockBridge.closeAllConnections()
    mockBridge.close()
  })

  const mockBackend = createServer(async (req, res) => {
    const json = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (req.url === '/readyz') {
      return json(200, { accounts: 1, available, status: 'ready', version: 'v0.2.4-test' })
    }
    if (req.url === '/api/accounts' && req.method === 'GET') {
      return json(200, {
        accounts: [{
          account_id: 'user-gmail-com',
          email: 'user@gmail.com',
          state: available ? 'available' : 'auth_required',
          tier: 'ultra',
          enabled: true,
          source: 'cookie',
          models: available ? ['gemini-auto', 'gemini-carbon'] : [],
          last_error: available ? '' : 'Session expired',
        }],
      })
    }
    if (req.url === '/api/accounts/import/browser/discover' && req.method === 'POST') {
      let raw = ''
      for await (const chunk of req) raw += chunk
      discoverAddresses.push(JSON.parse(raw).address)
      return json(200, {
        token: 'snapshot-token',
        accounts: [
          { email: 'user@gmail.com', auth_user: 1 },
          { email: 'stranger@gmail.com', auth_user: 2 },
        ],
      })
    }
    if (req.url === '/api/accounts/import/browser' && req.method === 'POST') {
      let raw = ''
      for await (const chunk of req) raw += chunk
      const body = JSON.parse(raw)
      imports.push(body)
      taskState = 'running'
      taskPolls = 0
      return json(202, {
        task: {
          id: 'task-1',
          kind: 'browser',
          state: 'running',
          items: body.accounts.map(account => ({ label: account.email, state: 'pending' })),
        },
      })
    }
    if (req.url === '/api/accounts/tasks' && req.method === 'GET') {
      taskPolls++
      if (taskMode === 'failed') {
        taskState = 'failed'
      } else if (taskPolls > 1) {
        taskState = 'done'
        available = 1
      }
      return json(200, {
        tasks: [{
          id: 'task-1',
          kind: 'browser',
          state: taskState,
          items: taskState === 'failed'
            ? [{ label: 'user@gmail.com', state: 'failed', error: 'Session expired' }]
            : [{ label: 'user@gmail.com', state: taskState === 'done' ? 'done' : 'running' }],
        }],
      })
    }
    if (req.url === '/v1/models') {
      return json(200, {
        object: 'list',
        data: (available ? ['gemini-auto', 'gemini-carbon'] : ['gemini-auto'])
          .map(id => ({ id, object: 'model', input_modalities: ['text', 'image'] })),
      })
    }
    res.writeHead(404).end()
  }).listen(0, '127.0.0.1')
  await once(mockBackend, 'listening')
  t.after(() => {
    mockBackend.closeAllConnections()
    mockBackend.close()
  })

  const backendOrigin = `http://127.0.0.1:${mockBackend.address().port}`
  mkdirSync(join(home, '.gemini-web-bridge'), { recursive: true })
  writeFileSync(join(home, '.gemini-web-bridge', 'config.json'), JSON.stringify({
    url: `${backendOrigin}/v1`,
    port: mockBridge.address().port,
    token: 'bridge-tok',
    models: [{ id: 'gemini-auto', name: 'gemini-auto', reasoning: true, efforts: [], input: ['text', 'image'] }],
  }))
  const env = { ...process.env, HOME: home, USERPROFILE: home }

  // Healthy session: no output, no browser discovery, no Bridge refresh; accepts a /v1 base URL too
  const healthy = await exec('sh', [keepalive, `${backendOrigin}/v1`, '127.0.0.1:9333'], { env })
  assert.equal(healthy.stdout, '')
  assert.equal(discoverAddresses.length, 0)
  assert.equal(refreshedBridge, 0)

  // Expired session: discover through the requested CDP address, import only the configured account
  available = 0
  const recovered = await exec('sh', [keepalive, backendOrigin, '127.0.0.1:9333'], { env })
  assert.match(recovered.stdout, /Re-imported 1 account\(s\); 1\/1 active\./)
  assert.match(recovered.stdout, /Installed Bridge gateway hot-refreshed\./)
  assert.deepEqual(discoverAddresses, ['127.0.0.1:9333'])
  assert.deepEqual(imports, [{
    token: 'snapshot-token',
    accounts: [{ email: 'user@gmail.com', auth_user: 1 }],
  }])
  assert.ok(taskPolls >= 2)
  assert.equal(refreshedBridge, 1)

  // Failed import task: non-zero exit with item error and no Bridge refresh
  available = 0
  taskMode = 'failed'
  await assert.rejects(
    exec('sh', [keepalive, backendOrigin], { env }),
    error => {
      assert.match(error.stderr, /Account import failed \(failed\): user@gmail\.com: Session expired/)
      return true
    },
  )
  assert.equal(refreshedBridge, 1)
})
