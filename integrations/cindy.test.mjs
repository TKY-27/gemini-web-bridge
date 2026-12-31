import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { promisify } from 'node:util'
import {
  buildCindyRuntimes,
  cindyModelMetadata,
  cindyModels,
  defaultProviderId,
  diagnoseCindyProvider,
  inspectCindy,
  readCindyProviders,
  syncCindyProvider,
} from './cindy.mjs'

function createFixtureDb(dir, rows = []) {
  mkdirSync(dir, { recursive: true })
  const dbPath = join(dir, 'cindy-test1234.db')
  const db = new DatabaseSync(dbPath)
  db.exec(`
    CREATE TABLE custom_providers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      runtimes TEXT NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      auth TEXT NOT NULL
    );
  `)
  const insert = db.prepare(
    'INSERT INTO custom_providers (id, name, runtimes, sort_order, created_at, updated_at, auth) VALUES (?, ?, ?, ?, ?, ?, ?)'
  )
  for (const r of rows) {
    insert.run(r.id, r.name, JSON.stringify(r.runtimes), r.sort_order ?? 0, r.created_at ?? 1, r.updated_at ?? 1, JSON.stringify(r.auth ?? { method: 'none' }))
  }
  db.close()
  return dbPath
}

const sampleModels = [
  { id: 'gemini-auto', name: 'Auto', contextWindow: 1048576, input: ['text', 'image'], efforts: [] },
  { id: 'gemini-helium', name: 'Helium', contextWindow: 1048576, input: ['text', 'image'], efforts: ['low', 'medium', 'high'] },
  { id: 'gemini-neon', name: 'Neon', contextWindow: 1048576, input: ['text', 'image'], efforts: ['low', 'medium', 'high'] },
  { id: 'gemini-neon-task', name: 'Neon Task', contextWindow: 1048576, maxTokens: 65536, input: ['text', 'image'], efforts: ['low'] },
  { id: 'gemini-video', name: 'Video', contextWindow: 1048576, input: ['text', 'image'], efforts: [] },
  { id: 'gemini-3.1-flash-image', name: 'Nano Banana 2', contextWindow: 1048576, input: ['text', 'image'], efforts: [] },
  { id: 'gemini-neon-deep-research', name: 'Neon Deep Research', contextWindow: 1048576, input: ['text', 'image'], efforts: ['low', 'high'] },
]

test('cindyModels filters non-chat models and populates reasoning metadata', () => {
  const mapped = cindyModels(sampleModels)
  assert.deepEqual(mapped.map(m => m.id), ['gemini-auto', 'gemini-helium', 'gemini-neon', 'gemini-neon-task'])

  const auto = mapped.find(m => m.id === 'gemini-auto')
  assert.equal(auto.discoveredMetadata.supportsReasoning, false)
  assert.equal(auto.discoveredMetadata.efforts, undefined)

  const neon = mapped.find(m => m.id === 'gemini-neon')
  assert.equal(neon.discoveredMetadata.supportsReasoning, true)
  assert.deepEqual(neon.discoveredMetadata.efforts, ['low', 'medium', 'high'])
  assert.equal(neon.discoveredMetadata.defaultEffort, 'medium')

  const neonTask = mapped.find(m => m.id === 'gemini-neon-task')
  assert.equal(neonTask.discoveredMetadata.supportsReasoning, true)
  assert.deepEqual(neonTask.discoveredMetadata.efforts, ['low'])
  assert.equal(neonTask.discoveredMetadata.defaultEffort, 'low')
  assert.equal(neonTask.discoveredMetadata.maxOutputTokens, 65536)
  assert.equal(cindyModelMetadata(sampleModels[1]).supportsToolCalls, true)
})

test('buildCindyRuntimes configures both Pi and Codex runtimes', () => {
  const runtimes = buildCindyRuntimes('http://127.0.0.1:18008/v1/', sampleModels, { protocol: 'chat' })
  assert.equal(runtimes.pi.baseUrl, 'http://127.0.0.1:18008/v1')
  assert.equal(runtimes.pi.wireProtocol, 'openai-chat')
  assert.equal(runtimes.codex.wireProtocol, 'openai-responses')
  assert.equal(runtimes.codex.models.length, 4)

  const respRuntimes = buildCindyRuntimes('http://127.0.0.1:18008/v1', sampleModels, { protocol: 'responses', includeCodex: false })
  assert.equal(respRuntimes.pi.wireProtocol, 'openai-responses')
  assert.equal(respRuntimes.codex, undefined)
})

test('inspectCindy detects direct backend, non-chat models, and missing reasoning metadata, and syncCindyProvider fixes them', t => {
  const dir = mkdtempSync(join(tmpdir(), 'gwb-cindy-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const backupDir = join(dir, 'backups')
  const dbPath = createFixtureDb(dir, [
    {
      id: 'provider-existing',
      name: 'Local Gemini',
      runtimes: {
        pi: {
          baseUrl: 'http://127.0.0.1:8007/v1',
          wireProtocol: 'openai-chat',
          models: [
            { id: 'gemini-video', name: 'Video', discoveredMetadata: { name: 'Video' } },
            { id: 'gemini-neon', name: 'Neon', discoveredMetadata: { name: 'Neon' } },
          ],
        },
      },
    },
    {
      id: 'provider-unrelated',
      name: 'Other',
      runtimes: { pi: { baseUrl: 'https://api.example.com/v1', models: [] } },
    },
  ])

  const inspected = inspectCindy({
    env: { CINDY_DATA_DIR: dir },
    gatewayBase: 'http://127.0.0.1:18008/v1',
    backendUrl: 'http://127.0.0.1:8007/v1',
    expectedModels: sampleModels.slice(0, 4),
  })
  assert.equal(inspected.length, 1)
  assert.equal(inspected[0].matches.length, 1)
  const codes = inspected[0].matches[0].issues.map(i => i.code)
  assert.ok(codes.includes('direct_backend'))
  assert.ok(codes.includes('non_chat_models'))
  assert.ok(codes.includes('missing_reasoning_metadata'))
  assert.ok(codes.includes('missing_codex_runtime'))

  const created = syncCindyProvider(dbPath, {
    baseUrl: 'http://127.0.0.1:18008/v1',
    models: sampleModels,
    protocol: 'chat',
    backupDir,
  })
  assert.equal(created.action, 'created')
  assert.equal(created.providerId, defaultProviderId)
  assert.equal(created.modelCount, 4)
  assert.ok(existsSync(created.backupPath))

  const updated = syncCindyProvider(dbPath, {
    providerId: defaultProviderId,
    providerName: 'Gemini Web Bridge',
    baseUrl: 'http://127.0.0.1:18008/v1',
    models: sampleModels,
    protocol: 'responses',
    backupDir,
  })
  assert.equal(updated.action, 'updated')

  const providers = readCindyProviders(dbPath)
  assert.equal(providers.length, 3)
  const synced = providers.find(p => p.id === defaultProviderId)
  assert.equal(synced.runtimes.pi.wireProtocol, 'openai-responses')
  assert.deepEqual(
    diagnoseCindyProvider(synced, {
      gatewayBase: 'http://127.0.0.1:18008/v1',
      backendUrl: 'http://127.0.0.1:8007/v1',
      expectedModels: sampleModels.slice(0, 4),
    }),
    []
  )

  updated.rollback()
  const afterUpdateRollback = readCindyProviders(dbPath).find(p => p.id === defaultProviderId)
  assert.equal(afterUpdateRollback.runtimes.pi.wireProtocol, 'openai-chat')

  created.rollback()
  assert.equal(readCindyProviders(dbPath).find(p => p.id === defaultProviderId), undefined)
})

test('configure.mjs auto-syncs Cindy database when cindy client is passed', async t => {
  const exec = promisify(execFile)
  const home = mkdtempSync(join(tmpdir(), 'gwb-cindy-cfg-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const cindyDir = join(home, 'CindyGlobal')
  const dbPath = createFixtureDb(cindyDir, [])
  const backend = createServer((req, res) => {
    if (req.url === '/v1/models') {
      return res.end(JSON.stringify({
        data: [
          { id: 'gemini-neon', display_name: 'Neon', context_window: 1048576, input_modalities: ['text', 'image', 'audio', 'video', 'file'], thinking_levels: ['low', 'medium', 'high'] },
          { id: 'gemini-video', display_name: 'Video', context_window: 1048576, input_modalities: ['text', 'image'], thinking_levels: [] },
        ],
      }))
    }
    res.writeHead(404).end()
  }).listen(0, '127.0.0.1')
  await once(backend, 'listening')
  t.after(() => backend.close())
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const port = probe.address().port
  await new Promise(resolve => probe.close(resolve))
  const env = {
    HOME: home,
    USERPROFILE: home,
    PATH: process.env.PATH,
    CINDY_DATA_DIR: cindyDir,
    GEMINI_WEB_BASE_URL: 'http://127.0.0.1:' + backend.address().port + '/v1',
    GEMINI_WEB_BRIDGE_PORT: String(port),
  }
  const configureScript = join(import.meta.dirname, 'installer', 'configure.mjs')
  const { stdout } = await exec(process.execPath, [configureScript, '--foreground', 'cindy'], { env })
  assert.match(stdout, /Cindy \(CindyGlobal\): created Gemini Web Bridge \(1 chat models\)/)
  const providers = readCindyProviders(dbPath)
  assert.equal(providers.length, 1)
  assert.equal(providers[0].id, defaultProviderId)
  assert.equal(providers[0].runtimes.pi.baseUrl, 'http://127.0.0.1:' + port + '/v1')
  assert.deepEqual(providers[0].runtimes.pi.models.map(m => m.id), ['gemini-neon'])
  assert.deepEqual(providers[0].runtimes.pi.models[0].discoveredMetadata.efforts, ['low', 'medium', 'high'])
  assert.equal(providers[0].runtimes.codex.wireProtocol, 'openai-responses')
})
