import { readFileSync } from 'node:fs'
import font from './ui-font.mjs'
import page from './ui-page.mjs'
import style from './ui-style.mjs'

const assets = new Map([
  ['/', ['text/html', page]],
  ['/font.css', ['text/css', font]],
  ['/app.css', ['text/css', style]],
  ['/app.js', ['text/javascript', readFileSync(new URL('./ui-client.mjs', import.meta.url))]],
])
const headers = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; font-src data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
}

async function accountState(backend) {
  try {
    const response = await fetch(new URL('/readyz', backend), {
      signal: AbortSignal.timeout(1500), redirect: 'error',
    })
    const { accounts, available } = await response.json()
    if (!Number.isSafeInteger(accounts) || !Number.isSafeInteger(available)) return
    if (accounts === 0) return 'guest'
    return available > 0 ? 'ready' : 'unavailable'
  } catch {
    // Other local backends may only expose the OpenAI endpoints.
  }
}

export function createDashboard(base, backend, refresh, models, customSettings) {
  const { host, origin } = new URL(base)
  const backendUrl = new URL('/', backend).href
  return async function dashboard(req, res, active, waiting) {
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== origin)) {
      return res.writeHead(403).end()
    }
    if (req.url === '/ui/status') {
      if (req.headers['sec-fetch-site'] !== 'same-origin') return res.writeHead(403).end()
      const [current, account] = await Promise.all([refresh(true).catch(() => null), accountState(backend)])
      const list = (current ?? models).map(({ id, name, efforts }) => ({ id, name, efforts }))
      return res.writeHead(200, { ...headers, 'Content-Type': 'application/json' })
        .end(JSON.stringify({ backendUrl, customSettings, online: current !== null, account, models: list, active, waiting }))
    }
    const asset = assets.get(req.url)
    if (!asset) return res.writeHead(404).end()
    const [type, body] = asset
    res.writeHead(200, { ...headers, 'Content-Type': type + '; charset=utf-8' }).end(body)
  }
}
