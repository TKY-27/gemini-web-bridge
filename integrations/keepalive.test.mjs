import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'

import {
  KeepaliveError, discoverBrowserAccounts, fetchBackendAuthSnapshot, probeBrowserSignIn,
  resolveBackendUrls, runKeepalive, validateKeepaliveTimeout,
} from './keepalive.mjs'

const json = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body))
}

async function listen(t, handler) {
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    let body = null
    try { body = raw ? JSON.parse(raw) : null } catch {}
    await handler(req, res, body)
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  return { origin: `http://127.0.0.1:${server.address().port}` }
}

const ctxFor = (origin, bridgeConfig = null) => ({
  v1Url: `${origin}/v1`, origin, isLoopback: true, envKey: undefined, bridgeConfig,
})

function backendState(overrides = {}) {
  const state = {
    available: 0,
    accounts: [],
    discover: { status: 200, body: { token: 'snapshot-token', accounts: [] } },
    importTask: { state: 'done', items: [] },
    taskPolls: 0,
    finishOnPoll: null,
    requests: [],
    ...overrides,
  }
  const handle = (req, res, body) => {
    state.requests.push({ method: req.method, url: req.url, body })
    if (req.url === '/readyz') {
      return json(res, 200, {
        accounts: state.accounts.length,
        available: state.available,
        status: 'ready',
        version: 'v0.2.4-test',
      })
    }
    if (req.url === '/api/accounts' && req.method === 'GET') {
      if (state.accountsStatus) return json(res, state.accountsStatus, { error: { message: 'Unauthorized' } })
      return json(res, 200, { accounts: state.accounts })
    }
    if (req.url === '/api/accounts/import/browser/discover' && req.method === 'POST') {
      return json(res, state.discover.status, state.discover.body)
    }
    if (req.url === '/api/accounts/import/browser' && req.method === 'POST') {
      state.importBody = body
      return json(res, 202, {
        task: {
          id: 'task-1', kind: 'browser', state: state.importTask.state, items: state.importTask.items,
        },
      })
    }
    if (req.url === '/api/accounts/tasks' && req.method === 'GET') {
      state.taskPolls++
      if (state.finishOnPoll && state.taskPolls >= state.finishOnPoll) {
        state.finishOnPoll = null
        if (state.onPollFinish) state.onPollFinish()
        state.importTask = { state: 'done', items: [{ label: 'user@gmail.com', state: 'done' }] }
      }
      return json(res, 200, {
        tasks: [{
          id: 'task-1', kind: 'browser', state: state.importTask.state, items: state.importTask.items,
        }],
      })
    }
    if (req.url === '/v1/models') {
      return json(res, 200, {
        object: 'list',
        data: (state.available ? ['gemini-auto', 'gemini-carbon'] : ['gemini-auto'])
          .map(id => ({ id, object: 'model', input_modalities: ['text', 'image'] })),
      })
    }
    res.writeHead(404).end()
  }
  return { state, handle }
}

test('keepalive skips healthy accounts and reports unavailable or locked backends', async t => {
  const healthy = backendState({
    available: 1,
    accounts: [{
      account_id: 'user-gmail-com', email: 'user@gmail.com', state: 'available', tier: 'ultra',
      enabled: true, models: ['gemini-auto'], last_error: '',
    }],
  })
  const backend = await listen(t, healthy.handle)
  const ctx = ctxFor(backend.origin)
  const snapshot = await fetchBackendAuthSnapshot(ctx)
  assert.equal(snapshot.online, true)
  assert.equal(snapshot.sessionMode, 'authenticated')
  assert.equal(snapshot.accountsKnown, true)
  assert.deepEqual(snapshot.models, ['gemini-auto', 'gemini-carbon'])
  assert.equal((await runKeepalive(ctx, { timeout: 5 })).action, 'none')
  assert.equal(healthy.state.requests.filter(r => r.url.endsWith('/discover')).length, 0)

  const locked = backendState({ accountsStatus: 401 })
  const lockedBackend = await listen(t, locked.handle)
  const lockedCtx = ctxFor(lockedBackend.origin)
  const lockedSnapshot = await fetchBackendAuthSnapshot(lockedCtx)
  assert.equal(lockedSnapshot.online, true)
  assert.equal(lockedSnapshot.adminLocked, true)
  assert.equal(lockedSnapshot.accountsKnown, false)
  await assert.rejects(runKeepalive(lockedCtx), /Account access denied\./)
  await assert.rejects(probeBrowserSignIn(lockedCtx), /Account access denied\./)

  const offline = ctxFor('http://127.0.0.1:1')
  await assert.rejects(runKeepalive(offline, { timeout: 5 }), /Backend unavailable at http:\/\/127\.0\.0\.1:1\./)
  assert.equal(validateKeepaliveTimeout(null), 120)
  assert.equal(validateKeepaliveTimeout('30'), 30)
  assert.equal(validateKeepaliveTimeout(null, 300), 300)
  for (const value of ['0', '3601', 'abc']) assert.throws(() => validateKeepaliveTimeout(value), /--timeout must be between 1 and 3600 seconds/)
})

test('keepalive classifies signed-out and failed browser discovery', async t => {
  const configured = [{
    account_id: 'user-gmail-com', email: 'user@gmail.com', state: 'auth_required', enabled: true, models: [],
  }]
  const signedOut = backendState({
    accounts: configured,
    discover: { status: 400, body: { error: { message: 'Cookie 缺少核心 Cookie: SAPISID' } } },
  })
  const signedOutBackend = await listen(t, signedOut.handle)
  const signedOutCtx = ctxFor(signedOutBackend.origin)
  await assert.rejects(discoverBrowserAccounts(signedOutCtx, '127.0.0.1:9222'), error => {
    assert.ok(error instanceof KeepaliveError)
    assert.equal(error.code, 'not_signed_in')
    return true
  })
  const probe = await probeBrowserSignIn(signedOutCtx, '127.0.0.1:9222')
  assert.equal(probe.signedIn, false)
  assert.match(probe.error, /SAPISID/)
  await assert.rejects(runKeepalive(signedOutCtx, { timeout: 5 }), error => {
    assert.ok(error instanceof KeepaliveError)
    assert.equal(error.code, 'not_signed_in')
    return true
  })

  const broken = backendState({
    accounts: configured,
    discover: { status: 500, body: { error: { message: 'Chrome DevTools endpoint unavailable' } } },
  })
  const brokenBackend = await listen(t, broken.handle)
  await assert.rejects(runKeepalive(ctxFor(brokenBackend.origin), { timeout: 5 }), error => {
    assert.equal(error instanceof KeepaliveError, false)
    assert.match(error.message, /Chrome DevTools endpoint unavailable/)
    return true
  })

  const mismatch = backendState({
    accounts: configured,
    discover: { status: 200, body: { token: 'tok', accounts: [{ email: 'other@example.com', auth_user: 1 }] } },
  })
  const mismatchBackend = await listen(t, mismatch.handle)
  await assert.rejects(runKeepalive(ctxFor(mismatchBackend.origin), { timeout: 5 }), error => {
    assert.ok(error instanceof KeepaliveError)
    assert.equal(error.code, 'not_signed_in')
    assert.match(error.message, /No configured account is signed in/)
    return true
  })
})

test('keepalive re-imports only configured accounts and reports failed tasks', async t => {
  const { state, handle } = backendState({
    available: 0,
    accounts: [{
      account_id: 'user-gmail-com', email: 'user@gmail.com', state: 'auth_required',
      enabled: true, models: [], last_error: 'Session expired',
    }],
    discover: {
      status: 200,
      body: {
        token: 'snapshot-token',
        accounts: [
          { email: 'user@gmail.com', auth_user: 1 },
          { email: 'stranger@gmail.com', auth_user: 2 },
        ],
      },
    },
    importTask: { state: 'running', items: [{ label: 'user@gmail.com', state: 'running' }] },
    finishOnPoll: 1,
  })
  state.onPollFinish = () => {
    state.available = 1
    state.accounts = [{
      account_id: 'user-gmail-com', email: 'user@gmail.com', state: 'available', tier: 'ultra',
      enabled: true, models: ['gemini-auto'], last_error: '',
    }]
  }
  let refreshCalls = 0
  const bridge = await listen(t, (req, res) => {
    if (req.method === 'POST' && req.url === '/v1/models/refresh') {
      assert.equal(req.headers.authorization, 'Bearer bridge-token')
      refreshCalls++
      return json(res, 200, { models: ['gemini-auto', 'gemini-carbon'] })
    }
    res.writeHead(404).end()
  })
  const backend = await listen(t, handle)
  const bridgeConfig = { port: Number(new URL(bridge.origin).port), token: 'bridge-token' }
  const ctx = ctxFor(backend.origin, bridgeConfig)
  const result = await runKeepalive(ctx, { cdp: '127.0.0.1:9333', timeout: 5 })
  assert.equal(result.action, 'reimported')
  assert.deepEqual(result.imported, ['user@gmail.com'])
  assert.deepEqual(result.refreshedModels, ['gemini-auto', 'gemini-carbon'])
  assert.equal(state.available, 1)
  assert.deepEqual(state.importBody, {
    token: 'snapshot-token', accounts: [{ email: 'user@gmail.com', auth_user: 1 }],
  })
  assert.ok(state.taskPolls >= 1)
  assert.equal(refreshCalls, 1)
  assert.equal(state.requests.find(r => r.url.endsWith('/discover')).body.address, '127.0.0.1:9333')

  state.available = 0
  state.taskPolls = 0
  state.importTask = { state: 'failed', items: [{ label: 'user@gmail.com', state: 'failed', error: 'Session expired' }] }
  await assert.rejects(
    runKeepalive(ctx, { timeout: 5 }),
    /Account import failed \(failed\): user@gmail\.com: Session expired/,
  )
  assert.equal(refreshCalls, 1)
})

test('keepalive adopt imports a signed-in browser account once and deduplicates emails', async t => {
  const { state, handle } = backendState({
    available: 0,
    accounts: [],
    discover: {
      status: 200,
      body: {
        token: 'snapshot-token',
        accounts: [
          { email: 'User@Gmail.com', auth_user: 1 },
          { email: 'user@gmail.com', auth_user: 2 },
          { email: 'second@example.com', auth_user: 0 },
        ],
      },
    },
    importTask: { state: 'running', items: [] },
    finishOnPoll: 1,
  })
  state.onPollFinish = () => {
    state.accounts = [
      { account_id: 'user-gmail-com', email: 'User@Gmail.com', state: 'available', enabled: true, models: [] },
      { account_id: 'second-example-com', email: 'second@example.com', state: 'available', enabled: true, models: [] },
    ]
    state.available = state.accounts.length
  }
  const backend = await listen(t, handle)
  const ctx = ctxFor(backend.origin)
  assert.equal((await runKeepalive(ctx, { cdp: '127.0.0.1:9444', timeout: 5 })).action, 'none')
  assert.equal((await probeBrowserSignIn(ctx, '127.0.0.1:9444')).signedIn, true)
  const result = await runKeepalive(ctx, { cdp: '127.0.0.1:9444', timeout: 5, adopt: true })
  assert.equal(result.action, 'reimported')
  assert.deepEqual(result.imported, ['User@Gmail.com', 'second@example.com'])
  assert.equal(result.snapshot.availableAccounts, 2)
})
