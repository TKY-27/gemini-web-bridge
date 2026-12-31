import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join, parse } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { parseDocument, isMap, isSeq } from 'yaml'
import { clientCommand } from '../client.mjs'
import { catalog, dshModels, dshDefaults, localDefault, localURL, provider } from '../catalog.mjs'
import { defaultProviderId, defaultProviderName, findCindyDatabases, syncCindyProvider } from '../cindy.mjs'

const home = homedir()
const dir = join(home, '.gemini-web-bridge')
const changes = new Map()

function read(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return ''
  if (!stat.isFile()) throw new Error('Refusing to replace symlink or non-file: ' + path)
  return readFileSync(path, 'utf8')
}

function plan(path, content, previous) {
  if (previous !== content) changes.set(path, { previous, content })
}

function checkUnchanged(path, previous) {
  if (read(path) !== previous) throw new Error('Configuration changed during installation: ' + path)
}

function write(path, content, previous) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = path + '.' + randomUUID()
  try {
    writeFileSync(tmp, content, { flag: 'wx', mode: 0o600 })
    checkUnchanged(path, previous)
    renameSync(tmp, path)
  } finally {
    rmSync(tmp, { force: true })
  }
}

function save() {
  const backup = join(dir, 'backups', new Date().toISOString().replaceAll(':', '-'))
  for (const [path, { previous }] of changes) {
    checkUnchanged(path, previous)
    if (previous) {
      const { root } = parse(path)
      const copy = join(backup, root.replace(/[:\\/]/g, ''), path.slice(root.length))
      mkdirSync(dirname(copy), { recursive: true, mode: 0o700 })
      writeFileSync(copy, previous, { flag: 'wx', mode: 0o600 })
    }
  }
  if (existsSync(backup)) console.log('Previous files saved under ' + backup)
  const saved = []
  function rollback() {
    for (const { path, previous, content, existed } of saved.reverse()) {
      try {
        if (existed) write(path, previous, content)
        else {
          checkUnchanged(path, content)
          rmSync(path)
        }
      } catch (error) {
        console.error('Could not restore ' + path + ': ' + error.message)
      }
    }
  }
  try {
    for (const [path, { content, previous }] of changes) {
      const existed = existsSync(path)
      write(path, content, previous)
      saved.push({ path, previous, content, existed })
    }
    return rollback
  } catch (error) {
    rollback()
    throw error
  }
}

function readYaml(path, fallback) {
  const source = read(path)
  const doc = parseDocument(source.trim() ? source : fallback, { prettyErrors: false })
  if (doc.errors.length) throw new Error('Invalid YAML, leaving settings untouched: ' + path)
  return { doc, source }
}

function checkRoute(route, base, name, previous) {
  const allowed = [base, localDefault]
  if (previous.port) allowed.push('http://127.0.0.1:' + previous.port + '/v1')
  if (route && !allowed.includes(route.baseURL ?? route.base_url ?? route.api)) {
    throw new Error('Another endpoint already uses ' + name + '. Keeping your configuration.')
  }
}

// Refresh generated values while retaining edits made since the last installation.
function withOverrides(generated, current, previouslyGenerated) {
  for (const [key, value] of Object.entries(current ?? {})) {
    if (!isDeepStrictEqual(value, previouslyGenerated?.[key])) generated[key] = value
  }
  return generated
}

const dshTokenKey = 'GEMINI_WEB_BRIDGE_TOKEN'

function planDshToken(root, token) {
  const file = join(root, '.env')
  const source = read(file)
  const line = dshTokenKey + '=' + token
  if (source.split(/\r?\n/).includes(line)) return
  if (source.includes(dshTokenKey)) throw new Error('Conflicting ' + dshTokenKey + ' in ' + file)
  const separator = source && !source.endsWith('\n') ? '\n' : ''
  plan(file, source + separator + line + '\n', source)
}

function configureDshProfile(file, base, models, previous) {
  const { doc, source } = readYaml(file, '[]')
  if (!isSeq(doc.contents)) throw new Error('Expected a DSH patch list in ' + file)
  const rows = doc.contents.items
  const matches = rows.filter(row => isMap(row) && row.get('id') === 'llm-pi-ai')
  if (matches.length > 1) throw new Error('Multiple llm-pi-ai overrides in ' + file)
  if (!matches.length) doc.add(doc.createNode({ id: 'llm-pi-ai', config: { providers: {} } }))
  const row = matches[0] ?? rows.at(-1)
  const path = ['config', 'providers', provider]
  const current = row.getIn(path)?.toJSON()
  checkRoute(current, base, provider, previous)

  const prior = dshModels(previous.models ?? [])
  const entries = dshModels(models).map(model => {
    const configured = current?.models?.find(entry => entry.id === model.id)
    const original = prior.find(entry => entry.id === model.id)
    return withOverrides(model, configured, original)
  })
  const route = {
    displayName: 'Gemini Web',
    ...dshDefaults,
    ...current,
    headers: { ...dshDefaults.headers, ...current?.headers },
    api: 'openai-completions',
    baseURL: base,
    apiKeyEnv: dshTokenKey,
    models: entries,
  }
  row.setIn(path, doc.createNode(route))
  doc.contents.flow = false
  plan(file, doc.toString({ lineWidth: 0 }), source)
}

function dsh(base, token, models, previous) {
  const root = process.env.DSH_HOME || join(home, '.dsh')
  planDshToken(root, token)
  const shared = join(root, 'cordis.patch.yml')
  const { doc } = readYaml(shared, '[]')
  if (doc.contents?.items?.some(row => isMap(row) && row.get('id') === 'llm-pi-ai')) {
    throw new Error('Review the shared DSH override before connecting: ' + shared)
  }
  for (const profile of ['web', 'headless', 'desktop']) {
    const file = join(root, 'profiles', profile, 'cordis.patch.yml')
    if (!existsSync(file)) {
      if (profile === 'desktop') continue
      const [cmd, ...args] = clientCommand('dsh')
      execFileSync(cmd, [...args, profile, '--dump-default-config'], { stdio: 'ignore', cwd: home })
    }
    configureDshProfile(file, base, models, previous)
  }
  for (const { id } of models) {
    const file = join(dir, 'dsh', id + '.yml')
    const patch = [{ id: 'agent-default-model', config: { provider, model: id } }]
    plan(file, JSON.stringify(patch) + '\n', read(file))
  }
}

function hermes(base, token, models, previous) {
  const file = join(process.env.HERMES_HOME || join(home, '.hermes'), 'config.yaml')
  const { doc, source } = readYaml(file, '{}')
  if (!isMap(doc.contents)) throw new Error('Expected a Hermes configuration mapping in ' + file)
  const path = ['providers', 'gemini-web']
  const current = doc.getIn(path)?.toJSON()
  checkRoute(current, base, 'gemini-web', previous)
  const entries = {}
  for (const { id, contextWindow } of models) {
    const prior = previous.models?.find(m => m.id === id)
    entries[id] = withOverrides({ context_length: contextWindow }, current?.models?.[id],
      { context_length: prior?.contextWindow })
  }
  const route = { ...current, base_url: base, api_key: token, models: entries }
  delete route.api
  doc.setIn(path, doc.createNode(route))
  doc.contents.flow = false
  plan(file, doc.toString({ lineWidth: 0 }), source)
}

async function chatModels(url, install, contextLimit) {
  const setup = url === localDefault ? new URL(url).origin + '/' : 'your local backend'
  for (let attempt = 0; ; attempt++) {
    const { models, excluded, unavailable, chatIds } = await catalog(url, undefined, contextLimit)
    const chat = models.filter(m => chatIds.has(m.id))
    if (chat.length) return chat
    if ([...excluded].some(id => chatIds.has(id))) throw new Error('Raise or clear GEMINI_WEB_CONTEXT_LIMIT and retry.')
    if (models.length && ![...unavailable].some(id => chatIds.has(id))) {
      throw new Error('No supported Gemini Web chat models at ' + url + '. Check the endpoint with node integrations/gemini-web.mjs setup.')
    }
    const message = 'No Gemini Web chat models available. Check your Google AI plan and model access at ' + setup +
      '\nThe installer cannot sign you in to Google. Never paste cookies here.'
    if (!install || !process.stdin.isTTY || attempt >= 100) {
      throw new Error(message + '\nRetry the same command when the backend is ready.')
    }
    if (!attempt) console.log(message + '\nChecking automatically every 3 seconds. Ctrl+C to stop.')
    await delay(3000)
  }
}

export async function configure(clients) {
  changes.clear()
  const file = join(dir, 'config.json')
  const original = read(file)
  const previous = JSON.parse(original || '{}')
  const url = localURL(process.env.GEMINI_WEB_BASE_URL ?? previous.url ?? localDefault)
  const port = Number(process.env.GEMINI_WEB_BRIDGE_PORT ?? previous.port ?? 18008)
  if (!Number.isInteger(port) || port < 1 || port > 65535 || Number(new URL(url).port) === port) {
    throw new Error('Choose a separate valid GEMINI_WEB_BRIDGE_PORT.')
  }
  const base = 'http://127.0.0.1:' + port + '/v1'
  const reinstall = clients.includes('--service') || clients.includes('--install')
  const contextLimit = process.env.GEMINI_WEB_CONTEXT_LIMIT ?? (reinstall ? previous.contextLimit : undefined)
  const models = await chatModels(url, clients.includes('--install'), contextLimit)
  if (clients.includes('--foreground') || (previous.port !== port && clients.includes('--service'))) {
    const probe = createServer().listen(port, '127.0.0.1')
    await once(probe, 'listening')
    probe.close()
  }
  const token = previous.token ?? randomUUID()
  // null uses this catalog. Absent clients keep their last registered catalog for the next merge.
  const registered = { ...previous.registered }
  for (const [name, configure] of Object.entries({ dsh, hermes })) {
    const prior = previous.registered?.[name]
    if (clients.includes(name)) {
      configure(base, token, models, prior ?? previous)
      registered[name] = null
    } else if (prior !== undefined || (!previous.registered && previous.models)) {
      registered[name] = prior ?? { port: previous.port, models: previous.models }
    }
  }
  const cindyDbs = clients.includes('cindy') ? findCindyDatabases() : []
  if (cindyDbs.length) registered.cindy = null
  plan(file, JSON.stringify({ ...previous, url, port, token, models, contextLimit, registered }, null, 2) + '\n', original)
  const rollbackFiles = save()
  const cindyRollbacks = []
  try {
    for (const db of cindyDbs) {
      const result = syncCindyProvider(db.dbPath, {
        providerId: defaultProviderId,
        providerName: defaultProviderName,
        baseUrl: base,
        models,
        protocol: 'chat',
        includeCodex: true,
      })
      cindyRollbacks.push(result.rollback)
      console.log(`Cindy (${db.appName}): ${result.action} ${result.providerName} (${result.modelCount} chat models)`) 
    }
  } catch (error) {
    for (const undo of cindyRollbacks.reverse()) {
      try { undo() } catch {}
    }
    rollbackFiles()
    throw error
  }
  const rollback = () => {
    for (const undo of cindyRollbacks.reverse()) {
      try { undo() } catch {}
    }
    rollbackFiles()
  }
  console.log('Gemini Web: ' + models.map(m => m.id).join(', '))
  console.log('Local gateway: ' + base)
  console.log('Setup and status: ' + new URL('/', base).href)
  if (cindyDbs.length) console.log('Cindy: restart Cindy and select ' + defaultProviderName + ' (token in ~/.gemini-web-bridge/config.json)')
  const model = models.find(m => m.id === 'gemini-auto') ?? models[0]
  for (const name of ['codex', 'opencode', 'vibe', 'aider']) {
    if (clients.includes(name)) console.log(`Run: node integrations/gemini-web.mjs ${name} --model ${model.id}`)
  }
  if (clients.includes('codex')) console.log('Optional Codex profile: node integrations/gemini-web.mjs codex-profile --model ' + model.id)
  return rollback
}

if (realpathSync(process.argv[1]) === import.meta.filename) {
  configure(process.argv.slice(2)).catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}
