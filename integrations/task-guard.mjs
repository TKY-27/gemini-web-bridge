export function thoughtLimits() {
  function limit(name, fallback) {
    const key = 'GEMINI_WEB_TASK_MAX_THOUGHT_' + name
    const value = process.env[key] ?? String(fallback)
    if (!/^(0|[1-9]\d*)$/.test(value) || Number(value) > 2147483647) throw new Error('Invalid ' + key)
    return Number(value)
  }
  return { steps: limit('STEPS', 22), chars: limit('CHARS', 2400), ms: limit('MS', 0) }
}

export class ThinkingRunaway extends Error {
  constructor(thoughtChars, thoughtSteps, elapsedMs) {
    super('Task reasoning exceeded the pre-answer limit. Compact older tool results before retrying.')
    this.detail = { code: 'thinking_runaway', message: this.message, status: 502,
      retryable: true, thoughtChars, thoughtSteps, elapsedMs }
  }
}

// Count nonblank lines across arbitrary SSE fragmentation. Keep no reasoning text.
export function thinkingGuard(request, limits, attempt) {
  if (!request.model.endsWith('-task') || !request.tools?.length || request.tool_choice === 'none') return
  const start = performance.now()
  let chars = 0
  let steps = 0
  let inLine = false
  let stopped = false
  let timer
  const failure = () => new ThinkingRunaway(chars, steps, Math.round(performance.now() - start))
  function stop() {
    stopped = true
    clearTimeout(timer)
  }
  function count(text) {
    if (stopped || !text || typeof text !== 'string') return
    for (const char of text) {
      chars++
      if (char === '\n' || char === '\r') inLine = false
      else if (!inLine && char.trim()) {
        inLine = true
        steps++
      }
    }
    if ((limits.steps && steps > limits.steps) || (limits.chars && chars > limits.chars)) throw failure()
    if (limits.ms && request.stream && !timer) {
      const remaining = limits.ms - (performance.now() - start)
      if (remaining <= 0) throw failure()
      timer = setTimeout(() => attempt.abort(failure()), remaining)
    }
  }
  function summary(item) {
    for (const part of item.summary?.length ? item.summary : item.content ?? []) {
      inLine = false
      count(part.text)
    }
  }
  return {
    stop,
    chat(delta) {
      if (delta?.tool_calls?.length || delta?.refusal) return stop()
      count(delta?.reasoning_content || delta?.reasoning)
      if (typeof delta?.content === 'string' && delta.content.trim()) stop()
    },
    response(event) {
      if (stopped) return
      if (event.type === 'response.reasoning_summary_text.delta' || event.type === 'response.reasoning_text.delta') {
        count(event.delta)
      } else if (event.type === 'response.output_item.added' || event.type === 'response.output_item.done') {
        const item = event.item
        if (item.type === 'reasoning') {
          if (!chars) summary(item)
        } else if (item.type !== 'message' || item.content?.some(part => part.text?.trim() || part.refusal)) stop()
      } else if ((event.type === 'response.output_text.delta' || event.type === 'response.refusal.delta') && event.delta?.trim()) {
        stop()
      }
    },
    snapshot(output) {
      // A terminal snapshot repeats the deltas. Buffered backends may send only the snapshot.
      if (stopped || output.some(item => !['reasoning', 'message'].includes(item.type))) return
      chars = steps = 0
      for (const item of output) {
        if (item.type !== 'reasoning') break
        summary(item)
      }
    },
  }
}
