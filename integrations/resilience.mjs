import { localURL } from './catalog.mjs'

export function settings(primaryKey, token) {
  const {
    GEMINI_WEB_IDLE_TIMEOUT_MS: timeout = '600000',
    GEMINI_WEB_FALLBACK: enabled,
    GEMINI_WEB_FALLBACK_BASE_URL: base,
    GEMINI_WEB_FALLBACK_MODEL: model,
    GEMINI_WEB_FALLBACK_API_KEY: key,
  } = process.env
  if (!/^[1-9]\d*$/.test(timeout) || Number(timeout) > 2147483647) {
    throw new Error('Invalid GEMINI_WEB_IDLE_TIMEOUT_MS')
  }
  const idleTimeout = Number(timeout)
  if (enabled !== '1') return { idleTimeout }
  let url
  try {
    url = new URL(base)
    if (url.username || url.password || url.search || url.hash || /[?#]/.test(base)) throw new Error()
    if (url.protocol !== 'https:' || !key) localURL(base)
  } catch {
    throw new Error('Fallback requires a loopback URL or HTTPS with a dedicated API key, without URL credentials, query or fragment.')
  }
  if (!model || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(model) ||
      (key && (key === primaryKey || key === token || !/^[!-~]+$/.test(key)))) {
    throw new Error('Invalid fallback model or non-dedicated API key')
  }
  return { idleTimeout, fallback: { url: url.href.replace(/\/$/, ''), key, model } }
}

export class EndpointError extends Error {
  constructor(reason, status, message, retry) {
    super(message)
    this.reason = reason
    this.status = status
    this.retry = retry
  }
}

export class Unavailable extends EndpointError {}

// Each catalog entry has its own failure streak. Ignore old in-flight results after a trip.
export function createBreaker() {
  const states = new WeakMap()
  return model => {
    let state = states.get(model)
    if (!state) {
      state = { failures: 0, until: 0 }
      states.set(model, state)
    }
    const probe = state.until > 0
    const remaining = state.until - performance.now()
    if (remaining > 0) {
      const retry = Number.isFinite(remaining) ? Math.ceil(remaining / 1000) : 1
      throw new Unavailable('circuit_open', 503, 'Model endpoint temporarily unavailable.', String(retry))
    }
    if (probe) state.until = Infinity
    return outcome => {
      if (states.get(model) !== state) return
      if (outcome === 'cancelled') {
        if (probe) state.until = performance.now()
      } else if (outcome === 'success') {
        state.failures = state.until = 0
      } else if (++state.failures >= 3) {
        states.set(model, { failures: 3, until: performance.now() + 30000 })
      }
    }
  }
}
