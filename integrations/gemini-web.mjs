#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { clientCommand } from './client.mjs'
import { openProvider } from './provider.mjs'
import { catalog, gatewayStatus, dshDefaults, dshModels, localDefault, localURL, piModels, provider } from './catalog.mjs'

const defaultModel = 'gemini-auto'
const pinnedClients = ['codex', 'opencode', 'vibe', 'aider']
const clients = ['pi', 'dsh', 'hermes', ...pinnedClients, 'exec']
const usage = `Defaults: ${localDefault} (override with GEMINI_WEB_BASE_URL), ${defaultModel}
node integrations/gemini-web.mjs setup | models
node integrations/gemini-web.mjs pi  [--model ID] [--thinking LEVEL] [-- PI_ARGS...]
node integrations/gemini-web.mjs dsh [--model ID] [--thinking LEVEL] [--profile headless|web] [-- DSH_ARGS...]
node integrations/gemini-web.mjs hermes [--model ID] [--thinking LEVEL] [-- HERMES_ARGS...]
node integrations/gemini-web.mjs ${pinnedClients.join('|')} [--model ID] [--thinking LEVEL] [-- CLIENT_ARGS...]
node integrations/gemini-web.mjs codex-profile [--model ID]
node integrations/gemini-web.mjs exec [--model ID] -- COMMAND [ARGS...]
node integrations/gemini-web.mjs agent [--model ID] [--thinking LEVEL] [--tools SUITES] [--policy MODE] [--sandbox MODE] [-p PROMPT]
node integrations/gemini-web.mjs mcp-serve [--tools SUITES] [--policy workspace-write|read-only|full-auto] [--sandbox MODE]
node integrations/gemini-web.mjs tools [list|check|trust|add] [--json]
node integrations/gemini-web.mjs auth [status|login|cookie|verify|keepalive] [--json]
node integrations/gemini-web.mjs keepalive [run|install|uninstall] [options]

keepalive run re-imports configured accounts from the dedicated Chrome CDP profile when none are available.
keepalive install/uninstall manage the dedicated Chrome and periodic keepalive user services.`

async function codexProfile(id) {
  const bridge = join(homedir(), '.gemini-web-bridge', 'config.json')
  let config
  try {
    config = JSON.parse(readFileSync(bridge, 'utf8'))
  } catch {
    throw new Error('Cannot read the installed bridge configuration. Run make install first.')
  }
  const { port, token } = config ?? {}
  if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof token !== 'string' || !token) {
    throw new Error('Invalid bridge configuration. Run make connect.')
  }
  const base = 'http://127.0.0.1:' + port + '/v1'
  if (!await gatewayStatus(base, token)) throw new Error('Refresh the gateway with make connect or node integrations/windows.mjs before creating a profile.')
  const { models } = await catalog(base, token)
  const model = models.find(m => m.id === id)
  if (!model) throw new Error('Model unavailable on the installed gateway. Choose an available ID with --model.')
  const dir = process.env.CODEX_HOME || join(homedir(), '.codex')
  const file = join(dir, 'gemini-web.config.toml')
  // Never send a rotated token to a port the bridge has stopped using.
  const auth = `try {
  const c = JSON.parse(require('node:fs').readFileSync(process.argv[1]))
  if (c.port !== ${port}) process.exit(1)
  process.stdout.write(c.token)
} catch { process.exit(1) }`
  const profile = [
    `model = "${model.id}"`, `model_provider = "${provider}"`,
    ...(model.contextWindow ? ['model_context_window = ' + model.contextWindow] : []),
    '', `[model_providers.${provider}]`, 'name = "Gemini Web"', `base_url = "${base}"`, 'wire_api = "responses"',
    '', `[model_providers.${provider}.auth]`, 'command = ' + JSON.stringify(process.execPath),
    'args = ' + JSON.stringify(['-e', auth, bridge]), '',
  ].join('\n')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFileSync(file, profile, { flag: 'wx', mode: 0o600 })
  console.log(`Created ${file}\nRun codex -p gemini-web`)
}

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
    for (const command of ['pi', 'dsh --profile web', 'hermes', ...pinnedClients]) {
      console.log(`node integrations/gemini-web.mjs ${command}${flag}`)
    }
  }
}

function parseInvocation(client, args) {
  const separator = args.indexOf('--')
  const flags = separator < 0 ? args : args.slice(0, separator)
  const extra = separator < 0 ? [] : args.slice(separator + 1)
  const { values } = parseArgs({
    args: flags,
    options: {
      model: { type: 'string' },
      thinking: { type: 'string' },
      profile: { type: 'string' },
    },
  })
  const { model = defaultModel, thinking, profile } = values
  const discovery = client === 'setup' || client === 'models'
  if (discovery) {
    if (flags.length || extra.length) throw new Error(usage)
  } else if (client === 'codex-profile') {
    if (thinking !== undefined || profile !== undefined || extra.length) throw new Error(usage)
  } else if (!clients.includes(client)) {
    throw new Error(usage)
  }
  if (client === 'exec' && (!extra.length || thinking !== undefined)) throw new Error(usage)
  if (profile !== undefined && (client !== 'dsh' || !['headless', 'web'].includes(profile))) {
    throw new Error(usage)
  }
  return { client, id: model, discovery, thinking, profile, extra }
}

function prepareClient({ client, id, thinking, profile, extra }, gateway, models, selected, dir) {
  const env = { ...process.env }
  delete env.GEMINI_WEB_API_KEY
  delete env.GEMINI_WEB_FALLBACK_API_KEY

  function commandWith(args) {
    return { command: [...clientCommand(client), ...args, ...extra], env }
  }

  switch (client) {
    case 'exec':
      env.OPENAI_BASE_URL = gateway.base
      env.OPENAI_API_KEY = gateway.token
      env.OPENAI_MODEL = id
      return { command: extra, env }

    case 'aider': {
      env.OPENAI_API_KEY = gateway.token
      env.AIDER_OPENAI_API_KEY = gateway.token
      env.OPENAI_API_BASE = env.OPENAI_BASE_URL = gateway.base
      const model = 'openai/' + id
      return commandWith(['--openai-api-base', gateway.base, '--model', model, '--weak-model', model, '--editor-model', model])
    }

    case 'vibe': {
      env.GWB_RUN_TOKEN = gateway.token
      env.VIBE_ACTIVE_MODEL = provider
      env.VIBE_PROVIDERS = JSON.stringify([{ name: provider, api_base: gateway.base, api_key_env_var: 'GWB_RUN_TOKEN' }])
      env.VIBE_MODELS = JSON.stringify({ [provider]: {
        alias: provider, name: id, provider, max_context_length: selected.contextWindow,
        max_output_tokens: selected.maxTokens, supports_images: selected.input.includes('image'),
        thinking_levels: selected.efforts, thinking,
      } })
      env.VIBE_UTILITY_MODELS = JSON.stringify({ title: 'active', smart_approve: 'active', prompt_suggestion: 'active' })
      return commandWith(['--model', provider])
    }

    case 'codex': {
      env.GWB_RUN_TOKEN = gateway.token
      const route = `{ name = "Gemini Web", base_url = "${gateway.base}", env_key = "GWB_RUN_TOKEN", wire_api = "responses" }`
      const args = ['-c', `model_providers.${provider}=${route}`, '-c', 'model_provider=' + provider, '-m', id]
      if (selected.contextWindow) args.push('-c', 'model_context_window=' + selected.contextWindow)
      return commandWith(args)
    }

    case 'opencode': {
      const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT || '{}')
      config.model = provider + '/' + id
      config.providers ??= {}
      config.providers[provider] = {
        name: 'Gemini Web',
        package: '@opencode/ai/providers/openai-compatible',
        settings: { baseURL: gateway.base, apiKey: gateway.token },
        models: { [id]: { name: selected.name, limit: { context: selected.contextWindow, output: selected.maxTokens } } },
      }
      env.OPENCODE_CONFIG_CONTENT = JSON.stringify(config)
      return commandWith(['--standalone'])
    }

    case 'pi': {
      env.GWB_RUN_TOKEN = gateway.token
      const file = join(dir, 'provider.mjs')
      const config = {
        name: 'Gemini Web', api: 'openai-completions', baseUrl: gateway.base,
        apiKey: '$GWB_RUN_TOKEN', authHeader: true, models: piModels(models),
      }
      const offload = new URL('./pi-extension/offload.mjs', import.meta.url)
      const extension = `import { registerOffload } from ${JSON.stringify(offload.href)}
export default pi => {
  registerOffload(pi, ${JSON.stringify(gateway.base)})
  pi.registerProvider(${JSON.stringify(provider)}, ${JSON.stringify(config)})
}
`
      writeFileSync(file, extension, { mode: 0o600 })
      const args = ['--extension', file, '--model', provider + '/' + id]
      if (thinking) args.push('--thinking', thinking)
      return commandWith(args)
    }

    case 'hermes': {
      // Hermes checks the environment on first launch and can reuse a running gateway.
      env.OPENAI_BASE_URL = gateway.base
      env.OPENAI_API_KEY = gateway.token
      const args = ['chat', '--cli', '--provider', 'custom', '--base-url', gateway.base,
        '--api-key', gateway.token, '--model', id]
      if (thinking) args.push('--reasoning', thinking === 'off' ? 'none' : thinking)
      return commandWith(args)
    }

    case 'dsh': {
      env.GWB_RUN_TOKEN = gateway.token
      const file = join(dir, 'profile.yml')
      const route = {
        displayName: 'Gemini Web', api: 'openai-completions', baseURL: gateway.base,
        apiKeyEnv: 'GWB_RUN_TOKEN', ...dshDefaults, models: dshModels(models),
      }
      const patch = [
        { id: 'llm-pi-ai', config: { providers: { [provider]: route } } },
        { id: 'agent-default-model', config: { provider, model: id, reasoningEffort: thinking } },
      ]
      writeFileSync(file, JSON.stringify(patch), { mode: 0o600 })
      const args = ['--profile', profile ?? 'headless', '--patch', file]
      return commandWith(args)
    }
  }
}

async function runClient({ command, env }) {
  const [executable, ...args] = command
  const child = spawn(executable, args, { stdio: 'inherit', env })
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => child.kill(signal))
  const [code, signal] = await once(child, 'exit').catch(error => {
    if (error.code === 'ENOENT') throw new Error(`Install ${executable} and make sure it is on PATH.`)
    throw error
  })
  process.exitCode = code ?? (signal === 'SIGINT' ? 130 : 1)
}

async function main([client, ...args]) {
  if (!client || client === '--help') return console.log(usage)
  if (client === 'keepalive') {
    const { handleKeepaliveCommand } = await import('./keepalive.mjs')
    return handleKeepaliveCommand(args)
  }
  if (['agent', 'mcp-serve', 'tools', 'auth'].includes(client)) {
    const { runAgentCli } = await import('./agent-cli.mjs')
    return runAgentCli(client, args)
  }
  const invocation = parseInvocation(client, args)
  const { id, discovery, thinking } = invocation
  if (client === 'codex-profile') return codexProfile(id)

  const { GEMINI_WEB_BASE_URL: base, GEMINI_WEB_API_KEY: key } = process.env
  if (key && !base) throw new Error('Set GEMINI_WEB_BASE_URL explicitly when using GEMINI_WEB_API_KEY.')
  const url = localURL(base ?? localDefault)
  const { models, unavailable, excluded } = await catalog(url, key)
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
    const effort = pinnedClients.includes(client) ? thinking : undefined
    // Lab request totals must belong to the selected model, including sessions longer than the recent history.
    const routes = process.send && process.env.GEMINI_WEB_LAB === '1' ? [selected] : models
    gateway = await openProvider(url, key, routes, { effort })
    const prepared = prepareClient(invocation, gateway, routes, selected, dir)
    await runClient(prepared)
    if (process.send) {
      // The lab forks this launcher. Keep measurements separate from arbitrary client output.
      const response = await fetch(gateway.base + '/metrics', {
        headers: { Authorization: 'Bearer ' + gateway.token }, redirect: 'error', signal: AbortSignal.timeout(3000),
      })
      if (!response.ok) throw new Error('Cannot read gateway metrics')
      const { success, errors, cancelled, active, inputTokens, outputTokens, estimatedInput, estimatedOutput } = await response.json()
      process.send({ model: id, thinking: thinking ?? null, success, errors, cancelled, active,
        inputTokens, outputTokens, estimatedInput, estimatedOutput })
    }
  } finally {
    gateway?.close()
    rmSync(dir, { recursive: true })
  }
}

main(process.argv.slice(2)).catch(error => {
  console.error(error.message, error.cause?.code ?? '')
  process.exitCode = 1
})
