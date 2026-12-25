import { setTimeout as delay } from 'node:timers/promises'
import { validateToolArguments } from './schema.mjs'

export const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
export const maxFrame = 16 * 1024 * 1024

// Bound the buffered bytes before decoding, including when the peer never sends a newline.
export async function* lines(stream) {
  let parts = []
  let size = 0
  for await (const chunk of stream) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    let start = 0
    while (start < bytes.length) {
      const end = bytes.indexOf(10, start)
      const part = bytes.subarray(start, end < 0 ? bytes.length : end)
      size += part.length
      if (size > maxFrame) throw new Error('MCP frame too large')
      parts.push(part)
      if (end < 0) break
      yield Buffer.concat(parts, size).toString().replace(/\r$/, '')
      parts = []
      size = 0
      start = end + 1
    }
  }
  if (size) yield Buffer.concat(parts, size).toString()
}

function block(item) {
  switch (item.type) {
    case 'text': return { type: 'text', text: item.text }
    case 'json': return { type: 'text', text: JSON.stringify(item.value) }
    case 'image': return { type: 'image', mimeType: item.mimeType, data: item.data.toString('base64') }
    case 'file': return { type: 'resource', resource: {
      uri: 'file:///' + encodeURIComponent(item.filename), mimeType: item.mimeType, blob: item.data.toString('base64'),
    } }
    default: throw new Error('Unsupported tool result')
  }
}

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export async function serveMcp({
  registry, tools, executeTool, serverInfo = { name: 'gemini-web-bridge', version: '0.2.0' },
  input = process.stdin, output = process.stdout, signal,
} = {}) {
  const active = new Map()
  const src = tools ?? registry
  const exec = executeTool ?? ((call, opts) => src.execute({ ...call, id: String(call.id) }, opts))
  const rawList = () => Array.isArray(src) ? src : typeof src === 'function' ? src()
    : src.list ? src.list() : src.definitions()
  const definitions = async () => (await rawList()).map(t => t?.type === 'function' && t.function ? t.function : t)
  const write = message => {
    const line = JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n'
    if (Buffer.byteLength(line) > maxFrame) {
      if (message.id !== undefined) {
        output.write(JSON.stringify({
          jsonrpc: '2.0',
          id: message.id,
          error: { code: -32603, message: 'MCP response exceeded maximum frame size' },
        }) + '\n')
      }
      return false
    }
    return output.write(line)
  }
  const error = (id, code, message) => write({ id, error: { code, message } })

  async function dispatch({ id, method, params = {} }, requestSignal) {
    const reply = result => {
      if (!requestSignal.aborted) write({ id, result })
    }
    if (!object(params)) return error(id, -32602, 'Invalid params')
    switch (method) {
      case 'initialize': {
        const version = params.protocolVersion
        if (typeof version !== 'string') return error(id, -32602, 'Missing protocolVersion')
        return reply({
          protocolVersion: versions.includes(version) ? version : versions[0],
          capabilities: { tools: { listChanged: false } }, serverInfo,
        })
      }
      case 'ping': return reply({})
      case 'tools/list': {
        const list = await definitions()
        return reply({ tools: list.map(tool => ({
          name: tool.name, description: tool.description, inputSchema: tool.parameters,
          annotations: { readOnlyHint: !!tool.readOnly, destructiveHint: !!tool.destructive },
        })) })
      }
      case 'tools/call': {
        const { name, arguments: args = {} } = params
        if (typeof name !== 'string' || !object(args)) return error(id, -32602, 'Invalid tool call')
        const tool = (await definitions()).find(item => item.name === name)
        if (!tool) return error(id, -32602, 'Unknown tool')
        try {
          validateToolArguments(tool.parameters, args)
        } catch (cause) {
          return error(id, -32602, cause.message)
        }
        requestSignal.throwIfAborted()
        const result = await exec({ id, name, args }, { signal: requestSignal })
        return reply({ content: result.content.map(block), isError: !!result.isError })
      }
      default: return error(id, -32601, 'Method not found')
    }
  }

  function accept(line) {
    let message
    try {
      message = JSON.parse(line)
    } catch {
      return error(null, -32700, 'Parse error')
    }
    if (!object(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      return error(null, -32600, 'Invalid request')
    }
    const { id, method, params } = message
    if (id === undefined) {
      if (method === 'notifications/cancelled') active.get(params?.requestId)?.controller.abort()
      return // Includes notifications/initialized. Notifications never receive a response.
    }
    if (!(typeof id === 'string' || Number.isSafeInteger(id)) || active.has(id)) {
      return error(null, -32600, 'Invalid request id')
    }
    const controller = new AbortController()
    const task = dispatch(message, controller.signal).catch(() => {
      if (!controller.signal.aborted) error(id, -32603, 'Internal error')
    }).finally(() => active.delete(id))
    active.set(id, { controller, task })
  }

  function stop() {
    for (const { controller } of active.values()) controller.abort()
    input.destroy()
  }
  if (signal?.aborted) return
  signal?.addEventListener('abort', stop, { once: true })
  try {
    for await (const line of lines(input)) {
      if (signal?.aborted) break
      if (line.trim()) accept(line)
    }
    // Allow quick piped requests to flush replies, then abort any lingering hanging tasks on EOF.
    const tasks = () => Promise.allSettled(Array.from(active.values(), entry => entry.task))
    if (active.size) {
      const drained = await Promise.race([tasks().then(() => true), delay(250, false, { ref: false })])
      if (!drained) {
        for (const { controller } of active.values()) controller.abort()
        await Promise.race([tasks(), delay(250, false, { ref: false })])
      }
    }
  } catch (cause) {
    if (!signal?.aborted) throw cause
  } finally {
    signal?.removeEventListener('abort', stop)
    for (const { controller } of active.values()) controller.abort()
  }
}
