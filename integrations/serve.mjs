import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { catalog, gatewayStatus, isChat, localDefault, localURL } from './catalog.mjs'
import { openProvider } from './provider.mjs'

const file = join(homedir(), '.gemini-web-bridge', 'config.json')
const { url, port, token, models, contextLimit } = JSON.parse(readFileSync(file, 'utf8'))
if (!Number.isInteger(port) || port < 1 || port > 65535 || !token || !models?.length) {
  throw new Error('Invalid bridge configuration. Run make connect.')
}
const base = 'http://127.0.0.1:' + port + '/v1'

function indexModelsById(entries) {
  // JSON omits unset limits, while discovery returns them as undefined.
  const byId = new Map()
  for (const model of entries) {
    const { contextWindow, maxTokens } = model
    byId.set(model.id, { ...model, contextWindow, maxTokens })
  }
  return byId
}

const registered = indexModelsById(models)

async function diagnose() {
  const status = await gatewayStatus(base, token)
  if (status) {
    const { active, waiting, lastIssue } = status
    if (active != null) console.log('Active requests (including waiting): ' + active)
    console.log('Requests waiting for a rate limit reset: ' + waiting)
    if (lastIssue) console.log('Last gateway issue:', lastIssue.at, lastIssue.model, lastIssue.reason,
      lastIssue.retryAt ? 'retry at ' + lastIssue.retryAt : '')
  } else console.warn('Gateway diagnostics unavailable. Refresh the gateway installation.')
  const gateway = await catalog(base, token, null)
  const backend = await catalog(localURL(url), undefined, contextLimit ?? null)
  const running = indexModelsById(gateway.models)
  const available = indexModelsById(backend.models.filter(m => isChat(m.id)))
  for (const id of new Set([...registered.keys(), ...running.keys(), ...available.keys()])) {
    const expected = registered.get(id)
    if (!isDeepStrictEqual(running.get(id), expected) || !isDeepStrictEqual(available.get(id), expected)) {
      console.error('Registration out of date: ' + id)
      process.exitCode = 1
    }
  }
  if (process.exitCode) console.error('Repeat installation with the same context settings and restart your client.')
  else console.log('Backend, saved catalog and gateway agree on ' + models.length + ' chat models.')
}

async function waitForGateway() {
  for (let i = 0; i < 20; i++) {
    const gateway = await catalog(base, token, null, 1000).catch(() => null)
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
  const gateway = await openProvider(localURL(url), undefined, models, { port, token, updating })
  console.log('Gemini Web Bridge listening on ' + gateway.base)
}

const mode = process.argv[2]
if (mode === '--doctor') await diagnose()
else if (mode === '--check') await waitForGateway()
else if (!mode) await startGateway()
else throw new Error('Usage: node integrations/serve.mjs [--check|--doctor]')
