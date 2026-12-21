import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { catalog, isChat, localURL } from './catalog.mjs'
import { openProvider } from './provider.mjs'

const file = join(homedir(), '.gemini-web-bridge', 'config.json')
const { url, port, token, models, contextLimit } = JSON.parse(readFileSync(file, 'utf8'))
if (!Number.isInteger(port) || port < 1 || port > 65535 || !token || !models?.length) {
  throw new Error('Invalid bridge configuration. Run make connect.')
}
if (process.argv[2] === '--doctor') {
  const base = 'http://127.0.0.1:' + port + '/v1'
  const index = entries => new Map(entries.map(m => [m.id, {
    ...m, contextWindow: m.contextWindow, maxTokens: m.maxTokens,
  }]))
  const gateway = await catalog(base, token, null)
  const backend = await catalog(localURL(url), undefined, contextLimit ?? null)
  const running = index(gateway.models)
  const available = index(backend.models.filter(m => isChat(m.id)))
  const registered = index(models)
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
  const endpoint = 'http://127.0.0.1:' + port + '/v1/models'
  for (let i = 0; i < 20; i++) {
    const response = await fetch(endpoint, {
      headers: { Authorization: 'Bearer ' + token }, redirect: 'error', signal: AbortSignal.timeout(1000),
    }).catch(() => null)
    if (response?.ok && (await response.json()).data?.length === models.length) process.exit(0)
    await delay(250)
  }
  throw new Error('Gateway did not start. Check the service and local port ' + port)
} else if (process.argv[2]) {
  throw new Error('Usage: node integrations/serve.mjs [--check|--doctor]')
} else {
  const gateway = await openProvider(localURL(url), undefined, models, { port, token })
  console.log('Gemini Web Bridge listening on ' + gateway.base)
}
