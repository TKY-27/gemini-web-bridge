import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join, parse } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { parseDocument, isMap, isSeq } from 'yaml'
import { clientCommand } from '../client.mjs'
import { catalog, dshModels, dshDefaults, isChat, localDefault, localURL, provider } from '../catalog.mjs'

const home = homedir()
const dir = join(home, '.gemini-web-bridge')
const changes = new Map()

function read(path, fallback = '') {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return fallback
  if (!stat.isFile()) throw new Error('Refusing to replace symlink or non-file: ' + path)
  return readFileSync(path, 'utf8')
}

function plan(path, content, previous = read(path)) {
  if (previous !== content) changes.set(path, { previous, content })
}

function save() {
  const backup = join(dir, 'backups', new Date().toISOString().replaceAll(':', '-'))
  for (const [path, { previous }] of changes) {
    if (read(path) !== previous) throw new Error('Configuration changed during installation: ' + path)
    if (previous) {
      const { root } = parse(path)
      const copy = join(backup, root.replace(/[:\\/]/g, ''), path.slice(root.length))
      mkdirSync(dirname(copy), { recursive: true, mode: 0o700 })
      writeFileSync(copy, previous, { flag: 'wx', mode: 0o600 })
    }
  }
  if (existsSync(backup)) console.log('Previous files saved under ' + backup)
  for (const [path, { content }] of changes) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const tmp = path + '.' + randomUUID()
    try {
      writeFileSync(tmp, content, { flag: 'wx', mode: 0o600 })
      renameSync(tmp, path)
    } finally {
      rmSync(tmp, { force: true })
    }
  }
}

function yaml(path, fallback) {
  const source = read(path)
  const doc = parseDocument(source.trim() ? source : fallback, { prettyErrors: false })
  if (doc.errors.length) throw new Error('Invalid YAML, leaving settings untouched: ' + path)
  return doc
}

function checkRoute(route, base, name, previous) {
  const allowed = [base, localDefault]
  if (previous.port) allowed.push('http://127.0.0.1:' + previous.port + '/v1')
  if (route && !allowed.includes(route.baseURL ?? route.base_url ?? route.api)) {
    throw new Error('Another endpoint already uses ' + name + '. Keeping your configuration.')
  }
}

// Refresh generated values while retaining edits made since the last installation.
function withOverrides(model, current, prior) {
  for (const [key, value] of Object.entries(current ?? {})) {
    if (!isDeepStrictEqual(value, prior?.[key])) model[key] = value
  }
  return model
}

function dsh(base, token, models, previous) {
  const prior = dshModels(previous.models ?? [])
  const root = process.env.DSH_HOME || join(home, '.dsh')
  const envFile = join(root, '.env')
  const env = read(envFile)
  const key = 'GEMINI_WEB_BRIDGE_TOKEN'
  const line = key + '=' + token
  if (!env.split(/\r?\n/).includes(line)) {
    if (env.includes(key)) throw new Error('Conflicting ' + key + ' in ' + envFile)
    plan(envFile, env + (env && !env.endsWith('\n') ? '\n' : '') + line + '\n')
  }
  const shared = join(root, 'cordis.patch.yml')
  if (yaml(shared, '[]').contents?.items?.some(row => isMap(row) && row.get('id') === 'llm-pi-ai')) {
    throw new Error('Review the shared DSH override before connecting: ' + shared)
  }
  for (const profile of ['web', 'headless', 'desktop']) {
    const file = join(root, 'profiles', profile, 'cordis.patch.yml')
    if (!existsSync(file)) {
      if (profile === 'desktop') continue
      const [cmd, ...args] = clientCommand('dsh')
      execFileSync(cmd, [...args, profile, '--dump-default-config'], { stdio: 'ignore', cwd: home })
    }
    const doc = yaml(file, '[]')
    if (!isSeq(doc.contents)) throw new Error('Expected a DSH patch list in ' + file)
    const rows = doc.contents.items
    const matches = rows.filter(row => isMap(row) && row.get('id') === 'llm-pi-ai')
    if (matches.length > 1) throw new Error('Multiple llm-pi-ai overrides in ' + file)
    if (!matches.length) doc.add(doc.createNode({ id: 'llm-pi-ai', config: { providers: {} } }))
    const row = matches[0] ?? rows.at(-1)
    const path = ['config', 'providers', provider]
    const current = row.getIn(path)?.toJSON()
    checkRoute(current, base, provider, previous)
    const entries = dshModels(models).map(m => withOverrides(m,
      current?.models?.find(old => old.id === m.id), prior.find(old => old.id === m.id)))
    row.setIn(path, doc.createNode({ displayName: 'Gemini Web', ...dshDefaults, ...current,
      headers: { ...dshDefaults.headers, ...current?.headers }, api: 'openai-completions',
      baseURL: base, apiKeyEnv: key, models: entries }))
    doc.contents.flow = false
    plan(file, doc.toString({ lineWidth: 0 }))
  }
  for (const { id } of models) {
    const patch = [{ id: 'agent-default-model', config: { provider, model: id } }]
    plan(join(dir, 'dsh', id + '.yml'), JSON.stringify(patch) + '\n')
  }
}

function hermes(base, token, models, previous) {
  const file = join(process.env.HERMES_HOME || join(home, '.hermes'), 'config.yaml')
  const doc = yaml(file, '{}')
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
  plan(file, doc.toString({ lineWidth: 0 }))
}

async function chatModels(url, install) {
  const setup = url === localDefault ? new URL(url).origin + '/' : 'your local backend'
  const installCommand = process.platform === 'win32' ? 'node integrations/windows.mjs' : 'make install'
  for (let attempt = 0; ; attempt++) {
    const { models, excluded, unavailable } = await catalog(url)
    const chat = models.filter(m => isChat(m.id))
    if (chat.length) {
      if (install && url === localDefault) {
        console.log('Missing a paid model? Check Accounts and Models at ' + setup + ' and rerun ' + installCommand + '.')
      }
      return chat
    }
    if ([...excluded].some(isChat)) throw new Error('Raise or unset GEMINI_WEB_CONTEXT_LIMIT and retry.')
    if (models.length && ![...unavailable].some(isChat)) {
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

async function main(clients) {
  const file = join(dir, 'config.json')
  const original = read(file)
  const previous = JSON.parse(original || '{}')
  const url = localURL(process.env.GEMINI_WEB_BASE_URL ?? previous.url ?? localDefault)
  const port = Number(process.env.GEMINI_WEB_BRIDGE_PORT ?? previous.port ?? 18008)
  if (!Number.isInteger(port) || port < 1 || port > 65535 || Number(new URL(url).port) === port) {
    throw new Error('Choose a separate valid GEMINI_WEB_BRIDGE_PORT.')
  }
  const base = 'http://127.0.0.1:' + port + '/v1'
  const models = await chatModels(url, clients.includes('--install'))
  if (clients.includes('--foreground') || (previous.port !== port && clients.includes('--service'))) {
    const probe = createServer().listen(port, '127.0.0.1')
    await once(probe, 'listening')
    probe.close()
  }
  const token = previous.token ?? randomUUID()
  const contextLimit = process.env.GEMINI_WEB_CONTEXT_LIMIT
  // A client missing from PATH still has the settings from its last successful registration.
  const registered = {}
  for (const [name, configure] of Object.entries({ dsh, hermes })) {
    const prior = previous.registered?.[name]
    if (clients.includes(name)) {
      configure(base, token, models, prior ?? previous)
      registered[name] = null
    } else if (prior !== undefined || (!previous.registered && previous.models)) {
      registered[name] = prior ?? { port: previous.port, models: previous.models }
    }
  }
  plan(file, JSON.stringify({ url, port, token, models, contextLimit, registered }, null, 2) + '\n', original)
  save()
  console.log('Gemini Web: ' + models.map(m => m.id).join(', '))
  console.log('Local gateway: ' + base)
}

main(process.argv.slice(2)).catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
