import { record } from './recording.mjs'

const levels = new Set(['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
const reasons = new Set(['context_length_exceeded', 'rate_limit_exceeded', 'idle_timeout', 'connection_refused',
  'thinking_runaway', 'unverified_delivery', 'output_limit', 'truncated_stream', 'invalid_or_interrupted_response', 'circuit_open', 'previous_response_not_found'])

function modelName(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._ /:-]{0,95}$/.test(value) ? value : null
}

function thinking(value, responses, reported = false) {
  const reasoning = !reported && typeof value.reasoning === 'string' ? value.reasoning : value.reasoning?.effort
  const level = (responses ? reasoning ?? value.reasoning_effort : value.reasoning_effort ?? reasoning) ??
    (reported ? value.thinking_level : undefined)
  return levels.has(level) ? level : null
}

function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

function length(text) {
  return typeof text === 'string' ? text.length : 0
}

function chatLength(choice) {
  const delta = choice?.delta ?? choice?.message
  if (!delta) return 0
  let n = length(delta.content) + length(delta.reasoning) + length(delta.refusal) + length(delta.reasoning_content)
  if (Array.isArray(delta.tool_calls)) for (const call of delta.tool_calls) n += length(call?.function?.arguments)
  return n
}

function responseLength(output) {
  let n = 0
  if (Array.isArray(output)) for (const item of output) {
    n += length(item?.arguments) + length(item?.input)
    if (Array.isArray(item?.content)) for (const part of item.content) n += length(part?.text) + length(part?.refusal)
    if (Array.isArray(item?.summary)) for (const part of item.summary) n += length(part?.text)
  }
  return n
}

function snapshot(row, elapsed) {
  const { start, chars, stream, ...item } = row
  const output = item.outputTokens ?? Math.ceil(chars / 4)
  const ms = elapsed - item.ttftMs
  return {
    ...item, durationMs: Math.round(elapsed), ttftMs: item.ttftMs == null ? null : Math.round(item.ttftMs),
    estimatedOutput: item.outputTokens === null && chars ? output : null,
    tokensPerSecond: stream && item.ttftMs !== null && ms >= 1 && output > 1
      ? Math.round((output - 1) * 10000 / ms) / 10 : null,
  }
}

export function createMonitor() {
  const active = new Map()
  const recent = []
  const clients = new Map()
  const totals = { success: 0, errors: 0, cancelled: 0, inputTokens: 0, outputTokens: 0, estimatedInput: 0, estimatedOutput: 0 }
  const recording = { enabled: process.env.GEMINI_WEB_RECORD === '1', saved: 0, skipped: 0 }
  let next = 0
  let timer

  function metrics() {
    const now = performance.now()
    const sessions = []
    for (const row of active.values()) {
      sessions.push(snapshot(row, now - row.start))
      if (sessions.length === 64) break
    }
    return JSON.stringify({ ...totals, active: active.size, sessions, recent, recording })
  }

  // Only open dashboards incur push work. Coalesce bursts and keep one pending update per slow reader.
  function changed() {
    if (!clients.size || timer) return
    timer = setTimeout(() => {
      timer = undefined
      if (!clients.size) return
      const data = 'data: ' + metrics() + '\n\n'
      for (const res of clients.keys()) {
        if (res.writableNeedDrain) clients.set(res, data)
        else res.write(data)
      }
    }, 250).unref()
  }

  function route(req, res) {
    if (req.method !== 'GET' || req.url !== '/v1/metrics') return false
    res.setHeader('Cache-Control', 'no-store')
    if (req.headers.accept === 'text/event-stream') {
      if (clients.size >= 8) {
        res.writeHead(503).end()
        return true
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      clients.set(res, null)
      res.once('close', () => clients.delete(res))
      res.on('drain', () => {
        const pending = clients.get(res)
        if (pending) {
          clients.set(res, null)
          res.write(pending)
        }
      })
      res.write('data: ' + metrics() + '\n\n')
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(metrics())
    }
    return true
  }

  function start(completion, model) {
    const { request, body, responses } = completion
    const stream = !!request.stream
    const estimatedInput = Math.ceil(Buffer.byteLength(body) / 4)
    const protocol = responses ? 'responses' : 'chat'
    const row = {
      id: ++next, start: performance.now(), protocol, stream, status: 'active', fallback: false,
      requestedModel: modelName(request.model), requestedThinking: thinking(request, responses),
      reportedModel: null, providerModel: null, reportedThinking: null, ttftMs: null,
      contextWindow: count(model?.contextWindow), inputTokens: null, outputTokens: null,
      estimatedInput, chars: 0,
    }
    const capture = recording.enabled && !completion.noRecord && record(body, protocol, stream, recording)
    function retry(nextBody) {
      row.reportedModel = row.providerModel = row.reportedThinking = null
      row.inputTokens = row.outputTokens = row.ttftMs = null
      row.chars = 0
      row.estimatedInput = nextBody == null ? estimatedInput : Math.ceil(Buffer.byteLength(nextBody) / 4)
      if (capture) capture.reset(nextBody)
      changed()
    }

    active.set(row.id, row)
    changed()
    return {
      first() {
        if (row.ttftMs === null) row.ttftMs = performance.now() - row.start
        changed()
      },
      observe(frame, metadataOnly) {
        if (!frame || typeof frame !== 'object') return
        if (metadataOnly) {
          row.providerModel = modelName(frame.provider_model) ?? row.providerModel
          changed()
          return
        }
        if (capture) capture.observe(frame)
        const reply = responses && stream ? frame.response : frame
        if (reply) {
          const usage = reply.usage
          if (usage) {
            const input = count(responses ? usage.input_tokens : usage.prompt_tokens)
            if (input !== null) {
              row.inputTokens = input
              row.estimatedInput = null
            }
            row.outputTokens = count(responses ? usage.output_tokens : usage.completion_tokens) ?? row.outputTokens
          }
          row.reportedModel = modelName(reply.model) ?? row.reportedModel
          row.providerModel = modelName(reply.provider_model) ?? row.providerModel
          row.reportedThinking = thinking(reply, responses, true) ?? row.reportedThinking
        }
        if (row.outputTokens === null) {
          if (!responses) row.chars += chatLength(frame.choices?.[0])
          else if (!stream || frame.type === 'response.completed' || frame.type === 'response.incomplete') {
            // Terminal snapshots repeat earlier deltas and may include additional buffered tools.
            row.chars = responseLength(reply?.output) || row.chars
          } else row.chars += length(frame.delta)
        }
        changed()
      },
      retry,
      fallback(nextBody) {
        row.fallback = true
        row.contextWindow = null
        retry(nextBody)
      },
      end(status, reason) {
        if (!active.delete(row.id)) return
        row.status = status
        if (status === 'error') row.reason = reasons.has(reason) || (typeof reason === 'string' && /^HTTP [45]\d\d$/.test(reason)) ? reason : 'upstream_error'
        const item = snapshot(row, performance.now() - row.start)
        totals[status === 'error' ? 'errors' : status]++
        for (const key of ['inputTokens', 'outputTokens', 'estimatedInput', 'estimatedOutput']) totals[key] += item[key] ?? 0
        recent.unshift(item)
        if (recent.length > 32) recent.pop()
        changed()
        if (capture) return capture.end(status, row.fallback).then(changed)
      },
    }
  }
  return { route, start }
}
