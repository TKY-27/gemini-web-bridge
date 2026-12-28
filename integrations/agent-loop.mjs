import { hash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { encodeToolResult, summarizeToolResultText } from './agent-media.mjs'
import { readSSE, streamEnd } from './stream.mjs'

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']'
  const keys = Object.keys(value).sort()
  return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}'
}

function sha256(text) {
  return hash('sha256', text)
}

function countLiveImagesInMessages(messages) {
  let count = 0
  for (const msg of messages) {
    if (Array.isArray(msg?.content)) {
      for (const part of msg.content) {
        if (part?.type === 'image_url' || part?.type === 'file') count++
      }
    }
  }
  return count
}

function stripMessageInlineMedia(msg) {
  if (!Array.isArray(msg?.content)) return msg
  const textParts = []
  let omittedImages = 0
  let omittedFiles = 0
  for (const part of msg.content) {
    if (part?.type === 'text' && part.text) textParts.push(part.text)
    else if (part?.type === 'image_url') omittedImages++
    else if (part?.type === 'file') omittedFiles++
  }
  const notes = []
  if (omittedImages) notes.push(`${omittedImages} inline image(s) omitted`)
  if (omittedFiles) notes.push(`${omittedFiles} inline file(s) omitted`)
  const combined = [textParts.join('\n'), notes.length ? `[${notes.join('; ')}]` : ''].filter(Boolean).join('\n')
  return { ...msg, content: combined || '[attachment omitted]' }
}

// Rebuilds older messages when context or attachment budgets are exceeded, and guarantees
// the resulting history fits within maxBytes even for short conversations with large attachments.
export function compactAgentHistory(messages, {
  keepRecentMessages = 6,
  maxOldTextChars = 2000,
  maxBytes = 14 * 1024 * 1024,
} = {}) {
  let firstUserIndex = -1
  for (let i = 0; i < messages.length; i++) {
    if (messages[i]?.role === 'user') {
      firstUserIndex = i
      break
    }
  }
  const cutoff = Math.max(firstUserIndex + 1, messages.length - keepRecentMessages)
  let next = messages.map((msg, idx) => {
    if (idx >= cutoff || msg.role === 'system' || msg.role === 'developer' || idx === firstUserIndex) {
      return msg
    }
    if (Array.isArray(msg.content)) {
      const stripped = stripMessageInlineMedia(msg)
      let summary = stripped.content
      if (summary.length > maxOldTextChars) {
        summary = summary.slice(0, maxOldTextChars) + `\n...[compacted ${summary.length - maxOldTextChars} chars]`
      }
      return { ...msg, content: summary.replace('inline image(s) omitted', 'earlier inline image(s) compacted') }
    }
    if (typeof msg.content === 'string' && msg.content.length > maxOldTextChars && msg.role === 'tool') {
      const head = msg.content.slice(0, Math.floor(maxOldTextChars * 0.7))
      const tail = msg.content.slice(-Math.floor(maxOldTextChars * 0.3))
      const omitted = msg.content.length - head.length - tail.length
      return { ...msg, content: `${head}\n...[compacted ${omitted} chars]...\n${tail}` }
    }
    return msg
  })

  // Hard byte-ceiling pass: if recent messages still push serialized JSON past maxBytes,
  // strip inline binary attachments from oldest to newest until under budget.
  if (Buffer.byteLength(JSON.stringify(next)) > maxBytes) {
    next = [...next]
    for (let i = 0; i < next.length && Buffer.byteLength(JSON.stringify(next)) > maxBytes; i++) {
      if (Array.isArray(next[i]?.content)) {
        next[i] = stripMessageInlineMedia(next[i])
      }
    }
  }
  return next
}

class StreamModelError extends Error {
  constructor(status, code, message, retryAfter, detail) {
    super(message)
    this.status = status
    this.code = code
    this.retryAfter = retryAfter
    this.detail = detail
  }
}

async function streamChatTurn({ endpoint, token, body, waitSeconds, turnTimeoutMs, onDelta, onPing, signal }) {
  const attempt = new AbortController()
  const combined = signal ? AbortSignal.any([signal, attempt.signal]) : attempt.signal
  const timer = setTimeout(() => attempt.abort(new Error('Agent model turn idle timeout')), turnTimeoutMs)

  try {
    const headers = {
      'Content-Type': 'application/json',
      ...(token && { Authorization: 'Bearer ' + token }),
      ...(waitSeconds > 0 && { 'X-GWB-Wait': String(waitSeconds) }),
    }
    const response = await fetch(endpoint.replace(/\/$/, '') + '/chat/completions', {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      redirect: 'error',
      signal: combined,
    })

    if (!response.ok) {
      const retryHeader = response.headers.get('retry-after')
      const retryAfter = retryHeader && /^[1-9]\d{0,5}$/.test(retryHeader) ? Number(retryHeader) : null
      const raw = await response.text().catch(() => '')
      let parsed
      try { parsed = JSON.parse(raw) } catch {}
      const code = parsed?.error?.code ?? parsed?.error?.type ?? `http_${response.status}`
      const message = parsed?.error?.message ?? (`Model endpoint returned HTTP ${response.status}`)
      throw new StreamModelError(response.status, code, message, retryAfter, parsed?.error)
    }

    let content = ''
    let reasoning = ''
    let finishReason = null
    let usage = null
    const toolCalls = []

    const complete = await readSSE(response.body, timer, () => onPing?.(), data => {
      if (data === '[DONE]') return Promise.resolve(streamEnd)
      const chunk = JSON.parse(data)
      if (chunk.error) {
        const retryMatch = /Please try again in ([1-9]\d{0,5})s\./.exec(chunk.error.message ?? '')
        throw new StreamModelError(
          chunk.error.status ?? (chunk.error.code === 'rate_limit_exceeded' ? 429 : 400),
          chunk.error.code ?? 'stream_error',
          chunk.error.message ?? 'Upstream stream error',
          retryMatch ? Number(retryMatch[1]) : null,
          chunk.error,
        )
      }
      if (chunk.usage) usage = chunk.usage
      const choice = chunk.choices?.[0]
      if (!choice) return
      const delta = choice.delta ?? {}
      const thoughtDelta = delta.reasoning_content ?? (typeof delta.reasoning === 'string' ? delta.reasoning : '')
      if (thoughtDelta) {
        reasoning += thoughtDelta
        onDelta?.({ type: 'thinking_delta', delta: thoughtDelta })
      }
      if (typeof delta.content === 'string' && delta.content) {
        content += delta.content
        onDelta?.({ type: 'text_delta', delta: delta.content })
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const part of delta.tool_calls) {
          const idx = part.index ?? 0
          while (toolCalls.length <= idx) {
            toolCalls.push({ id: '', type: 'function', function: { name: '', arguments: '' } })
          }
          const slot = toolCalls[idx]
          if (part.id) slot.id = part.id
          if (part.type) slot.type = part.type
          if (part.function?.name && !slot.function.name) slot.function.name = part.function.name
          if (typeof part.function?.arguments === 'string') slot.function.arguments += part.function.arguments
        }
      }
      if (choice.finish_reason) finishReason = choice.finish_reason
    })

    if (!complete) {
      throw new StreamModelError(502, 'truncated_stream', 'Model stream ended before [DONE]', null)
    }

    const valid = toolCalls.length ? finishReason === 'tool_calls' : finishReason === 'stop' && content.trim()
    if (!valid && finishReason !== 'length') {
      throw new StreamModelError(422, 'invalid_completion', 'Expected a final answer or a complete tool call.', null)
    }
    return { content, reasoning, toolCalls, finishReason, usage }
  } catch (error) {
    if (attempt.signal.aborted && !signal?.aborted) {
      throw new StreamModelError(504, 'idle_timeout', 'Model endpoint timed out during agent turn', null)
    }
    throw error
  } finally {
    clearTimeout(timer)
    attempt.abort()
  }
}

async function executeTurnToolCalls(calls, registry, signal, onEvent) {
  // Execute read-only calls concurrently inside contiguous batches, and mutating calls sequentially,
  // while preserving exact call order in returned results (critical for Gemini-Web2API history hashing).
  const results = new Array(calls.length)
  let i = 0
  while (i < calls.length) {
    signal?.throwIfAborted()
    const toolMeta = registry.get(calls[i].function.name)
    if (toolMeta?.readOnly) {
      const batch = []
      while (i < calls.length && registry.get(calls[i].function.name)?.readOnly) {
        const index = i++
        const call = calls[index]
        onEvent?.({ type: 'tool_call', index, call })
        batch.push(
          registry.execute({ id: call.id, name: call.function.name, args: call.function.arguments }, { signal })
            .then(result => {
              results[index] = result
              onEvent?.({ type: 'tool_result', index, call, result })
            }),
        )
      }
      await Promise.all(batch)
    } else {
      const index = i++
      const call = calls[index]
      onEvent?.({ type: 'tool_call', index, call })
      const result = await registry.execute(
        { id: call.id, name: call.function.name, args: call.function.arguments },
        { signal },
      )
      results[index] = result
      onEvent?.({ type: 'tool_result', index, call, result })
    }
  }
  return results
}

export async function runAgentLoop({
  endpoint,
  token,
  model,
  modelInfo = null,
  thinking,
  systemPrompt = '',
  messages: initialMessages = [],
  registry,
  maxSteps = 25,
  maxImagesInHistory = 6,
  maxHistoryBytes = 14 * 1024 * 1024,
  waitSeconds = 900,
  maxRetryWaitSeconds = 120,
  turnTimeoutMs = 600_000,
  mediaOptions = {},
  onEvent = null,
  signal = null,
} = {}) {
  if (!endpoint || typeof endpoint !== 'string') throw new Error('runAgentLoop requires an endpoint URL')
  if (!model || typeof model !== 'string') throw new Error('runAgentLoop requires a model ID')
  if (!registry) throw new Error('runAgentLoop requires a ToolRegistry')

  let messages = [...initialMessages]
  if (systemPrompt && !messages.some(m => m.role === 'system' || m.role === 'developer')) {
    messages.unshift({ role: 'system', content: systemPrompt })
  }
  if (!messages.length) throw new Error('runAgentLoop requires at least one message')

  const usageTotals = { promptTokens: 0, completionTokens: 0, totalTokens: 0 }
  const executedCalls = []
  let inlineMediaAllowed = mediaOptions.allowInlineMedia !== false
  let streakKey = ''
  let streakCount = 0
  let errorStreakCount = 0

  try {
    for (let step = 1; step <= maxSteps; step++) {
      signal?.throwIfAborted()

      // Checkpoint compaction when live inline attachments or serialized history approach limits.
      const serializedSize = Buffer.byteLength(JSON.stringify(messages))
      if (countLiveImagesInMessages(messages) > maxImagesInHistory || serializedSize > maxHistoryBytes) {
        const compacted = compactAgentHistory(messages, { maxBytes: maxHistoryBytes })
        if (compacted !== messages) {
          messages = compacted
          onEvent?.({ type: 'compaction', step, reason: 'media_or_size_threshold' })
        }
      }

      const tools = registry.definitions('chat')
      const buildBody = () => ({
        model,
        messages,
        stream: true,
        stream_options: { include_usage: true },
        ...(thinking && { reasoning_effort: thinking }),
        ...(tools.length > 0 && { tools }),
      })

      onEvent?.({ type: 'turn_start', step, maxSteps })

      let turn
      let compactedThisTurn = false
      let mediaDowngradedThisTurn = false
      let transientRetried = false
      let rateLimitRetries = 0

      for (;;) {
        signal?.throwIfAborted()
        try {
          turn = await streamChatTurn({
            endpoint,
            token,
            body: buildBody(),
            waitSeconds,
            turnTimeoutMs,
            onDelta: event => onEvent?.({ ...event, step }),
            onPing: () => onEvent?.({ type: 'ping', step }),
            signal,
          })
          break
        } catch (error) {
          if (signal?.aborted) throw error
          if (['thinking_runaway', 'unverified_delivery', 'invalid_completion'].includes(error.code)) throw error
          const isOverflow = ['context_length_exceeded', 'context_window_exceeded'].includes(error.code)
          if (isOverflow && !compactedThisTurn && messages.length > 2) {
            compactedThisTurn = true
            messages = compactAgentHistory(messages, { keepRecentMessages: 4, maxOldTextChars: 1000, maxBytes: maxHistoryBytes })
            onEvent?.({ type: 'compaction', step, reason: 'context_length_exceeded' })
            continue
          }
          // Signed-out guest Gemini Web sessions cannot upload binary attachments and fail with 503/400.
          // Automatically downgrade inline attachments to text metadata so the workflow continues cleanly.
          if (!mediaDowngradedThisTurn && [400, 415, 422, 503].includes(error.status) && countLiveImagesInMessages(messages) > 0) {
            mediaDowngradedThisTurn = true
            inlineMediaAllowed = false
            messages = messages.map(stripMessageInlineMedia)
            onEvent?.({ type: 'retry', step, reason: 'media_upload_fallback', delaySeconds: 0 })
            continue
          }
          const canWait = (error.status === 429 || error.status === 503) &&
            error.retryAfter != null && error.retryAfter <= maxRetryWaitSeconds && rateLimitRetries < 2
          if (canWait) {
            rateLimitRetries++
            onEvent?.({ type: 'retry', step, reason: error.code, delaySeconds: error.retryAfter })
            await delay(error.retryAfter * 1000, undefined, signal ? { signal } : undefined)
            continue
          }
          const isTransient = [502, 503, 504].includes(error.status)
          if (isTransient && !transientRetried) {
            transientRetried = true
            onEvent?.({ type: 'retry', step, reason: error.code, delaySeconds: 1 })
            await delay(1000, undefined, signal ? { signal } : undefined)
            continue
          }
          throw error
        }
      }

      if (turn.usage) {
        usageTotals.promptTokens += turn.usage.prompt_tokens ?? 0
        usageTotals.completionTokens += turn.usage.completion_tokens ?? 0
        usageTotals.totalTokens += turn.usage.total_tokens ?? 0
      }

      onEvent?.({
        type: 'turn_end',
        step,
        finishReason: turn.finishReason,
        toolCallCount: turn.toolCalls.length,
        usage: turn.usage,
      })

      if (turn.finishReason !== 'tool_calls') {
        const assistantMessage = { role: 'assistant', content: turn.content }
        messages.push(assistantMessage)
        const outcome = {
          status: turn.finishReason === 'length' ? 'output_limit' : 'completed',
          text: turn.content,
          reasoning: turn.reasoning,
          steps: step,
          toolCalls: executedCalls,
          usage: usageTotals,
          messages,
        }
        onEvent?.({ type: 'done', ...outcome })
        return outcome
      }

      const assistantMessage = {
        role: 'assistant',
        content: turn.content || null,
        tool_calls: turn.toolCalls,
      }
      messages.push(assistantMessage)

      const results = await executeTurnToolCalls(turn.toolCalls, registry, signal, event => onEvent?.({ ...event, step }))

      // Fingerprint this turn's calls + results for loop/stagnation detection.
      const callFingerprint = sha256(turn.toolCalls.map((call, idx) => {
        let canonicalArgs = call.function.arguments
        try { canonicalArgs = canonicalJson(JSON.parse(call.function.arguments)) } catch {}
        return `${call.function.name}:${canonicalArgs}:${sha256(summarizeToolResultText(results[idx], 8192))}`
      }).join('|'))

      const allErrored = results.every(r => r.isError)
      if (callFingerprint === streakKey) {
        streakCount++
        if (allErrored) errorStreakCount++
      } else {
        streakKey = callFingerprint
        streakCount = 1
        errorStreakCount = allErrored ? 1 : 0
      }

      for (let idx = 0; idx < turn.toolCalls.length; idx++) {
        const call = turn.toolCalls[idx]
        let result = results[idx]
        executedCalls.push({
          step,
          id: call.id,
          name: call.function.name,
          isError: result.isError,
        })
        if (streakCount >= 3 && idx === turn.toolCalls.length - 1) {
          result = {
            isError: result.isError,
            content: [
              ...result.content,
              {
                type: 'text',
                text: '\n[System notice: You have executed the exact same tool call(s) 3 times in a row and received identical output. Do NOT repeat the same call again—adjust your approach or provide your final answer.]',
              },
            ],
          }
        }
        const encoded = encodeToolResult(result, {
          api: 'chat',
          callId: call.id,
          model: modelInfo,
          ...mediaOptions,
          allowInlineMedia: inlineMediaAllowed,
        })
        messages.push(encoded)
      }

      if (errorStreakCount >= 3) {
        const outcome = {
          status: 'stalled',
          text: turn.content || 'Agent stopped after repeating an identical failing tool call 3 times.',
          reasoning: turn.reasoning,
          steps: step,
          toolCalls: executedCalls,
          usage: usageTotals,
          messages,
        }
        onEvent?.({ type: 'done', ...outcome })
        return outcome
      }
    }
  } catch (error) {
    if (error && typeof error === 'object') error.messages = messages
    throw error
  }

  const outcome = {
    status: 'max_steps_exceeded',
    text: `Reached maximum agent step limit (${maxSteps}).`,
    reasoning: '',
    steps: maxSteps,
    toolCalls: executedCalls,
    usage: usageTotals,
    messages,
  }
  onEvent?.({ type: 'done', ...outcome })
  return outcome
}

export function createAgentSession(options) {
  let history = options.systemPrompt
    ? [{ role: 'system', content: options.systemPrompt }]
    : []

  return {
    get messages() {
      return [...history]
    },
    clear() {
      history = options.systemPrompt ? [{ role: 'system', content: options.systemPrompt }] : []
    },
    async send(userContent, turnOverrides = {}) {
      history.push({ role: 'user', content: userContent })
      try {
        const result = await runAgentLoop({
          ...options,
          ...turnOverrides,
          systemPrompt: '',
          messages: history,
        })
        history = result.messages
        return result
      } catch (error) {
        if (Array.isArray(error?.messages)) history = error.messages
        throw error
      }
    },
  }
}
