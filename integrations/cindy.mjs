import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { catalog, gatewayStatus, isChat, localDefault, localURL, outputLimit } from './catalog.mjs'

export const defaultProviderId = 'provider-gemini-web-bridge'
export const defaultProviderName = 'Gemini Web Bridge'
const defaultBackendUrls = new Set(['http://127.0.0.1:8007/v1', 'http://127.0.0.1:18007/v1'])

function normalizeBaseUrl(value) {
  return typeof value === 'string' ? value.trim().replace(/\/+$/, '') : ''
}

export function candidateCindyDirs({
  platform = process.platform,
  env = process.env,
  home = homedir(),
} = {}) {
  if (env.CINDY_DATA_DIR) return [env.CINDY_DATA_DIR]
  if (platform === 'win32') {
    const appData = env.APPDATA || join(home, 'AppData', 'Roaming')
    return [join(appData, 'CindyGlobal'), join(appData, 'Cindy')]
  }
  if (platform === 'darwin') {
    const support = join(home, 'Library', 'Application Support')
    return [join(support, 'CindyGlobal'), join(support, 'Cindy')]
  }
  const configHome = env.XDG_CONFIG_HOME || join(home, '.config')
  return [join(configHome, 'CindyGlobal'), join(configHome, 'Cindy')]
}

export function findCindyDatabases(options = {}) {
  const found = []
  for (const dir of candidateCindyDirs(options)) {
    if (!existsSync(dir)) continue
    let entries
    try {
      entries = readdirSync(dir)
    } catch {
      continue
    }
    for (const name of entries) {
      if (!/^cindy-[a-z0-9]+\.db$/i.test(name)) continue
      found.push({ dir, dbPath: join(dir, name), appName: basename(dir) })
    }
  }
  return found
}

export function cindyModelMetadata(model) {
  const efforts = (model.efforts ?? []).filter(level => level !== 'off')
  const contextWindow = model.contextWindow ?? 1048576
  const maxOutputTokens = outputLimit(model) ?? 65536
  return {
    name: model.name || model.id,
    contextWindow,
    contextWindowMax: contextWindow,
    maxOutputTokens,
    supportsImageInput: Array.isArray(model.input) ? model.input.includes('image') : true,
    supportsAudioInput: false,
    supportsToolCalls: true,
    supportsReasoning: efforts.length > 0,
    ...(efforts.length > 0
      ? { efforts, defaultEffort: efforts.includes('medium') ? 'medium' : efforts[0] }
      : {}),
  }
}

export function cindyModels(models) {
  return models
    .filter(model => isChat(model.id, { input_modalities: ['text', 'image', 'audio', 'video', 'file'] }))
    .map(model => ({
      id: model.id,
      name: model.name || model.id,
      discoveredMetadata: cindyModelMetadata(model),
    }))
}

export function buildCindyRuntimes(baseUrl, models, { protocol = 'chat', includeCodex = true } = {}) {
  const wireProtocol = protocol === 'responses' ? 'openai-responses' : 'openai-chat'
  const mapped = cindyModels(models)
  const runtimes = {
    pi: {
      baseUrl: normalizeBaseUrl(baseUrl),
      models: mapped,
      wireProtocol,
    },
  }
  if (includeCodex) {
    runtimes.codex = {
      baseUrl: normalizeBaseUrl(baseUrl),
      models: mapped,
      wireProtocol: 'openai-responses',
    }
  }
  return runtimes
}

export function readCindyProviders(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    db.exec('PRAGMA busy_timeout = 5000')
    const table = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='custom_providers'").get()
    if (!table) return []
    const rows = db.prepare(
      'SELECT id, name, runtimes, sort_order, created_at, updated_at, auth FROM custom_providers ORDER BY sort_order ASC, created_at ASC'
    ).all()
    return rows.map(row => {
      let runtimes = {}
      let auth = {}
      try {
        runtimes = JSON.parse(row.runtimes || '{}')
      } catch {}
      try {
        auth = JSON.parse(row.auth || '{}')
      } catch {}
      return {
        id: row.id,
        name: row.name,
        runtimes,
        sortOrder: row.sort_order,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        auth,
      }
    })
  } finally {
    db.close()
  }
}

export function diagnoseCindyProvider(entry, { gatewayBase, backendUrl, expectedModels = [] } = {}) {
  const issues = []
  const expectedById = new Map(expectedModels.map(model => [model.id, model]))
  const normalizedGateway = normalizeBaseUrl(gatewayBase)
  const normalizedBackend = normalizeBaseUrl(backendUrl)
  const pi = entry.runtimes?.pi
  const piBase = normalizeBaseUrl(pi?.baseUrl)

  if (piBase && (piBase === normalizedBackend || defaultBackendUrls.has(piBase)) && piBase !== normalizedGateway) {
    issues.push({
      code: 'direct_backend',
      severity: 'warn',
      message: `Provider "${entry.name}" (${entry.id}) points directly to ${piBase} instead of the bridge gateway ${normalizedGateway || '(not configured)'}.`,
    })
  }

  const savedModels = Array.isArray(pi?.models) ? pi.models : []
  const nonChat = savedModels.filter(m => !isChat(m.id, { input_modalities: ['text', 'image', 'audio', 'video', 'file'] }))
  if (nonChat.length) {
    issues.push({
      code: 'non_chat_models',
      severity: 'warn',
      message: `Non-chat media/research models included in chat list: ${nonChat.map(m => m.id).join(', ')}.`,
    })
  }

  const missingReasoning = []
  for (const saved of savedModels) {
    const expected = expectedById.get(saved.id)
    if (!expected) continue
    const expectedEfforts = (expected.efforts ?? []).filter(l => l !== 'off')
    if (!expectedEfforts.length) continue
    const meta = saved.discoveredMetadata ?? {}
    if (meta.supportsReasoning !== true || !Array.isArray(meta.efforts) || !meta.efforts.length) {
      missingReasoning.push(saved.id)
    }
  }
  if (missingReasoning.length) {
    issues.push({
      code: 'missing_reasoning_metadata',
      severity: 'warn',
      message: `Models missing reasoning efforts in Cindy metadata: ${missingReasoning.join(', ')}.`,
    })
  }

  if (expectedById.size && piBase === normalizedGateway) {
    const savedIds = new Set(savedModels.map(m => m.id))
    const missingIds = [...expectedById.keys()].filter(id => !savedIds.has(id))
    if (missingIds.length) {
      issues.push({
        code: 'missing_gateway_models',
        severity: 'warn',
        message: `Cindy provider is missing live gateway models: ${missingIds.join(', ')}.`,
      })
    }
  }

  if (!entry.runtimes?.codex) {
    issues.push({
      code: 'missing_codex_runtime',
      severity: 'info',
      message: 'Codex runtime (openai-responses) is not configured on this Cindy provider.',
    })
  }

  return issues
}

export function inspectCindy({ gatewayBase, backendUrl = localDefault, expectedModels = [], env, home, platform } = {}) {
  const databases = findCindyDatabases({ env, home, platform })
  const normalizedGateway = normalizeBaseUrl(gatewayBase)
  const normalizedBackend = normalizeBaseUrl(backendUrl)
  const results = []

  for (const dbInfo of databases) {
    let providers
    try {
      providers = readCindyProviders(dbInfo.dbPath)
    } catch (error) {
      results.push({ ...dbInfo, error: error.message, matches: [] })
      continue
    }
    const matches = providers
      .filter(entry => {
        const urls = Object.values(entry.runtimes ?? {}).map(rt => normalizeBaseUrl(rt?.baseUrl))
        return entry.id === defaultProviderId || urls.some(u =>
          u && (u === normalizedGateway || u === normalizedBackend || defaultBackendUrls.has(u))
        )
      })
      .map(entry => ({
        provider: entry,
        issues: diagnoseCindyProvider(entry, { gatewayBase, backendUrl, expectedModels }),
      }))
    results.push({ ...dbInfo, providerCount: providers.length, matches })
  }
  return results
}

export function syncCindyProvider(dbPath, {
  providerId = defaultProviderId,
  providerName = defaultProviderName,
  baseUrl,
  models,
  protocol = 'chat',
  includeCodex = true,
  authMethod,
  backupDir,
} = {}) {
  if (!existsSync(dbPath)) throw new Error('Cindy database not found: ' + dbPath)
  const runtimes = buildCindyRuntimes(baseUrl, models, { protocol, includeCodex })
  const stamp = new Date().toISOString().replaceAll(':', '-')
  const backupRoot = backupDir || join(homedir(), '.gemini-web-bridge', 'backups', 'cindy-' + stamp)
  mkdirSync(backupRoot, { recursive: true, mode: 0o700 })
  const backupPath = join(backupRoot, basename(dbPath))
  copyFileSync(dbPath, backupPath)

  const db = new DatabaseSync(dbPath)
  try {
    db.exec('PRAGMA busy_timeout = 5000')
    const existing = db.prepare('SELECT id, name, runtimes, auth, sort_order, created_at, updated_at FROM custom_providers WHERE id = ?').get(providerId)
    const now = Date.now()
    const runtimesJson = JSON.stringify(runtimes)
    if (existing) {
      const nextAuth = authMethod ? JSON.stringify({ method: authMethod }) : existing.auth
      db.prepare('UPDATE custom_providers SET name = ?, runtimes = ?, auth = ?, updated_at = ? WHERE id = ?')
        .run(providerName || existing.name, runtimesJson, nextAuth, now, providerId)
      const rollback = () => {
        const rdb = new DatabaseSync(dbPath)
        try {
          rdb.exec('PRAGMA busy_timeout = 5000')
          rdb.prepare('UPDATE custom_providers SET name = ?, runtimes = ?, auth = ?, updated_at = ? WHERE id = ?')
            .run(existing.name, existing.runtimes, existing.auth, existing.updated_at, providerId)
        } finally {
          rdb.close()
        }
      }
      return { action: 'updated', providerId, providerName: providerName || existing.name, backupPath, modelCount: runtimes.pi.models.length, rollback }
    }
    const maxOrder = db.prepare('SELECT COALESCE(MAX(sort_order), -1) AS max_order FROM custom_providers').get()
    const nextOrder = Number(maxOrder?.max_order ?? -1) + 1
    const authJson = JSON.stringify({ method: 'api_key' })
    db.prepare(
      'INSERT INTO custom_providers (id, name, runtimes, sort_order, created_at, updated_at, auth) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run(providerId, providerName, runtimesJson, nextOrder, now, now, authJson)
    const rollback = () => {
      const rdb = new DatabaseSync(dbPath)
      try {
        rdb.exec('PRAGMA busy_timeout = 5000')
        rdb.prepare('DELETE FROM custom_providers WHERE id = ?').run(providerId)
      } finally {
        rdb.close()
      }
    }
    return { action: 'created', providerId, providerName, backupPath, modelCount: runtimes.pi.models.length, rollback }
  } finally {
    db.close()
  }
}

export async function resolveBridgeState({ home = homedir(), env = process.env } = {}) {
  const bridgeFile = join(home, '.gemini-web-bridge', 'config.json')
  let bridgeConfig = null
  if (existsSync(bridgeFile)) {
    try {
      bridgeConfig = JSON.parse(readFileSync(bridgeFile, 'utf8'))
    } catch {
      bridgeConfig = null
    }
  }
  const backendUrl = localURL(env.GEMINI_WEB_BASE_URL ?? bridgeConfig?.url ?? localDefault)
  if (bridgeConfig && Number.isInteger(bridgeConfig.port) && typeof bridgeConfig.token === 'string' && bridgeConfig.token) {
    const gatewayBase = 'http://127.0.0.1:' + bridgeConfig.port + '/v1'
    try {
      const live = await gatewayStatus(gatewayBase, bridgeConfig.token)
      if (live) {
        const discovered = await catalog(gatewayBase, bridgeConfig.token)
        return { mode: 'gateway', baseUrl: gatewayBase, token: bridgeConfig.token, backendUrl, models: discovered.models }
      }
    } catch {}
  }
  const discovered = await catalog(backendUrl, env.GEMINI_WEB_API_KEY)
  const chat = discovered.models.filter(m => discovered.chatIds.has(m.id))
  return { mode: 'backend', baseUrl: backendUrl, token: env.GEMINI_WEB_API_KEY || null, backendUrl, models: chat }
}

export async function runCindyCli(args = []) {
  let sync = false
  let asJson = false
  let protocol = 'chat'
  let providerId = defaultProviderId
  let providerName = defaultProviderName
  let dbOverride = null

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--sync') sync = true
    else if (arg === '--json') asJson = true
    else if (arg === '--protocol') protocol = args[++i]
    else if (arg === '--provider-id') providerId = args[++i]
    else if (arg === '--name') providerName = args[++i]
    else if (arg === '--db') dbOverride = args[++i]
    else if (arg === '--help' || arg === '-h') {
      console.log(`Usage: node integrations/gemini-web.mjs cindy [--sync] [--protocol chat|responses] [--provider-id ID] [--name NAME] [--db PATH] [--json]`)
      return
    } else {
      throw new Error('Unknown option for cindy: ' + arg)
    }
  }
  if (!['chat', 'responses'].includes(protocol)) {
    throw new Error('--protocol must be "chat" or "responses".')
  }

  const state = await resolveBridgeState()
  const runtimes = buildCindyRuntimes(state.baseUrl, state.models, { protocol, includeCodex: true })
  const inspections = dbOverride
    ? [{ dbPath: dbOverride, appName: 'custom', matches: readCindyProviders(dbOverride).map(p => ({ provider: p, issues: diagnoseCindyProvider(p, { gatewayBase: state.mode === 'gateway' ? state.baseUrl : undefined, backendUrl: state.backendUrl, expectedModels: state.models }) })) }]
    : inspectCindy({ gatewayBase: state.mode === 'gateway' ? state.baseUrl : undefined, backendUrl: state.backendUrl, expectedModels: state.models })

  let syncResult = null
  if (sync) {
    const targetDb = dbOverride || inspections[0]?.dbPath
    if (!targetDb) throw new Error('No Cindy database found. Pass --db PATH or set CINDY_DATA_DIR.')
    syncResult = syncCindyProvider(targetDb, {
      providerId,
      providerName,
      baseUrl: state.baseUrl,
      models: state.models,
      protocol,
      includeCodex: true,
      authMethod: state.token ? 'api_key' : 'none',
    })
  }

  const output = {
    mode: state.mode,
    baseUrl: state.baseUrl,
    requiresApiKey: Boolean(state.token),
    wireProtocol: runtimes.pi.wireProtocol,
    models: runtimes.pi.models,
    runtimes,
    inspections: inspections.map(item => ({
      appName: item.appName,
      dbPath: item.dbPath,
      error: item.error,
      matches: item.matches?.map(m => ({
        id: m.provider.id,
        name: m.provider.name,
        piBaseUrl: m.provider.runtimes?.pi?.baseUrl ?? null,
        issues: m.issues,
      })),
    })),
    ...(syncResult ? { sync: syncResult } : {}),
  }

  if (asJson) {
    console.log(JSON.stringify(output, null, 2))
    return
  }

  console.log(`Cindy integration (${state.mode === 'gateway' ? 'bridge gateway' : 'direct backend'})`)
  console.log(`Base URL: ${state.baseUrl}`)
  console.log(`Wire protocol: ${runtimes.pi.wireProtocol} (Codex: openai-responses)`)
  console.log(`API Key: ${state.token ? 'required (copy token from ~/.gemini-web-bridge/config.json into Cindy Settings -> Providers)' : 'not required'}`)
  console.log(`Chat models (${runtimes.pi.models.length}):`)
  for (const m of runtimes.pi.models) {
    const meta = m.discoveredMetadata
    const efforts = meta.efforts?.join(',') || '—'
    console.log(`  - ${m.id} (${m.name}) | reasoning=${meta.supportsReasoning} | efforts=${efforts} | ctx=${meta.contextWindow}`)
  }
  for (const item of inspections) {
    console.log(`\nCindy DB: ${item.dbPath}`)
    if (item.error) {
      console.log(`  Error: ${item.error}`)
      continue
    }
    if (!item.matches?.length) {
      console.log('  No Gemini Web provider configured yet.')
      continue
    }
    for (const match of item.matches) {
      console.log(`  Found provider: ${match.provider.name} (${match.provider.id}) -> ${match.provider.runtimes?.pi?.baseUrl ?? 'n/a'}`)
      if (!match.issues.length) console.log('    OK: no metadata or routing issues detected.')
      for (const issue of match.issues) {
        console.log(`    [${issue.severity.toUpperCase()}] ${issue.message}`)
      }
    }
  }
  if (syncResult) {
    console.log(`\nSynced Cindy provider "${syncResult.providerName}" (${syncResult.providerId}): ${syncResult.action} (${syncResult.modelCount} chat models).`)
    console.log(`Backup saved: ${syncResult.backupPath}`)
    if (state.token) {
      console.log('Restart Cindy and paste the gateway token from ~/.gemini-web-bridge/config.json into Settings -> Providers if prompted.')
    } else {
      console.log('Restart Cindy to load the updated provider metadata.')
    }
  }
}
