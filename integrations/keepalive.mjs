#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { catalog, localDefault, localURL } from './catalog.mjs'

export const DEFAULT_CDP = '127.0.0.1:9222'
export const DEFAULT_KEEPALIVE_TIMEOUT = 120

export class KeepaliveError extends Error {
  constructor(message, code) {
    super(message)
    this.code = code
  }
}

const keepaliveUsage = `Keep the local Gemini Web account session signed in from a dedicated Chrome CDP profile.
node integrations/keepalive.mjs [--cdp HOST:PORT] [--timeout SECONDS] [--adopt] [--json]
node integrations/keepalive.mjs install [--cdp HOST:PORT] [--timeout SECONDS] [--wait|--no-wait] [--json]
node integrations/keepalive.mjs uninstall [--json]

Run without a subcommand to re-import configured accounts once when none are available.
install sets up the dedicated Chrome and periodic keepalive user services, then opens the
dedicated Chrome window for sign-in and waits for it when running in a terminal.`

export function resolveBackendUrls() {
  const bridgeConfigFile = join(homedir(), '.gemini-web-bridge', 'config.json')
  let bridgeConfig = null
  try {
    if (existsSync(bridgeConfigFile)) {
      bridgeConfig = JSON.parse(readFileSync(bridgeConfigFile, 'utf8'))
    }
  } catch {}
  const { GEMINI_WEB_BASE_URL: envBase, GEMINI_WEB_API_KEY: envKey } = process.env
  if (envKey && !envBase) throw new Error('Set GEMINI_WEB_BASE_URL explicitly when using GEMINI_WEB_API_KEY.')
  const v1Url = localURL(envBase ?? bridgeConfig?.url ?? localDefault)
  const origin = new URL('/', v1Url).origin
  const parsed = new URL(origin)
  const isLoopback = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)
  return { v1Url, origin, isLoopback, isSecure: isLoopback || parsed.protocol === 'https:', envKey, bridgeConfig }
}

export async function hotRefreshInstalledBridge(bridgeConfig) {
  const port = bridgeConfig?.port
  const token = bridgeConfig?.token
  if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof token !== 'string' || !token) return null
  try {
    const res = await fetch(`http://127.0.0.1:${port}/v1/models/refresh`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    })
    if (!res.ok) return null
    const data = await res.json()
    return Array.isArray(data?.models) ? data.models : null
  } catch {
    return null
  }
}

export async function fetchBackendAuthSnapshot({ origin, v1Url, isLoopback, envKey }) {
  let readyz = null
  try {
    const res = await fetch(`${origin}/readyz`, { redirect: 'error', signal: AbortSignal.timeout(4000) })
    if (res.ok) readyz = await res.json()
  } catch {}

  let accounts = []
  let accountsKnown = false
  let adminLocked = false
  if (isLoopback) {
    try {
      const res = await fetch(`${origin}/api/accounts`, {
        headers: { Origin: origin },
        redirect: 'error',
        signal: AbortSignal.timeout(4000),
      })
      if (res.status === 401 || res.status === 403) adminLocked = true
      else if (res.ok) {
        const data = await res.json()
        if (Array.isArray(data?.accounts)) {
          accounts = data.accounts.map(a => ({
            id: a.account_id,
            email: a.email || null,
            state: a.state || 'unknown',
            tier: a.tier || null,
            enabled: a.enabled !== false,
            source: a.source || null,
            modelCount: Array.isArray(a.models) ? a.models.length : 0,
            lastError: a.last_error || null,
          }))
          accountsKnown = true
        }
      }
    } catch {}
  }

  let models = null
  try {
    const cat = await catalog(v1Url, envKey)
    models = cat.models.map(m => m.id)
  } catch {}

  const totalAccounts = Number.isInteger(readyz?.accounts) ? readyz.accounts : accounts.length
  const availableAccounts = Number.isInteger(readyz?.available)
    ? readyz.available
    : accounts.filter(a => a.enabled && ['available', 'ready'].includes(a.state)).length
  const countsKnown = Number.isInteger(readyz?.accounts) && Number.isInteger(readyz?.available)
  let sessionMode = 'unknown'
  if (availableAccounts > 0) sessionMode = 'authenticated'
  else if (accountsKnown || countsKnown) sessionMode = totalAccounts > 0 ? 'auth_required' : 'guest'

  return {
    backendOrigin: origin,
    version: readyz?.version ?? null,
    online: Boolean(readyz || accountsKnown || adminLocked || models),
    sessionMode,
    visionUploadsReady: sessionMode === 'authenticated',
    totalAccounts,
    availableAccounts,
    accountsKnown,
    adminLocked,
    accounts,
    models: models ?? [],
  }
}

export function validateKeepaliveTimeout(value, fallback = DEFAULT_KEEPALIVE_TIMEOUT) {
  const timeoutSec = value == null ? fallback : Number(value)
  if (!Number.isFinite(timeoutSec) || timeoutSec < 1 || timeoutSec > 3600) {
    throw new Error('--timeout must be between 1 and 3600 seconds')
  }
  return timeoutSec
}

const normalizedId = value => String(value || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')

function matchesTarget(target, account) {
  const email = String(target.email || '').toLowerCase()
  const candidate = String(account?.email || '')
  return (target.email && candidate.toLowerCase() === email) || target.id === normalizedId(candidate)
}

export async function discoverBrowserAccounts(ctx, cdp) {
  const discoverRes = await fetch(`${ctx.origin}/api/accounts/import/browser/discover`, {
    method: 'POST',
    headers: { Origin: ctx.origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ address: cdp }),
    redirect: 'error',
    signal: AbortSignal.timeout(60_000),
  })
  const discoverBody = await discoverRes.json().catch(() => ({}))
  if (!discoverRes.ok) {
    const message = discoverBody?.error?.message || `Browser discovery failed (HTTP ${discoverRes.status})`
    const signedOut = [400, 409, 422].includes(discoverRes.status) ||
      /cookie|sapisid|sign[ -]?in|sign[ -]?out|login|no .*account|session|会话|登录/i.test(message)
    if (signedOut) throw new KeepaliveError(message, 'not_signed_in')
    throw new Error(message)
  }
  return {
    token: discoverBody?.token,
    accounts: Array.isArray(discoverBody?.accounts) ? discoverBody.accounts : [],
  }
}

export async function probeBrowserSignIn(ctx, cdp = DEFAULT_CDP) {
  const snapshot = await fetchBackendAuthSnapshot(ctx)
  if (!snapshot.online) throw new Error(`Backend unavailable at ${ctx.origin}. Check the local model service.`)
  if (snapshot.adminLocked) {
    throw new Error('Account access denied. Disable backend admin authentication or re-import through the admin console.')
  }
  const targets = snapshot.accounts.filter(account => account.enabled)
  const adopt = snapshot.accounts.length === 0
  if (targets.length === 0 && !adopt) return { signedIn: false, snapshot }
  let accounts
  try {
    ({ accounts } = await discoverBrowserAccounts(ctx, cdp))
  } catch (error) {
    if (error instanceof KeepaliveError && error.code === 'not_signed_in') {
      return { signedIn: false, snapshot, error: error.message }
    }
    throw error
  }
  const matched = adopt ? accounts : accounts.filter(account => targets.some(target => matchesTarget(target, account)))
  return {
    signedIn: matched.some(account => String(account?.email || '').trim()),
    snapshot,
  }
}

export async function runKeepalive(ctx, options = {}) {
  const cdp = (options.cdp ?? DEFAULT_CDP).trim()
  if (!cdp) throw new Error('--cdp must not be empty')
  const timeoutSec = validateKeepaliveTimeout(options.timeout)

  const before = await fetchBackendAuthSnapshot(ctx)
  if (!before.online) throw new Error(`Backend unavailable at ${ctx.origin}. Check the local model service.`)
  if (before.availableAccounts > 0) {
    return { ok: true, action: 'none', snapshot: before }
  }
  if (before.adminLocked) {
    throw new Error('Account access denied. Disable backend admin authentication or re-import through the admin console.')
  }
  const targets = before.accounts.filter(account => account.enabled)
  const adopt = Boolean(options.adopt) && before.accounts.length === 0
  if (targets.length === 0 && !adopt) {
    return { ok: true, action: 'none', snapshot: before }
  }

  const { token, accounts: discoveredAccounts } = await discoverBrowserAccounts(ctx, cdp)
  const selected = []
  const seen = new Set()
  const select = match => {
    const email = String(match?.email || '').trim()
    if (!email || seen.has(email.toLowerCase())) return
    seen.add(email.toLowerCase())
    selected.push({ email, auth_user: match.auth_user ?? 0 })
  }
  if (adopt) {
    for (const match of discoveredAccounts) select(match)
  } else {
    for (const target of targets) {
      select(discoveredAccounts.find(account => matchesTarget(target, account)))
    }
  }
  if (selected.length === 0) {
    throw new KeepaliveError(
      `No configured account is signed in to Gemini in the browser at ${cdp}.`,
      'not_signed_in',
    )
  }

  const importRes = await fetch(`${ctx.origin}/api/accounts/import/browser`, {
    method: 'POST',
    headers: { Origin: ctx.origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ token, accounts: selected }),
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  })
  const importBody = await importRes.json().catch(() => ({}))
  if (!importRes.ok) {
    throw new Error(importBody?.error?.message || `Browser import failed (HTTP ${importRes.status})`)
  }
  const taskId = importBody?.task?.id
  if (!taskId) throw new Error('Browser import did not return a task ID.')
  let task = importBody.task
  const deadline = Date.now() + timeoutSec * 1000
  while (task.state === 'running') {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutSec}s waiting for the browser import task.`)
    }
    await delay(1000)
    const tasksRes = await fetch(`${ctx.origin}/api/accounts/tasks`, {
      headers: { Origin: ctx.origin },
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    })
    if (!tasksRes.ok) throw new Error(`Could not read import task status (HTTP ${tasksRes.status}).`)
    const tasksBody = await tasksRes.json().catch(() => ({}))
    task = (tasksBody?.tasks ?? []).find(item => item.id === taskId)
    if (!task) throw new Error('Import task disappeared before completion.')
  }
  if (task.state !== 'done') {
    const reasons = (task.items ?? [])
      .filter(item => item.state === 'failed' && item.error)
      .map(item => `${item.label}: ${item.error}`)
    const detail = reasons.length ? `: ${reasons.join('; ')}` : ''
    throw new Error(`Account import failed (${task.state})${detail}`)
  }

  const after = await fetchBackendAuthSnapshot(ctx)
  if (after.availableAccounts === 0) {
    const errors = after.accounts
      .filter(account => account.enabled && account.lastError)
      .map(account => `${account.email || account.id}: ${account.lastError}`)
    throw new Error(`Import finished, but no account became available${errors.length ? `: ${errors.join('; ')}` : ''}.`)
  }
  const refreshedModels = await hotRefreshInstalledBridge(ctx.bridgeConfig)
  return {
    ok: true,
    action: 'reimported',
    imported: selected.map(account => account.email),
    refreshedModels,
    snapshot: after,
  }
}

export function formatKeepaliveResult(result) {
  if (result.action !== 'reimported') return []
  const lines = [
    `Re-imported ${result.imported.length} account(s); ${result.snapshot.availableAccounts}/${result.snapshot.totalAccounts} active.`,
  ]
  if (result.refreshedModels) lines.push('Installed Bridge gateway hot-refreshed.')
  return lines
}

export async function handleKeepaliveCommand(args, ctx = resolveBackendUrls()) {
  let command = 'run'
  let flagArgs = args
  if (args[0] && !args[0].startsWith('-')) {
    command = args[0]
    flagArgs = args.slice(1)
  }
  if (!['run', 'install', 'uninstall'].includes(command)) throw new Error(keepaliveUsage)

  const { values, positionals } = parseArgs({
    args: flagArgs,
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      json: { type: 'boolean' },
      cdp: { type: 'string' },
      timeout: { type: 'string' },
      adopt: { type: 'boolean' },
      wait: { type: 'boolean' },
      'no-wait': { type: 'boolean' },
    },
  })
  if (values.help) {
    console.log(keepaliveUsage)
    return
  }
  if (positionals.length) throw new Error(keepaliveUsage)
  if (command === 'run') {
    const result = await runKeepalive(ctx, {
      cdp: values.cdp,
      timeout: validateKeepaliveTimeout(values.timeout),
      adopt: values.adopt,
    })
    if (values.json) console.log(JSON.stringify(result, null, 2))
    else for (const line of formatKeepaliveResult(result)) console.log(line)
    return
  }

  const sessionService = await import('./session-service.mjs')
  if (command === 'install') {
    const result = await sessionService.installSessionServices({
      ctx,
      cdp: values.cdp,
      timeout: validateKeepaliveTimeout(values.timeout, 300),
      json: Boolean(values.json),
      wait: values['no-wait'] ? false : values.wait ? true : null,
    })
    if (values.json) console.log(JSON.stringify(result, null, 2))
    return
  }
  const result = await sessionService.uninstallSessionServices({ ctx })
  if (values.json) console.log(JSON.stringify(result, null, 2))
  else if (result.removed) console.log('Browser session services removed.')
  else console.log('No managed browser session services installed.')
}

if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
  handleKeepaliveCommand(process.argv.slice(2)).catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}
