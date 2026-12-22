import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { catalog, gatewayStatus, isChat, localURL } from './catalog.mjs'
import { openProvider } from './provider.mjs'

const file = join(homedir(), '.gemini-web-bridge', 'config.json')
const { url, port, token, models, contextLimit } = JSON.parse(readFileSync(file, 'utf8'))
if (!Number.isInteger(port) || port < 1 || port > 65535 || !token || !models?.length) {
  throw new Error('Invalid bridge configuration. Run make connect.')
}
const base = 'http://127.0.0.1:' + port + '/v1'
const index = entries => new Map(entries.map(m => [m.id, {
  ...m, contextWindow: m.contextWindow, maxTokens: m.maxTokens,
}]))
const registered = index(models)
if (process.argv[2] === '--doctor') {
  const status = await gatewayStatus(base, token)
  if (status) {
    const { waiting, lastIssue } = status
    console.log('Requests waiting for a rate limit reset: ' + waiting)
    if (lastIssue) console.log('Last gateway issue:', lastIssue.at, lastIssue.model, lastIssue.reason,
      lastIssue.retryAt ? 'retry at ' + lastIssue.retryAt : '')
  } else console.warn('Gateway diagnostics unavailable. Refresh the gateway installation.')
  const gateway = await catalog(base, token, null)
  const backend = await catalog(localURL(url), undefined, contextLimit ?? null)
  const running = index(gateway.models)
  const available = index(backend.models.filter(m => isChat(m.id)))
  for (const id of new Set([...registered.keys(), ...running.keys(), ...available.keys()])) {
    const expected = registered.get(id)
    if (!isDeepStrictEqual(running.get(id), expected) || !isDeepStrictEqual(available.get(id), expected)) {
      console.error('Registration out of date: ' + id)
      process.exitCode = 1
    }
  }
  if (process.exitCode) console.error('Repeat installation with the same context settings and restart your client.')
  else console.log('Backend, saved catalog and gateway agree on ' + models.length + ' chat models.')
} else if (process.argv[2] === '--check') {
  for (let i = 0; i < 20; i++) {
    const gateway = await catalog(base, token, null, 1000).catch(() => null)
    if (gateway && isDeepStrictEqual(index(gateway.models), registered)) process.exit(0)
    await delay(250)
  }
  throw new Error('Gateway unavailable or catalog mismatch. Check the service and local port ' + port)
} else if (process.argv[2]) {
  throw new Error('Usage: node integrations/serve.mjs [--check|--doctor]')
} else {
  const gateway = await openProvider(localURL(url), undefined, models, { port, token })
  console.log('Gemini Web Bridge listening on ' + gateway.base)
}
