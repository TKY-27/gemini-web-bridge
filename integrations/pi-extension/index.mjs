import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { piModels, provider } from '../catalog.mjs'

export default pi => {
  const file = join(homedir(), '.gemini-web-bridge', 'config.json')
  if (!existsSync(file)) return
  const { port, token, models } = JSON.parse(readFileSync(file, 'utf8'))
  pi.registerProvider(provider, {
    name: 'Gemini Web', api: 'openai-completions',
    baseUrl: 'http://127.0.0.1:' + port + '/v1',
    apiKey: token, authHeader: true, models: piModels(models),
  })
}
