import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { catalog, gatewayStatus, localDefault, localURL, outputLimit } from './catalog.mjs'
import { createDashboard } from './ui.mjs'
import { openProvider } from './provider.mjs'

const file = join(homedir(), '.gemini-web-bridge', 'config.json')
const { url, port, token, models, contextLimit } = JSON.parse(readFileSync(file, 'utf8'))
if (!Number.isInteger(port) || port < 1 || port > 65535 || !token || !models?.length) {
  throw new Error('Invalid bridge configuration. Run make connect.')
}
const base = 'http://127.0.0.1:' + port + '/v1'

// JSON omits unset limits, while discovery returns them as undefined.
for (const model of models) {
  model.contextWindow ??= undefined
  model.maxTokens = outputLimit(model)
}

function indexModelsById(entries) {
  return new Map(entries.map(model => [model.id, model]))
}
const registered = indexModelsById(models)

async function discover() {
  const result = await catalog(localURL(url), undefined, contextLimit ?? null)
  return result.models.filter(model => result.chatIds.has(model.id))
}

async function diagnose() {
  const status = await gatewayStatus(base, token)
  if (status) {
    const { active, waiting, lastIssue } = status
    if (active != null) console.log('Active requests (including waiting): ' + active)
    console.log('Requests waiting for a rate limit reset: ' + waiting)
    if (lastIssue) console.log('Last gateway issue:', lastIssue.at, lastIssue.model, lastIssue.reason,
      lastIssue.retryAt ? 'retry at ' + lastIssue.retryAt : '')
  } else console.warn('Gateway diagnostics unavailable. Refresh the gateway installation.')
  const gateway = await catalog(base, token, null, 10000, 'only-if-cached')
  const running = indexModelsById(gateway.models)
  const available = indexModelsById(await discover())
  for (const id of new Set([...registered.keys(), ...running.keys(), ...available.keys()])) {
    const expected = registered.get(id)
    if (!isDeepStrictEqual(running.get(id), expected) || !isDeepStrictEqual(available.get(id), expected)) {
      console.error('Registration out of date: ' + id)
      process.exitCode = 1
    }
  }
  if (process.exitCode) console.error('Run --refresh for the live gateway or repeat installation to update saved client registrations.')
  else console.log('Backend, saved catalog and gateway agree on ' + models.length + ' chat models.')
  try {
    const { inspectCindy } = await import('./cindy.mjs')
    const cindy = inspectCindy({ gatewayBase: base, backendUrl: url, expectedModels: gateway.models })
    for (const db of cindy) {
      if (db.error) {
        console.warn('Cindy DB inspection skipped (' + db.dbPath + '): ' + db.error)
        continue
      }
      for (const match of db.matches) {
        if (!match.issues.length) {
          console.log('Cindy provider OK: ' + match.provider.name + ' (' + match.provider.id + ')')
        } else {
          for (const issue of match.issues) console.warn('Cindy [' + issue.severity + ']: ' + issue.message)
        }
      }
    }
  } catch {}
}

async function waitForGateway() {
  for (let i = 0; i < 20; i++) {
    const gateway = await catalog(base, token, null, 1000, 'only-if-cached').catch(() => null)
    if (gateway && isDeepStrictEqual(indexModelsById(gateway.models), registered)) return
    await delay(250)
  }
  throw new Error('Gateway unavailable or catalog mismatch. Check the service and local port ' + port)
}

// Ignore a stale marker after the updater has exited.
function isSwitching(path) {
  if (!existsSync(path)) return false
  try {
    const pid = Number(readFileSync(path, 'utf8'))
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code !== 'ESRCH' && error.code !== 'ENOENT'
  }
}

async function startGateway() {
  const guard = join(homedir(), '.gemini-web-bridge/.update/switching')
  const backend = join(homedir(), '.gemini-web2api/bin/.update/switching')
  const updating = () => isSwitching(guard) || (url === localDefault && isSwitching(backend))
  let nextCheck = 0
  let pending
  async function replaceCatalog() {
    const next = await discover()
    if (updating()) throw new Error('Gateway update in progress')
    if (!next.length) return []
    const current = indexModelsById(models)
    for (const [i, model] of next.entries()) {
      // The provider keeps circuit breaker state by model identity.
      const previous = current.get(model.id)
      if (isDeepStrictEqual(previous, model)) next[i] = previous
    }
    models.splice(0, models.length, ...next)
    return next
  }
  function refresh(force = false) {
    if (!pending) {
      if (!force && (performance.now() < nextCheck || updating())) return
      const request = replaceCatalog().finally(() => {
        nextCheck = performance.now() + 60_000
        pending = undefined
      })
      // Background discovery can serve the previous list. Manual refresh must report failures.
      pending = { request, automatic: request.catch(() => {}) }
    }
    return force ? pending.request : pending.automatic
  }
  const backendUrl = localURL(url)
  const customSettings = backendUrl !== localDefault || contextLimit != null
  const dashboard = createDashboard(base, backendUrl, refresh, models, customSettings)
  const gateway = await openProvider(backendUrl, undefined, models, { port, token, updating, refresh, dashboard })
  console.log('Gemini Web Bridge listening on ' + gateway.base)
}

async function refreshGateway() {
  const response = await fetch(base + '/models/refresh', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token },
    redirect: 'error', signal: AbortSignal.timeout(12000),
  }).catch(() => { throw new Error('Cannot reach the gateway. Check the bridge service.') })
  if (response.status === 404) throw new Error('This gateway needs an update to support hot refresh.')
  if (!response.ok) throw new Error('Model refresh failed (HTTP ' + response.status + '). Check the backend and gateway.')
  const { models: ids } = await response.json()
  console.log('Live gateway models: ' + ids.join(', '))
}

const mode = process.argv[2]
if (mode === '--doctor') await diagnose()
else if (mode === '--check') await waitForGateway()
else if (mode === '--refresh') await refreshGateway()
else if (!mode) await startGateway()
else throw new Error('Usage: node integrations/serve.mjs [--check|--doctor|--refresh]')
