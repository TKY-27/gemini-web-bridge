import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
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
class OutputLimit extends Error {}
class TruncatedStream extends Error {}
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
  if (finish === 'length' && calls.length) throw new OutputLimit('Incomplete response')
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
      return finish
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
    else write(data, choice?.delta)
  }
  throw new TruncatedStream('Missing stream terminator')
}

function isAllowedTool(item, request, kind) {
  if (typeof item.name !== 'string' || !item.name) return false
  const choice = request.tool_choice
  if (choice?.type && choice.type !== kind) return false
  if (choice?.name && choice.name !== item.name) return false
  const tools = item.namespace
    ? request.tools?.find(tool => tool.type === 'namespace' && tool.name === item.namespace)?.tools
    : request.tools
  return tools?.some(tool => tool.type === kind && tool.name === item.name)
}

function validateResponse(reply, request) {
  checkMetadata(reply, request)
  if (!['completed', 'incomplete'].includes(reply.status) || !Array.isArray(reply.output)) {
    throw new Error('Invalid response')
  }
  const seen = new Set()
  let searched = false
  for (const item of reply.output) {
    if (['message', 'reasoning'].includes(item.type)) continue
    if (request.tool_choice === 'none' || (item.status != null && item.status !== 'completed')) {
      throw new Error('Unexpected or incomplete tool call')
    }
    if (item.type === 'web_search_call' && request.tools?.some(t => t.type === 'web_search') &&
        (!request.tool_choice?.type || request.tool_choice.type === 'web_search')) {
      searched = true
      continue
    }
    if (reply.status !== 'completed' || typeof item.call_id !== 'string' ||
        !item.call_id.trim() || seen.has(item.call_id)) {
      throw new Error('Invalid tool call')
    }
    if (item.type === 'function_call' && isAllowedTool(item, request, 'function')) {
      validateArguments(item.arguments)
    } else if (item.type === 'custom_tool_call' && isAllowedTool(item, request, 'custom')) {
      if (typeof item.input !== 'string') throw new Error('Invalid custom tool input')
    } else {
      throw new Error('Invalid tool call')
    }
    seen.add(item.call_id)
  }
  if (!seen.size && !searched && (request.tool_choice === 'required' || request.tool_choice?.type)) throw new Error('Missing tool call')
}

function canStreamBeforeCompletion(event) {
  if (event.type === 'response.created' || event.type === 'response.in_progress') {
    return !event.response?.output?.length
  }
  if (event.type === 'response.output_item.added' || event.type === 'response.output_item.done') {
    return ['message', 'reasoning'].includes(event.item?.type)
  }
  return /^response\.(content_part|output_text|reasoning_summary_part|reasoning_summary_text|reasoning_text|refusal)\.(added|delta|done)$/.test(event.type)
}

function emitValidatedTools(output, emit) {
  for (const [output_index, item] of output.entries()) {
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
      emitValidatedTools(event.response.output, emit)
      emit(event)
      return
    }
    if (event.type === 'response.failed' || event.type === 'error') throw new Error('Response failed')
    if (canStreamBeforeCompletion(event)) emit(event)
  }
  throw new TruncatedStream('Missing response terminator')
}

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
}

function fail(res, status, message) {
  if (!res.headersSent) return json(res, status, { error: { message } })
  if (res.req.url === '/v1/chat/completions') {
    res.end('data: ' + JSON.stringify({ error: { status, message } }) + '\n\n')
  } else {
    res.destroy()
  }
}

async function readCompletionRequest(req, res, models, effort) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > maxBytes) return fail(res, 413, 'Request too large')
    chunks.push(chunk)
  }
  let body = Buffer.concat(chunks, size)
  let request
  try {
    request = JSON.parse(body)
  } catch {
    return fail(res, 400, 'Invalid JSON')
  }
  const responses = req.url === '/v1/responses'
  if (responses) {
    if (!(typeof request?.input === 'string' || Array.isArray(request?.input)) || request.background) {
      return fail(res, 400, 'Expected foreground Responses input')
    }
  } else {
    const hasMessages = Array.isArray(request?.messages) && request.messages.length > 0
    if (!hasMessages || (request.n != null && request.n !== 1)) {
      return fail(res, 400, 'Expected messages and a single completion')
    }
  }
  const model = models.find(m => m.id === request.model)
  const level = effort ?? (responses ? request.reasoning?.effort : request.reasoning_effort)
  if (!model || (level != null && !model.efforts.includes(level))) {
    return fail(res, 400, 'Unknown model or unsupported thinking level')
  }
  if (effort) {
    if (responses) request.reasoning = { ...request.reasoning, effort }
    else request.reasoning_effort = effort
    body = JSON.stringify(request)
  }
  // Keep the wire body for retries, but release duplicate prompt data.
  delete request.messages
  delete request.input
  const budget = Math.min(Number(req.headers['x-gwb-wait']) || 0, 7200)
  return { body, request, responses, budget, sentData: false }
}

async function handleHttpError(response, res, modelId, report) {
  if ([400, 413, 422].includes(response.status)) {
    const detail = await readJSON(responseChunks(response.body, 64 * 1024)).catch(() => null)
    if (isContextError(detail?.error)) throw new ContextOverflow(contextError.message, { cause: response.status })
  } else {
    await response.body?.cancel()
  }
  const retry = response.headers.get('retry-after')
  if ([429, 503].includes(response.status) && /^[1-9]\d{0,8}$/.test(retry)) {
    if (response.status === 429) throw new RateLimit(retry)
    report('HTTP 503', modelId, new Date(Date.now() + Number(retry) * 1000).toISOString())
    if (!res.headersSent) res.setHeader('Retry-After', retry)
    return fail(res, response.status, `Model endpoint returned HTTP ${response.status}. Retry after ${retry} seconds.`)
  }
  report('HTTP ' + response.status, modelId)
  return fail(res, response.status, 'Model endpoint returned HTTP ' + response.status)
}

async function relayChat(body, completion, res, timer) {
  let pendingRole
  function write(data, delta) {
    // Gemini-Web2API may send an empty role before a cooldown. Hold it until real output.
    if (completion.budget > 0 && !completion.sentData && delta?.role === 'assistant' && !delta.content &&
        Object.keys(delta).every(key => key === 'role' || key === 'content')) {
      pendingRole = data
      return
    }
    if (pendingRole) res.write('data: ' + pendingRole + '\n\n')
    pendingRole = undefined
    completion.sentData = true
    res.write('data: ' + data + '\n\n')
  }
  return relayStream(body, completion.request, write, timer, () => res.write(': ping\n\n'))
}

function canRetryCooldown(error, completion) {
  if (!(error instanceof RateLimit) || !error.retry) return false
  if (completion.responses || !completion.request.stream || completion.sentData) return false
  return Number(error.retry) <= completion.budget
}

export async function openProvider(url, key, models, { port = 0, token = randomUUID(), effort, updating } = {}) {
  let lastIssue
  let active = 0
  let waiting = 0
  const report = (reason, model, retryAt) => {
    lastIssue = { at: new Date().toISOString(), reason, model, retryAt }
    console.error('[bridge]', lastIssue.at, model, reason, retryAt ?? '')
  }

  async function forward(completion, res, abort) {
    const { request, body, responses } = completion
    const timer = setTimeout(() => abort.abort(), idleTimeout)
    try {
      const response = await fetch(url + (responses ? '/responses' : '/chat/completions'), {
        method: 'POST', body, redirect: 'error', signal: abort.signal,
        headers: { 'Content-Type': 'application/json', ...(key && { Authorization: 'Bearer ' + key }) },
      })
      if (!response.ok) return await handleHttpError(response, res, request.model, report)

      if (request.stream) {
        if (!res.headersSent) res.setHeader('Content-Type', 'text/event-stream')
        if (responses) {
          await relayResponses(response.body, request, res, timer)
        } else {
          const finish = await relayChat(response.body, completion, res, timer)
          if (finish === 'length') report('output_limit', request.model)
        }
        return res.end()
      }

      const reply = await readJSON(responseChunks(response.body, maxBytes, timer))
      if (responses) {
        validateResponse(reply, request)
      } else {
        checkMetadata(reply, request)
        const [choice] = reply.choices
        if (reply.choices.length !== 1 || choice.message.function_call) throw new Error('Invalid choice')
        if (choice.finish_reason === 'length') report('output_limit', request.model)
        validateCalls(choice.message.tool_calls ?? [], choice.finish_reason, request)
      }
      json(res, 200, reply)
    } finally {
      clearTimeout(timer)
    }
  }

  async function waitForCooldown(seconds, modelId, res, signal) {
    const ms = Number(seconds) * 1000
    report('cooldown', modelId, new Date(Date.now() + ms).toISOString())
    if (!res.headersSent) res.setHeader('Content-Type', 'text/event-stream')
    const ping = () => res.write(': ping\n\n')
    ping()
    const heartbeat = setInterval(ping, 15000)
    waiting++
    try {
      await delay(ms, undefined, { signal })
    } finally {
      clearInterval(heartbeat)
      waiting--
    }
  }

  function handleCompletionError(error, res, completion, signal) {
    if (res.destroyed) return
    const modelId = completion?.request.model
    if (error instanceof ContextOverflow || error instanceof RateLimit) {
      const limited = error instanceof RateLimit
      const detail = limited ? { code: 'rate_limit_exceeded', message: error.message } : contextError
      report(detail.code, modelId, error.retry && new Date(Date.now() + Number(error.retry) * 1000).toISOString())
      if (!res.headersSent) {
        if (error.retry) res.setHeader('Retry-After', error.retry)
        return json(res, limited ? 429 : error.cause ?? 400, { error: detail })
      }
      const responses = completion.responses
      const event = responses ? { type: 'response.failed', response: { status: 'failed', error: detail } } : { error: detail }
      return res.end((responses ? 'event: response.failed\n' : '') + 'data: ' + JSON.stringify(event) + '\n\n')
    }
    if (signal.aborted) {
      report('idle_timeout', modelId)
      return fail(res, 504, 'Model endpoint timed out.')
    }
    if (error.cause?.code === 'ECONNREFUSED') {
      report('connection_refused', modelId)
      return fail(res, 503, 'Model endpoint unavailable. Check the local backend.')
    }
    if (error instanceof OutputLimit) {
      report('output_limit', modelId)
      return fail(res, 502, 'Tool call exceeded the output limit. Split the operation into smaller steps.')
    }
    report(error instanceof TruncatedStream ? 'truncated_stream' : 'invalid_or_interrupted_response', modelId)
    fail(res, 502, 'Model endpoint failed or returned an invalid completion')
  }

  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer ' + token) return fail(res, 401, 'Unauthorized')
    if (req.method === 'GET' && req.url.startsWith('/v1/models?client_version=')) return json(res, 200, { models: [] })
    if (req.method === 'GET' && req.url === '/v1/models') {
      const data = models.map(model => ({
        object: 'model',
        id: model.id,
        display_name: model.name,
        thinking_levels: model.efforts,
        input_modalities: model.input,
        context_window: model.contextWindow,
        max_tokens: model.maxTokens,
      }))
      return json(res, 200, { object: 'list', data })
    }
    if (req.method === 'GET' && req.url === '/v1/diagnostics') {
      return json(res, 200, { active, waiting, lastIssue })
    }
    if (req.method !== 'POST' || !['/v1/responses', '/v1/chat/completions'].includes(req.url)) {
      return fail(res, 404, 'Unknown endpoint')
    }
    if (updating?.()) return fail(res, 503, 'Gateway update in progress. Retry shortly.')
    active++
    const abort = new AbortController()
    res.once('close', () => {
      active--
      abort.abort()
    })

    let completion
    try {
      completion = await readCompletionRequest(req, res, models, effort)
      if (!completion) return
      try {
        await forward(completion, res, abort)
      } catch (error) {
        if (!canRetryCooldown(error, completion)) throw error
        await waitForCooldown(error.retry, completion.request.model, res, abort.signal)
        await forward(completion, res, abort)
      }
    } catch (error) {
      handleCompletionError(error, res, completion, abort.signal)
    } finally {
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
