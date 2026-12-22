const levels = ['off', 'minimal', 'low', 'medium', 'high', 'max']
export const provider = 'gemini-web-local'
export const localDefault = process.platform === 'win32' ? 'http://127.0.0.1:8007/v1' : 'http://127.0.0.1:18007/v1'

export function isChat(id) {
  return /^gemini-(auto|default|(?:carbon|helium|neon)(?:-task)?)$/.test(id)
}

export function localURL(value) {
  const url = new URL(value)
  if (!['http:', 'https:'].includes(url.protocol) ||
      !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) ||
      url.username || url.password || url.search || url.hash) {
    throw new Error('Expected a loopback API URL without credentials, query or fragment')
  }
  return url.href.replace(/\/$/, '')
}

export async function gatewayStatus(base, token) {
  const response = await fetch(base + '/diagnostics', {
    headers: { Authorization: 'Bearer ' + token }, redirect: 'error', signal: AbortSignal.timeout(3000),
  }).catch(error => {
    throw new Error('Gateway unreachable at ' + base + '. Check the bridge service.', { cause: error.cause })
  })
  if (response.status === 401) throw new Error('Gateway rejected the saved token. Check the bridge service and config.json.')
  if (response.status === 404) return null
  if (!response.ok) throw new Error('Gateway diagnostics returned HTTP ' + response.status)
  return response.json()
}

export async function catalog(url, key, value = process.env.GEMINI_WEB_CONTEXT_LIMIT, timeout = 10000) {
  const limit = value == null ? undefined : Number(value)
  if (value != null && (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(limit))) {
    throw new Error('GEMINI_WEB_CONTEXT_LIMIT must be a positive integer in tokens.')
  }
  const response = await fetch(url + '/models', {
    headers: key ? { Authorization: 'Bearer ' + key } : {},
    signal: AbortSignal.timeout(timeout),
    redirect: 'error',
  }).catch(error => {
    throw new Error('Cannot reach the model catalog. Start your local model service or set GEMINI_WEB_BASE_URL. See integrations/README.md.', { cause: error })
  })
  if (!response.ok) throw new Error('Model discovery returned HTTP ' + response.status)
  const { data } = await response.json()
  if (!Array.isArray(data)) throw new Error('Invalid model catalog')
  const seen = new Set()
  const unavailable = new Set()
  const excluded = new Set()
  const models = []
  for (const raw of data) {
    const { id, display_name, available_account_count: count, thinking_levels = [], input_modalities = ['text'] } = raw
    const window = raw.context_window ?? raw.context_length ?? undefined
    const maxTokens = raw.max_tokens ?? raw.max_output_tokens ?? undefined
    const validId = typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(id) && !seen.has(id)
    const validName = display_name == null || (typeof display_name === 'string' && !/[\x00-\x1f\x7f]/.test(display_name))
    const validCount = count === undefined || (Number.isSafeInteger(count) && count >= 0)
    const validLimits = [window, maxTokens].every(n => n === undefined || (Number.isSafeInteger(n) && n > 0))
    if (!validId || !validName || !validCount || !validLimits ||
        !Array.isArray(thinking_levels) || !Array.isArray(input_modalities)) {
      throw new Error('Invalid or duplicate model entry')
    }
    seen.add(id)
    if (count === 0) {
      unavailable.add(id)
      continue
    }
    if (!input_modalities.includes('text')) continue
    const capped = limit !== undefined && (window === undefined || limit < window)
    if (capped && maxTokens !== undefined && limit <= maxTokens) {
      excluded.add(id)
      continue
    }
    models.push({
      id,
      name: display_name || id,
      contextWindow: capped ? limit : window,
      maxTokens,
      input: ['text', 'image'].filter(type => input_modalities.includes(type)),
      efforts: levels.filter(level => thinking_levels.includes(level)),
    })
  }
  return { models, unavailable, excluded }
}

export function piModels(models) {
  // Pi requires numeric capacities for --list-models and clamps output to the remaining context.
  return models.map(({ efforts, contextWindow = 128000, maxTokens = contextWindow, ...model }) => ({
    ...model, contextWindow, maxTokens, reasoning: efforts.some(level => level !== 'off'),
    thinkingLevelMap: Object.fromEntries(levels.map(level => [level, efforts.includes(level) ? level : null])),
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  }))
}

// DSH's idle watchdog ignores SSE comments during a cooldown.
export const dshDefaults = {
  headers: { 'X-GWB-Wait': '7200' },
  timeoutMs: 130 * 60_000, streamIdleTimeoutMs: 130 * 60_000,
  retryPolicy: { mode: 'normal', backoff: { initialDelayMs: 1500 } },
}

export function dshModels(models) {
  return models.map(({ efforts, ...model }) => ({
    ...model, reasoningEfforts: efforts.some(level => level !== 'off')
      ? Object.fromEntries(efforts.map(level => [level, level === 'off' ? null : level])) : false,
  }))
}
