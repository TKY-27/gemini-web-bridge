#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { clientCommand } from './client.mjs'
import { openProvider } from './provider.mjs'
import { catalog, dshModels, localDefault, localURL, piModels, provider } from './catalog.mjs'

const defaultModel = 'gemini-auto'
const usage = `Defaults: ${localDefault} (override with GEMINI_WEB_BASE_URL), ${defaultModel}
node integrations/gemini-web.mjs setup | models
node integrations/gemini-web.mjs pi  [--model ID] [--thinking LEVEL] [-- PI_ARGS...]
node integrations/gemini-web.mjs dsh [--model ID] [--thinking LEVEL] [--profile headless|web] [-- DSH_ARGS...]
node integrations/gemini-web.mjs hermes [--model ID] [--thinking LEVEL] [-- HERMES_ARGS...]`

function printCatalog(client, url, models, unavailable, selected) {
  if (client === 'setup') console.log(`Model service: ${url}\nID\tName\tThinking levels\tContext\tMax output`)
  for (const m of models) {
    const fields = [m.id, m.name, m.efforts.join(',') || '—']
    if (client === 'setup') fields.push(m.contextWindow ?? 'client default', m.maxTokens ?? 'client default')
    console.log(fields.join('\t'))
  }
  if (client === 'setup') {
    if (unavailable.size) console.log(`No available account at this endpoint: ${[...unavailable].join(', ')}`)
    const flag = selected ? '' : ' --model ID'
    console.log(selected ? `Default: ${defaultModel}` : 'Replace ID with a model listed above.')
    for (const command of ['pi', 'dsh --profile web', 'hermes']) {
      console.log(`node integrations/gemini-web.mjs ${command}${flag}`)
    }
  }
}

async function main([client, ...args]) {
  if (!client || client === '--help') return console.log(usage)
  const separator = args.indexOf('--')
  const extra = separator < 0 ? [] : args.splice(separator).slice(1)
  const { values: { model, thinking, profile } } = parseArgs({ args, options: {
    model: { type: 'string' }, thinking: { type: 'string' }, profile: { type: 'string' },
  } })
  const discovery = client === 'setup' || client === 'models'
  if (discovery) {
    if (args.length || extra.length) throw new Error(usage)
  } else if (!['pi', 'dsh', 'hermes'].includes(client)) {
    throw new Error(usage)
  }
  if (profile !== undefined && (client !== 'dsh' || !['headless', 'web'].includes(profile))) {
    throw new Error(usage)
  }

  const { GEMINI_WEB_BASE_URL: base, GEMINI_WEB_API_KEY: key } = process.env
  if (key && !base) throw new Error('Set GEMINI_WEB_BASE_URL explicitly when using GEMINI_WEB_API_KEY.')
  const url = localURL(base ?? localDefault)
  const { models, unavailable, excluded } = await catalog(url, key)
  const id = model ?? defaultModel
  if (!discovery && unavailable.has(id)) {
    throw new Error(`${id}: no available account in the local model service. Browser sign-in is separate.`)
  }
  if (excluded.size && (!models.length || (!discovery && excluded.has(id)))) {
    throw new Error(`GEMINI_WEB_CONTEXT_LIMIT leaves no input space for ${[...excluded].join(', ')}.`)
  }
  if (!models.length) throw new Error('No text models available. Check access in your local model service.')
  const selected = models.find(m => m.id === id)
  if (discovery) return printCatalog(client, url, models, unavailable, selected)
  if (!selected) throw new Error('Unknown model. Run node integrations/gemini-web.mjs setup and choose an available ID with --model.')
  if (thinking !== undefined && !selected.efforts.includes(thinking)) {
    throw new Error('Unsupported thinking level. Available: ' + (selected.efforts.join(', ') || 'none'))
  }

  const dir = mkdtempSync(join(tmpdir(), 'gemini-web-'))
  let gateway
  try {
    gateway = await openProvider(url, key, models)
    const env = { ...process.env }
    delete env.GEMINI_WEB_API_KEY
    let command
    if (client === 'pi') {
      const file = join(dir, 'provider.mjs')
      const config = { name: 'Gemini Web', api: 'openai-completions', baseUrl: gateway.base,
        apiKey: '$GWB_RUN_TOKEN', authHeader: true, models: piModels(models) }
      const extension = `export default pi => { pi.registerProvider(${JSON.stringify(provider)}, ${JSON.stringify(config)}) }\n`
      writeFileSync(file, extension, { mode: 0o600 })
      command = ['--extension', file, '--model', provider + '/' + selected.id]
      if (thinking) command.push('--thinking', thinking)
    } else if (client === 'hermes') {
      // Hermes checks the environment on first launch and can reuse a running gateway.
      env.OPENAI_BASE_URL = gateway.base
      env.OPENAI_API_KEY = gateway.token
      command = ['chat', '--cli', '--provider', 'custom', '--base-url', gateway.base,
        '--api-key', gateway.token, '--model', selected.id]
      if (thinking) command.push('--reasoning', thinking === 'off' ? 'none' : thinking)
    } else {
      const file = join(dir, 'profile.yml')
      const route = { displayName: 'Gemini Web', api: 'openai-completions', baseURL: gateway.base,
        apiKeyEnv: 'GWB_RUN_TOKEN', models: dshModels(models) }
      writeFileSync(file, JSON.stringify([
        { id: 'llm-pi-ai', config: { providers: { [provider]: route } } },
        { id: 'agent-default-model', config: { provider, model: selected.id, reasoningEffort: thinking } },
      ]), { mode: 0o600 })
      command = ['--profile', profile ?? 'headless', '--patch', file]
    }
    if (client !== 'hermes') env.GWB_RUN_TOKEN = gateway.token
    const [executable, ...prefix] = clientCommand(client)
    const child = spawn(executable, [...prefix, ...command, ...extra], { stdio: 'inherit', env })
    for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => child.kill(signal))
    const [code, signal] = await once(child, 'exit').catch(error => {
      if (error.code === 'ENOENT') throw new Error(`Install ${client} and make sure it is on PATH.`)
      throw error
    })
    process.exitCode = code ?? (signal === 'SIGINT' ? 130 : 1)
  } finally {
    gateway?.close()
    rmSync(dir, { recursive: true })
  }
}

main(process.argv.slice(2)).catch(error => {
  console.error(error.message, error.cause?.code ?? '')
  process.exitCode = 1
})
