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
class RateLimit extends Error {
  constructor(retry) {
    super('Model endpoint returned HTTP 429.' + (retry ? ` Please try again in ${retry}s.` : ''))
    this.retry = retry
  }
}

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
  if (reply.error?.code === 'rate_limit_exceeded') {
    throw new RateLimit(/Please try again in ([1-9]\d{0,8})s\.$/.exec(reply.error.message)?.[1])
  }
  if (isContextError(reply.error)) throw new ContextOverflow(contextError.message)
  if (reply.error || (reply.model && reply.model !== request.model) ||
      (reply.reasoning?.effort && request.reasoning?.effort && reply.reasoning.effort !== request.reasoning.effort) ||
      (reply.reasoning_effort && request.reasoning_effort && reply.reasoning_effort !== request.reasoning_effort)) {
    throw new Error('Model error or mismatched model metadata')
  }
}

function validateArguments(value) {
  const args = typeof value === 'string' && JSON.parse(value)
  if (!args || Array.isArray(args) || typeof args !== 'object') throw new Error('Invalid tool arguments')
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
        request.tool_choice === 'none' || (required && required !== name)) throw new Error('Invalid tool call')
    validateArguments(call.function.arguments)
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

async function* streamData(body, timer, ping) {
  const input = Readable.from(responseChunks(body, maxBytes, timer), { objectMode: false })
  try {
    const lines = createInterface({ input, crlfDelay: Infinity })
    for await (const line of lines) {
      if (line === ': ping') ping?.()
      if (!line.startsWith('data:')) continue
      yield line.slice(5).trim()
    }
  } finally {
    input.destroy()
  }
}

// Hold tool calls until both the finish reason and [DONE] have been validated.
export async function relayStream(body, request, write, timer, ping) {
  const calls = []
  const pending = []
  let finish
  for await (const data of streamData(body, timer, ping)) {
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
}

function validateResponse(reply, request) {
  checkMetadata(reply, request)
  if (!['completed', 'incomplete'].includes(reply.status) || !Array.isArray(reply.output)) {
    throw new Error('Invalid response')
  }
  const seen = new Set()
  for (const item of reply.output) {
    if (['message', 'reasoning'].includes(item.type)) continue
    if (item.type === 'web_search_call' && request.tools?.some(t => t.type === 'web_search')) continue
    const kind = item.type === 'function_call' ? 'function' : item.type === 'custom_tool_call' ? 'custom' : null
    const tools = item.namespace
      ? request.tools?.find(t => t.type === 'namespace' && t.name === item.namespace)?.tools
      : request.tools
    if (!kind || reply.status !== 'completed' || typeof item.call_id !== 'string' || !item.call_id.trim() ||
        seen.has(item.call_id) || typeof item.name !== 'string' || !item.name ||
        !tools?.some(t => t.type === kind && t.name === item.name) || request.tool_choice === 'none' ||
        (request.tool_choice?.name && request.tool_choice.name !== item.name)) throw new Error('Invalid tool call')
    if (kind === 'function') validateArguments(item.arguments)
    else if (typeof item.input !== 'string') throw new Error('Invalid custom tool input')
    seen.add(item.call_id)
  }
  if (!seen.size && (request.tool_choice === 'required' || request.tool_choice?.name)) throw new Error('Missing tool call')
}

// Only release executable items from the validated terminal snapshot, never from partial deltas.
async function relayResponses(body, request, res, timer) {
  let sequence = 0
  const emit = event => res.write('event: ' + event.type + '\ndata: ' +
    JSON.stringify({ ...event, sequence_number: sequence++ }) + '\n\n')
  for await (const data of streamData(body, timer, () => res.write(': ping\n\n'))) {
    const event = JSON.parse(data)
    checkMetadata(event, request)
    if (event.response) checkMetadata(event.response, request)
    if (event.type === 'response.completed' || event.type === 'response.incomplete') {
      validateResponse(event.response, request)
      if (event.type !== 'response.' + event.response.status) throw new Error('Invalid status')
      for (const [output_index, item] of event.response.output.entries()) {
        if (['message', 'reasoning'].includes(item.type)) continue
        if (item.type === 'web_search_call') {
          emit({ type: 'response.output_item.done', output_index, item })
          continue
        }
        const field = item.type === 'function_call' ? 'arguments' : 'input'
        const prefix = 'response.' + item.type + '_' + field
        const ref = { output_index, item_id: item.id }
        emit({ type: 'response.output_item.added', output_index, item: { ...item, status: 'in_progress', [field]: '' } })
        emit({ type: prefix + '.delta', ...ref, delta: item[field] })
        emit({ type: prefix + '.done', ...ref, name: item.name, [field]: item[field] })
        emit({ type: 'response.output_item.done', output_index, item })
      }
      emit(event)
      return
    }
    if (event.type === 'response.failed' || event.type === 'error') throw new Error('Response failed')
    if (/^response\.(created|in_progress)$/.test(event.type) && !event.response?.output?.length ||
        /^response\.output_item\.(added|done)$/.test(event.type) && ['message', 'reasoning'].includes(event.item?.type) ||
        /^response\.(content_part|output_text|reasoning_summary_part|reasoning_summary_text|reasoning_text|refusal)\.(added|delta|done)$/.test(event.type)) {
      emit(event)
    }
  }
  throw new Error('Missing response terminator')
}

export async function openProvider(url, key, models, { port = 0, token = randomUUID(), effort } = {}) {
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
    const responses = req.url === '/v1/responses'
    if (req.method !== 'POST' || (!responses && req.url !== '/v1/chat/completions')) return fail(404, 'Unknown endpoint')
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
      let body = Buffer.concat(chunks, size)
      chunks.length = 0
      let request
      try {
        request = JSON.parse(body)
      } catch {
        return fail(400, 'Invalid JSON')
      }
      if (responses) {
        if (!(typeof request?.input === 'string' || Array.isArray(request?.input)) || request.background) {
          return fail(400, 'Expected foreground Responses input')
        }
      } else if (!Array.isArray(request?.messages) || !request.messages.length ||
          (request.n != null && request.n !== 1)) return fail(400, 'Expected messages and a single completion')
      const model = models.find(m => m.id === request.model)
      const level = effort ?? (responses ? request.reasoning?.effort : request.reasoning_effort)
      if (!model || (level != null && !model.efforts.includes(level))) {
        return fail(400, 'Unknown model or unsupported thinking level')
      }
      if (effort) {
        if (responses) request.reasoning = { ...request.reasoning, effort }
        else request.reasoning_effort = effort
        body = JSON.stringify(request)
      }
      delete request.messages
      delete request.input
      timer = setTimeout(() => abort.abort(), idleTimeout)
      const response = await fetch(url + (responses ? '/responses' : '/chat/completions'), {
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
        const retry = response.headers.get('retry-after')
        if ([429, 503].includes(response.status) && /^[1-9]\d{0,8}$/.test(retry)) {
          if (response.status === 429) throw new RateLimit(retry)
          res.setHeader('Retry-After', retry)
          return fail(response.status, `Model endpoint returned HTTP ${response.status}. Retry after ${retry} seconds.`)
        }
        return fail(response.status, 'Model endpoint returned HTTP ' + response.status)
      }
      if (request.stream) {
        res.setHeader('Content-Type', 'text/event-stream')
        if (responses) await relayResponses(response.body, request, res, timer)
        else await relayStream(response.body, request, data => res.write('data: ' + data + '\n\n'), timer,
          () => res.write(': ping\n\n'))
        res.end()
      } else {
        const reply = await readJSON(responseChunks(response.body, maxBytes, timer))
        if (responses) {
          validateResponse(reply, request)
          return json(200, reply)
        }
        checkMetadata(reply, request)
        const [choice] = reply.choices
        if (reply.choices.length !== 1 || choice.message.function_call) throw new Error('Invalid choice')
        validateCalls(choice.message.tool_calls ?? [], choice.finish_reason, request)
        json(200, reply)
      }
    } catch (error) {
      if (error instanceof ContextOverflow || error instanceof RateLimit) {
        const limited = error instanceof RateLimit
        const detail = limited ? { code: 'rate_limit_exceeded', message: error.message } : contextError
        if (!res.headersSent) {
          if (error.retry) res.setHeader('Retry-After', error.retry)
          return json(limited ? 429 : 400, { error: detail })
        }
        const event = responses ? { type: 'response.failed', response: { status: 'failed', error: detail } } : { error: detail }
        return res.end((responses ? 'event: response.failed\n' : '') + 'data: ' + JSON.stringify(event) + '\n\n')
      }
      if (error.cause?.code === 'ECONNREFUSED') return fail(503, 'Model endpoint unavailable. Check the local backend.')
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
