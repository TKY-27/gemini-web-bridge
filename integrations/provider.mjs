import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'
import { json as readJSON } from 'node:stream/consumers'

const maxBytes = 32 * 1024 * 1024
const idleTimeout = 10 * 60 * 1000

// Clients use the code or message to trigger their own compaction. Never echo the upstream prompt.
const contextError = {
  type: 'invalid_request_error', code: 'context_length_exceeded',
  message: 'Your input exceeds the context window of this model.',
}

class ContextOverflow extends Error {}

function isContextError(error) {
  return ['context_length_exceeded', 'context_window_exceeded'].includes(error?.code)
}

async function* responseChunks(body, limit, timer) {
  let size = 0
  for await (const chunk of body) {
    timer?.refresh()
    size += chunk.length
    if (size > limit) throw new Error('Response too large')
    yield chunk
  }
}

function checkMetadata(reply, request) {
  if (isContextError(reply.error)) throw new ContextOverflow(contextError.message)
  if (reply.error || (reply.model && reply.model !== request.model) ||
      (reply.reasoning_effort && request.reasoning_effort && reply.reasoning_effort !== request.reasoning_effort)) {
    throw new Error('Model error or mismatched model metadata')
  }
}

function validateCalls(calls, finish, request) {
  if (!['stop', 'length', 'content_filter', 'tool_calls'].includes(finish) ||
      (finish === 'tool_calls') !== (calls.length > 0)) throw new Error('Incomplete response')
  const allowed = new Set(request.tools?.map(tool => tool.function?.name))
  const required = request.tool_choice?.function?.name
  if (!calls.length && (required || request.tool_choice === 'required')) throw new Error('Missing tool call')
  const seen = new Set()
  for (const call of calls) {
    const name = call.function?.name
    if (typeof call.id !== 'string' || !call.id.trim() || seen.has(call.id) ||
        call.type !== 'function' || typeof name !== 'string' || !allowed.has(name) ||
        request.tool_choice === 'none' || (required && required !== name) ||
        typeof call.function.arguments !== 'string') throw new Error('Invalid tool call')
    const args = JSON.parse(call.function.arguments)
    if (!args || Array.isArray(args) || typeof args !== 'object') throw new Error('Invalid tool arguments')
    seen.add(call.id)
  }
}

function appendToolPart(calls, part) {
  if (!Number.isInteger(part.index) || part.index < 0 || part.index > calls.length) throw new Error('Invalid index')
  if (part.index === calls.length) {
    calls.push({ id: part.id, type: part.type, function: { name: part.function?.name, arguments: '' } })
  }
  const call = calls[part.index]
  const args = part.function?.arguments ?? ''
  if ((part.id && part.id !== call.id) || (part.type && part.type !== call.type) ||
      (part.function?.name && part.function.name !== call.function.name) ||
      typeof args !== 'string') throw new Error('Inconsistent tool call')
  call.function.arguments += args
}

// Hold tool calls until both the finish reason and [DONE] have been validated.
export async function relayStream(body, request, write, timer, ping) {
  const calls = []
  const pending = []
  let finish
  const input = Readable.from(responseChunks(body, maxBytes, timer), { objectMode: false })
  try {
    const lines = createInterface({ input, crlfDelay: Infinity })
    for await (const line of lines) {
      if (line === ': ping') ping?.()
      if (!line.startsWith('data:')) continue
      const data = line.slice(5).trim()
      if (data === '[DONE]') {
        validateCalls(calls, finish, request)
        for (const event of pending) write(event)
        write(data)
        return
      }
      const chunk = JSON.parse(data)
      checkMetadata(chunk, request)
      if (!Array.isArray(chunk.choices) || chunk.choices.length > 1) throw new Error('Invalid chunk')
      const choice = chunk.choices[0]
      if (choice) {
        if (choice.index !== 0 || finish || choice.delta?.function_call) throw new Error('Invalid choice')
        for (const part of choice.delta?.tool_calls ?? []) appendToolPart(calls, part)
        finish = choice.finish_reason
      }
      if (calls.length || finish) pending.push(data)
      else write(data)
    }
    throw new Error('Missing stream terminator')
  } finally {
    input.destroy()
  }
}

export async function openProvider(url, key, models, { port = 0, token = randomUUID() } = {}) {
  const server = createServer(async (req, res) => {
    const json = (status, body) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
    const fail = (status, message) => {
      if (res.headersSent) return res.destroy()
      json(status, { error: { message } })
    }
    if (req.headers.authorization !== 'Bearer ' + token) return fail(401, 'Unauthorized')
    if (req.method === 'GET' && req.url === '/v1/models') {
      const data = models.map(m => ({ object: 'model', id: m.id, display_name: m.name,
        thinking_levels: m.efforts, input_modalities: m.input, context_window: m.contextWindow, max_tokens: m.maxTokens }))
      return json(200, { object: 'list', data })
    }
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return fail(404, 'Unknown endpoint')
    const abort = new AbortController()
    res.on('close', () => abort.abort())
    let timer
    try {
      const chunks = []
      let size = 0
      for await (const chunk of req) {
        size += chunk.length
        if (size > maxBytes) return fail(413, 'Request too large')
        chunks.push(chunk)
      }
      const body = Buffer.concat(chunks, size)
      chunks.length = 0
      let request
      try {
        request = JSON.parse(body)
      } catch {
        return fail(400, 'Invalid JSON')
      }
      if (!Array.isArray(request?.messages) || !request.messages.length ||
          (request.n != null && request.n !== 1)) return fail(400, 'Expected messages and a single completion')
      const model = models.find(m => m.id === request.model)
      if (!model || (request.reasoning_effort != null && !model.efforts.includes(request.reasoning_effort))) {
        return fail(400, 'Unknown model or unsupported thinking level')
      }
      // Forward the original bytes and release the parsed history while inference runs.
      delete request.messages
      timer = setTimeout(() => abort.abort(), idleTimeout)
      const response = await fetch(url + '/chat/completions', {
        method: 'POST', body, redirect: 'error', signal: abort.signal,
        headers: { 'Content-Type': 'application/json', ...(key && { Authorization: 'Bearer ' + key }) },
      })
      if (!response.ok) {
        if ([400, 413, 422].includes(response.status)) {
          const detail = await readJSON(responseChunks(response.body, 64 * 1024)).catch(() => null)
          if (isContextError(detail?.error)) return json(response.status, { error: contextError })
        } else {
          await response.body?.cancel()
        }
        return fail(response.status, 'Model endpoint returned HTTP ' + response.status)
      }
      if (request.stream) {
        res.setHeader('Content-Type', 'text/event-stream')
        await relayStream(response.body, request, data => res.write('data: ' + data + '\n\n'), timer,
          () => res.write(': ping\n\n'))
        res.end()
      } else {
        const reply = await readJSON(responseChunks(response.body, maxBytes, timer))
        checkMetadata(reply, request)
        const [choice] = reply.choices
        if (reply.choices.length !== 1 || choice.message.function_call) throw new Error('Invalid choice')
        validateCalls(choice.message.tool_calls ?? [], choice.finish_reason, request)
        json(200, reply)
      }
    } catch (error) {
      if (error instanceof ContextOverflow) {
        if (!res.headersSent) return json(400, { error: contextError })
        return res.end('data: ' + JSON.stringify({ error: contextError }) + '\n\n')
      }
      fail(502, 'Model endpoint failed or returned an invalid completion')
    } finally {
      clearTimeout(timer)
      abort.abort()
    }
  })
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  return {
    token, base: 'http://127.0.0.1:' + server.address().port + '/v1',
    close() {
      server.close()
      server.closeAllConnections()
    },
  }
}
