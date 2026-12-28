import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { catalog, piModels, provider } from '../catalog.mjs'
import { registerOffload } from './offload.mjs'

export default async pi => {
  const file = join(homedir(), '.gemini-web-bridge', 'config.json')
  if (!existsSync(file)) return
  const { port, token, models } = JSON.parse(readFileSync(file, 'utf8'))
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !token) throw new Error('Invalid bridge configuration.')
  const baseUrl = 'http://127.0.0.1:' + port + '/v1'
  let lastKnown = piModels(models)
  async function refreshModels() {
    // Keep Pi usable offline or while the local gateway restarts.
    const live = await catalog(baseUrl, token, null, 2000, 'no-cache')
      .catch(() => catalog(baseUrl, token, null, 500, 'only-if-cached'))
      .catch(() => null)
    if (live?.models.length) lastKnown = piModels(live.models)
    return lastKnown
  }

  registerOffload(pi, baseUrl)
  pi.registerProvider(provider, {
    name: 'Gemini Web', api: 'openai-completions', baseUrl,
    apiKey: token, authHeader: true, models: await refreshModels(), refreshModels,
  })
}
