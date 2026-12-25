import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { delimiter, extname, isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { lines, maxFrame, versions } from './mcp-server.mjs'
import { validateToolArguments } from './schema.mjs'

const unsafeEnv = /^(?:DYLD_|LD_|NODE_OPTIONS$|PYTHONPATH$|BASH_ENV$|ENV$)/i
const privateEnv = /^(?:GEMINI_WEB_|GWB_|OPENAI_API_KEY$)/i

function childEnv(overrides, policy) {
  for (const [key, value] of Object.entries(overrides)) {
    if (!key || /[=\0]/.test(key) || unsafeEnv.test(key) || typeof value !== 'string') {
      throw new Error('Unsafe MCP environment override: ' + key)
    }
  }
  if (policy?.childEnv) return policy.childEnv(overrides)
  return Object.fromEntries(Object.entries({ ...process.env, ...overrides })
    .filter(([key]) => !unsafeEnv.test(key) && !privateEnv.test(key)))
}

function resolveWindowsSpawn(command, args, env) {
  if (process.platform !== 'win32') return { file: command, argv: args, windowsVerbatimArguments: false }
  let resolved = command
  if (!extname(command) && !isAbsolute(command) && !/[\\/]/.test(command)) {
    const pathVar = env.PATH ?? env.Path ?? process.env.PATH ?? ''
    const exts = (env.PATHEXT ?? process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    outer: for (const rawDir of pathVar.split(delimiter)) {
      const dir = rawDir.replace(/^"|"$/g, '')
      if (!dir) continue
      for (const ext of exts) {
        const candidate = join(dir, command + ext)
        if (existsSync(candidate)) {
          resolved = candidate
          break outer
        }
      }
    }
  }
  if (/\.(?:cmd|bat)$/i.test(resolved)) {
    if ([resolved, ...args].some(part => /[\r\n\0]/.test(part))) {
      throw new Error('Invalid newline or NUL in Windows batch MCP arguments')
    }
    const quoteCmd = value => `"${value.replace(/"/g, '""')}"`
    const cmdLine = `"${[quoteCmd(resolved), ...args.map(quoteCmd)].join(' ')}"`
    const comspec = env.COMSPEC ?? process.env.COMSPEC ?? 'cmd.exe'
    return { file: comspec, argv: ['/d', '/s', '/c', cmdLine], windowsVerbatimArguments: true }
  }
  return { file: resolved, argv: args, windowsVerbatimArguments: false }
}

function stdio({ command, args = [], cwd, env = {} }, policy, receive, fail) {
  if (typeof command !== 'string' || !command || !Array.isArray(args) || args.some(arg => typeof arg !== 'string')) {
    throw new Error('Invalid MCP command or arguments')
  }
  const spawnEnv = childEnv(env, policy)
  const { file, argv, windowsVerbatimArguments } = resolveWindowsSpawn(command, args, spawnEnv)
  const child = spawn(file, argv, { cwd, shell: false, windowsHide: true, windowsVerbatimArguments, env: spawnEnv })
  let stderr = Buffer.alloc(0)
  const appendDiag = chunk => { stderr = Buffer.concat([stderr, Buffer.from(chunk)]).subarray(-8192) }
  child.stderr.on('data', appendDiag)
  child.on('error', fail)
  child.stdin.on('error', fail)
  const closed = new Promise(resolve => child.once('close', resolve))
  async function read() {
    let sawJsonRpc = false
    for await (const line of lines(child.stdout)) {
      const trimmed = line.trim()
      if (!trimmed) continue
      // Tolerate stray startup banner lines before JSON-RPC traffic begins, while keeping framing check on malformed JSON objects.
      if (!sawJsonRpc && !trimmed.startsWith('{') && !trimmed.startsWith('[')) {
        if (trimmed.length > 256 || !/\s/.test(trimmed)) {
          // Single-token or huge non-JSON output on first frame is malformed protocol output.
          receive(JSON.parse(trimmed))
        }
        appendDiag(trimmed + '\n')
        continue
      }
      const parsed = JSON.parse(trimmed)
      sawJsonRpc = true
      receive(parsed)
    }
    fail(new Error('MCP process exited or closed stdout: ' + stderr.toString()))
  }
  read().catch(fail)
  return {
    async send(message, signal) {
      const line = JSON.stringify(message)
      if (Buffer.byteLength(line) > maxFrame) throw new Error('MCP frame too large')
      if (!child.stdin.write(line + '\n')) await once(child.stdin, 'drain', { signal })
    },
    async close() {
      child.stdin.end()
      for (const signal of ['SIGTERM', 'SIGKILL']) {
        if (await Promise.race([closed.then(() => true), delay(300, false, { ref: false })])) return
        child.kill(signal)
      }
      // Descendants may still hold the child's pipe handles after SIGKILL.
      child.stdout.destroy()
      child.stderr.destroy()
      await closed
    },
  }
}

async function checkUrl(url, policy, allowLoopback) {
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.username || url.password || url.href.includes('#') || (local && !allowLoopback) ||
      ['169.254.169.254', '[::ffff:a9fe:a9fe]'].includes(url.hostname) ||
      !(url.protocol === 'https:' || (url.protocol === 'http:' && local))) {
    throw new Error('Invalid MCP URL: expected HTTPS or loopback HTTP without credentials or fragment')
  }
  if (await policy?.checkUrl?.(url.href, { allowLoopback }) === false) throw new Error('MCP URL denied')
}

async function* events(body) {
  let event = 'message'
  let data = []
  let size = 0
  for await (const line of lines(body)) {
    if (!line) {
      if (data.length) yield { event, data: data.join('\n') }
      event = 'message'
      data = []
      size = 0
    } else if (line.startsWith('event:')) {
      event = line.slice(6).trim()
    } else if (line.startsWith('data:') || line === 'data') {
      size += Buffer.byteLength(line)
      if (size > maxFrame) throw new Error('MCP event too large')
      data.push(line.slice(5).replace(/^ /, ''))
    }
  }
}

async function readJson(body) {
  const parts = []
  let size = 0
  for await (const chunk of body) {
    size += chunk.length
    if (size > maxFrame) throw new Error('MCP response too large')
    parts.push(chunk)
  }
  return JSON.parse(Buffer.concat(parts, size).toString())
}

function http(config, policy, receive, fail, lifetime) {
  const url = new URL(config.url)
  const { allowLoopback = true } = config
  let endpoint
  let version
  let session
  function request(target, method, signal, message) {
    const headers = new Headers(config.headers)
    headers.set('Accept', method === 'GET' ? 'text/event-stream' : 'application/json, text/event-stream')
    if (message) headers.set('Content-Type', 'application/json')
    if (session) headers.set('Mcp-Session-Id', session)
    if (version) headers.set('MCP-Protocol-Version', version)
    return fetch(target, { method, headers, body: JSON.stringify(message), signal, redirect: 'error' })
  }

  async function stream(ready) {
    const response = await request(url, 'GET', lifetime)
    if (!response.ok || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
      await response.body?.cancel()
      throw new Error('Invalid MCP SSE response: HTTP ' + response.status)
    }
    for await (const { event, data } of events(response.body)) {
      if (event === 'endpoint') {
        const target = new URL(data, url)
        if (target.origin !== url.origin || endpoint) throw new Error('Unexpected or cross-origin MCP endpoint')
        await checkUrl(target, policy, allowLoopback)
        endpoint = target
        ready.resolve()
      } else if (event === 'message' && data) receive(JSON.parse(data))
    }
    throw new Error('MCP SSE stream closed')
  }

  async function openStream() {
    const ready = Promise.withResolvers()
    stream(ready).catch(error => {
      ready.reject(error)
      fail(error)
    })
    await ready.promise
  }

  async function send(message, signal) {
    const init = message.method === 'initialize'
    if (init) {
      await checkUrl(url, policy, allowLoopback)
      signal.throwIfAborted()
      if (config.transport === 'sse') await openStream()
    }
    let response = await request(endpoint || url, 'POST', signal, message)
    if (init && !endpoint && [400, 404, 405].includes(response.status)) {
      await response.body?.cancel()
      await openStream()
      response = await request(endpoint, 'POST', signal, message)
    }
    if (!response.ok || endpoint || message.id === undefined) {
      await response.body?.cancel()
      if (!response.ok) throw new Error('MCP POST returned HTTP ' + response.status)
      return
    }
    if (init) session = response.headers.get('Mcp-Session-Id')
    const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
    if (type === 'text/event-stream') {
      for await (const { event, data } of events(response.body)) {
        if (event !== 'message' || !data) continue
        const reply = JSON.parse(data)
        if (!reply.method && reply.id === message.id) return receive(reply)
      }
      throw new Error('MCP SSE ended without matching response')
    }
    if (type !== 'application/json') {
      await response.body?.cancel()
      throw new Error('Invalid MCP response type')
    }
    const reply = await readJson(response.body)
    if (reply?.id !== message.id || reply.method) throw new Error('Mismatched MCP response id')
    receive(reply)
  }

  return {
    send,
    negotiated(value) { version = value },
    async close() {
      if (!session) return
      const response = await request(url, 'DELETE', AbortSignal.timeout(3000))
      await response.body?.cancel()
      if (!response.ok && ![404, 405].includes(response.status)) throw new Error('MCP DELETE returned HTTP ' + response.status)
    },
  }
}

function resourceBlock(resource) {
  if (typeof resource.text === 'string') return { type: 'text', text: resource.text }
  let filename = 'resource'
  try {
    const segment = new URL(resource.uri).pathname.split('/').pop()
    filename = decodeURIComponent(segment).split(/[\\/]/).pop() || filename
  } catch { /* Resource URIs may use custom schemes. */ }
  if (filename === '.' || filename === '..' || filename.includes('\0')) filename = 'resource'
  return { type: 'file', mimeType: resource.mimeType || 'application/octet-stream', filename, data: Buffer.from(resource.blob, 'base64') }
}

function toolResult(result) {
  const content = (result.content ?? []).map(item => {
    const { type, mimeType } = item
    if (type === 'text') return { type, text: item.text }
    if (type === 'image') return { type, mimeType, data: Buffer.from(item.data, 'base64') }
    if (type === 'audio') {
      const ext = /^audio\/([a-z0-9]+)$/i.exec(mimeType)?.[1] || 'bin'
      return { type: 'file', filename: 'audio.' + ext, mimeType, data: Buffer.from(item.data, 'base64') }
    }
    if (type === 'resource') return resourceBlock(item.resource)
    return { type: 'json', value: item }
  })
  if (Object.hasOwn(result, 'structuredContent')) content.push({ type: 'json', value: result.structuredContent })
  return { isError: !!result.isError, content }
}

export async function connectMcp(config, { policy, signal } = {}) {
  signal?.throwIfAborted()
  const { name, transport = config.command ? 'stdio' : 'http', callTimeoutMs = 120_000 } = config
  if (typeof name !== 'string' || !name.trim()) throw new Error('Missing MCP server name')
  if (!['stdio', 'http', 'sse'].includes(transport)) throw new Error('Unknown MCP transport')
  const pending = new Map()
  const lifetime = new AbortController()
  const fail = error => lifetime.abort(error)
  let sequence = 0
  let closing

  let channel
  function receive(message) {
    if (message?.jsonrpc !== '2.0') throw new Error('Invalid MCP JSON-RPC message')
    if (message.method) {
      // Reply to server-initiated requests (such as ping); ignore one-way notifications.
      if (message.id !== undefined && channel && !lifetime.signal.aborted) {
        const reply = message.method === 'ping'
          ? { jsonrpc: '2.0', id: message.id, result: {} }
          : { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } }
        channel.send(reply, AbortSignal.timeout(3000)).catch(() => {})
      }
      return
    }
    const waiter = pending.get(message.id)
    if (!waiter) return
    if (message.error) waiter.reject(Object.assign(new Error(message.error.message), { code: message.error.code }))
    else if (Object.hasOwn(message, 'result')) waiter.resolve(message.result)
    else waiter.reject(new Error('Invalid MCP response'))
  }

  channel = transport === 'stdio' ? stdio(config, policy, receive, fail)
    : http(config, policy, receive, fail, lifetime.signal)
  const notify = (method, params, signal) => channel.send({ jsonrpc: '2.0', method, params }, signal)
  function close() {
    fail(new Error('MCP client closed'))
    return closing ??= channel.close()
  }

  async function rpc(method, params, signal, timeoutMs = 30_000) {
    const stop = AbortSignal.any([lifetime.signal, AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])])
    stop.throwIfAborted()
    const id = ++sequence
    const waiter = Promise.withResolvers()
    pending.set(id, waiter)
    function cancel() {
      if (!lifetime.signal.aborted && method !== 'initialize') {
        notify('notifications/cancelled', { requestId: id, reason: stop.reason?.message || 'Cancelled' },
          AbortSignal.timeout(2000)).catch(() => {})
      }
      waiter.reject(stop.reason)
    }
    stop.addEventListener('abort', cancel, { once: true })
    try {
      // Legacy SSE may deliver the reply before the POST has been accepted.
      const sent = channel.send({ jsonrpc: '2.0', id, method, params }, stop)
      const [result] = await Promise.all([waiter.promise, sent])
      return result
    } finally {
      pending.delete(id)
      stop.removeEventListener('abort', cancel)
    }
  }

  async function list(kind, { signal } = {}) {
    const items = []
    const seen = new Set()
    let cursor
    do {
      if (seen.has(cursor) || seen.size >= 100) throw new Error('Invalid or excessive MCP pagination')
      seen.add(cursor)
      const page = await rpc(kind + '/list', cursor === undefined ? {} : { cursor }, signal)
      if (!Array.isArray(page[kind])) throw new Error('Invalid MCP ' + kind + ' list')
      for (const item of page[kind]) items.push(item)
      cursor = page.nextCursor
      if (cursor != null && typeof cursor !== 'string') throw new Error('Invalid MCP cursor')
    } while (cursor != null)
    return items
  }

  try {
    const init = AbortSignal.any([lifetime.signal, AbortSignal.timeout(10_000), ...(signal ? [signal] : [])])
    const { protocolVersion, serverInfo, capabilities } = await rpc('initialize', {
      protocolVersion: versions[0], capabilities: {}, clientInfo: { name: 'gemini-web-bridge', version: '0.2.0' },
    }, init)
    if (!versions.includes(protocolVersion)) throw new Error('Unsupported MCP protocol version')
    channel.negotiated?.(protocolVersion)
    await notify('notifications/initialized', {}, init)
    init.throwIfAborted()
    return {
      name, serverInfo, capabilities,
      ping: ({ signal } = {}) => rpc('ping', {}, signal),
      listTools: options => list('tools', options),
      callTool: async (name, args, { signal, timeoutMs = callTimeoutMs } = {}) =>
        toolResult(await rpc('tools/call', { name, arguments: args }, signal, timeoutMs)),
      listResources: options => list('resources', options),
      readResource: (uri, { signal } = {}) => rpc('resources/read', { uri }, signal),
      listPrompts: options => list('prompts', options),
      getPrompt: (name, args, { signal } = {}) => rpc('prompts/get', { name, arguments: args }, signal),
      close,
    }
  } catch (error) {
    await close().catch(() => {})
    throw error
  }
}

function schema(properties, required = Object.keys(properties)) {
  return { type: 'object', properties, required, additionalProperties: false }
}

const string = { type: 'string', minLength: 1 }
const map = { type: 'object', additionalProperties: { type: 'string' } }
const connection = {
  ...schema({
    name: string, transport: { enum: ['stdio', 'http', 'sse'] }, command: string,
    args: { type: 'array', items: { type: 'string' } }, env: map, cwd: string, url: string, headers: map,
  }, ['name']),
  oneOf: [{ required: ['command'] }, { required: ['url'] }],
}

function identifier(server, tool, names) {
  const clean = value => value.replace(/[^a-zA-Z0-9_.-]/g, '_')
  const base = ('mcp__' + clean(server).slice(0, 28) + '__' + clean(tool)).slice(0, 64)
  let name = base
  for (let i = 2; names.has(name); i++) {
    const suffix = '_' + i
    name = base.slice(0, 64 - suffix.length) + suffix
  }
  names.add(name)
  return name
}

export function createMcpToolset({ servers = [], policy, allowDynamicConnect = false } = {}) {
  const clients = new Map()
  const registered = []
  const shutdown = new AbortController()
  const connecting = new Map()
  let initialized

  async function add(config, currentPolicy, signal) {
    const { name } = config
    if (clients.has(name) || connecting.has(name)) throw new Error('Duplicate MCP server name')
    const done = Promise.withResolvers()
    connecting.set(name, done.promise)
    const stop = signal ? AbortSignal.any([signal, shutdown.signal]) : shutdown.signal
    let client
    try {
      client = await connectMcp(config, { policy: currentPolicy, signal: stop })
      const tools = client.capabilities?.tools ? await client.listTools({ signal: stop }) : []
      stop.throwIfAborted()
      const names = new Set(registered.map(tool => tool.name))
      const definitions = tools.map(tool => {
        if (typeof tool.name !== 'string' || !tool.name) throw new Error('Invalid MCP tool name')
        const readOnly = tool.annotations?.readOnlyHint === true
        const hint = tool.annotations?.destructiveHint
        const destructive = typeof hint === 'boolean' ? hint : !readOnly
        return {
          name: identifier(name, tool.name, names), category: 'mcp',
          description: typeof tool.description === 'string' ? tool.description : tool.name,
          parameters: tool.inputSchema ?? schema({}),
          readOnly, destructive, gate: readOnly && !destructive ? 'mcp_read' : 'mcp_call',
          execute: (args, { signal } = {}) => client.callTool(tool.name, args, { signal }),
        }
      })
      clients.set(name, client)
      registered.push(...definitions)
      return definitions.map(tool => tool.name)
    } catch (error) {
      await client?.close().catch(() => {})
      throw error
    } finally {
      connecting.delete(name)
      done.resolve()
    }
  }

  function resourceTool(read) {
    return {
      name: read ? 'mcp_read_resource' : 'mcp_list_resources', category: 'mcp',
      description: read ? 'Read an MCP resource by server name and URI.' : 'List MCP resources by server name.',
      parameters: schema(read ? { server: string, uri: string } : { server: string }),
      readOnly: true, destructive: false, gate: 'mcp_read',
      async execute({ server, uri }, { signal } = {}) {
        const client = clients.get(server)
        if (!client?.capabilities?.resources) throw new Error('Unknown MCP resource server')
        const content = read ? (await client.readResource(uri, { signal })).contents.map(resourceBlock)
          : [{ type: 'json', value: await client.listResources({ signal }) }]
        return { isError: false, content }
      },
    }
  }

  const connect = {
    name: 'mcp_connect', category: 'mcp', description: 'Connect an MCP server by command or URL with approval.',
    parameters: connection, readOnly: false, destructive: true, gate: 'mcp_connect', selfAuthorize: true,
    async execute(input, { policy: currentPolicy = policy, signal } = {}) {
      const args = structuredClone(input)
      validateToolArguments(connection, args)
      if (!currentPolicy?.authorize) throw new Error('Dynamic MCP connection requires approval')
      const { env, headers, url, ...details } = args
      if (env) details.env = Object.keys(env)
      if (headers) details.headers = Object.keys(headers)
      if (url) {
        const target = new URL(url)
        details.url = target.origin + target.pathname
      }
      const target = details.url || JSON.stringify([args.command, ...args.args ?? []])
      const approved = await currentPolicy.authorize({
        tool: connect.name, category: 'mcp', gate: connect.gate, readOnly: false, destructive: true,
        summary: 'Connect MCP server ' + args.name + ' at ' + target, details,
      }, { signal })
      if (approved === false) throw new Error('MCP connection denied')
      const tools = await add(args, currentPolicy, signal)
      return { isError: false, content: [{ type: 'json', value: { server: args.name, tools } }] }
    },
  }

  async function close() {
    shutdown.abort()
    const tasks = Array.from(clients.values(), client => client.close())
    clients.clear()
    registered.length = 0
    await Promise.all([...tasks, ...connecting.values()])
  }

  async function init({ signal } = {}) {
    try {
      for (const config of servers) await add(config, policy, signal)
    } catch (error) {
      await close().catch(() => {})
      throw error
    }
  }

  return {
    clients, close,
    init: options => initialized ??= init(options),
    get tools() {
      const result = [...registered]
      if (allowDynamicConnect || Array.from(clients.values()).some(client => client.capabilities?.resources)) {
        result.push(resourceTool(false), resourceTool(true))
      }
      if (allowDynamicConnect) result.push(connect)
      return result
    },
  }
}
