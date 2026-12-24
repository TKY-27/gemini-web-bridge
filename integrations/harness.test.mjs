import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const taskTimeoutMs = 60_000
const hermesStartupMs = 180_000
const hermesIdleSeconds = 10
const cli = join(import.meta.dirname, 'gemini-web.mjs')
const lab = join(import.meta.dirname, '../lab')
const models = [
  { id: 'fixture-neon', thinking_levels: ['low', 'high', 'xhigh'], context_window: 65536, available_account_count: 1 },
  { id: 'fixture-helium', display_name: 'Helium', thinking_levels: ['medium'] },
  { id: 'fixture-unavailable', available_account_count: 0 },
]

function temporaryHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'gwb-harness-'))
  t.after(async () => {
    const pid = join(home, '.hermes', 'gateway.pid')
    const shutdownDeadline = Date.now() + (hermesIdleSeconds + 20) * 1000
    while (existsSync(pid) && Date.now() < shutdownDeadline) await delay(100)
    assert.ok(!existsSync(pid), 'Hermes gateway is still using ' + home)
    rmSync(home, { recursive: true, maxRetries: 3 })
  })
  return home
}

async function endpoint(t, chat, data = models, path = '/v1/chat/completions') {
  let failure
  const server = createServer(async (req, res) => {
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data }))
    try {
      assert.equal(req.url, path)
      let body = ''
      for await (const chunk of req) body += chunk
      chat(JSON.parse(body), res)
    } catch (error) {
      res.writeHead(400).end(String(error))
      failure ??= error
    }
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  server.unref()
  t.after(() => {
    server.close()
    if (failure) throw failure
  })
  return 'http://127.0.0.1:' + server.address().port + '/v1'
}

test('discover per-model levels and reject invalid selections before launch', async t => {
  const env = { GEMINI_WEB_BASE_URL: await endpoint(t) }
  const run = (...args) => exec(process.execPath, [cli, ...args], { env })
  const { stdout } = await run('models')
  assert.match(stdout, /fixture-neon\s+fixture-neon\s+low,high/)
  assert.match(stdout, /fixture-helium\s+Helium\s+medium/)
  assert.doesNotMatch(stdout, /fixture-unavailable|xhigh/)
  assert.match((await run('setup')).stdout, /pi --model ID/)
  await assert.rejects(run('pi'), /Unknown model/)
  await assert.rejects(run('pi', '--model', 'fixture-helium', '--thinking', 'high'), /Unsupported thinking/)
  await assert.rejects(run('dsh', '--model', 'unknown'), /Unknown model/)
  await assert.rejects(run('models', '--model', 'fixture-neon'), /node integrations/)
  await assert.rejects(run('setup', '--thinking', 'high'), /node integrations/)
  await assert.rejects(run('models', '--', 'extra'), /node integrations/)
  await assert.rejects(run('pi', '--profile', 'web'), /node integrations/)
  await assert.rejects(run('dsh', '--profile', 'invalid'), /node integrations/)
  env.GEMINI_WEB_BASE_URL = 'https://example.com/v1'
  await assert.rejects(run('models'), /loopback/)
})

test('setup offers Auto only when available and never substitutes it for an explicit choice', async t => {
  const env = { PATH: join(lab, 'fixture'), GEMINI_WEB_BASE_URL: await endpoint(t, undefined, [...models, { id: 'gemini-auto' }]) }
  const run = (...args) => exec(process.execPath, [cli, ...args], { env })
  const { stdout } = await run('setup')
  assert.match(stdout, /No available account at this endpoint: fixture-unavailable/)
  assert.match(stdout, /Default: gemini-auto/)
  assert.match(stdout, /dsh --profile web\n/)
  assert.match(stdout, /hermes\n/)
  assert.match(stdout, /vibe\n/)
  assert.match(stdout, /aider\n/)
  await assert.rejects(run('pi'), /Install pi/)
  await assert.rejects(run('dsh'), /Install dsh/)
  await assert.rejects(run('hermes'), /Install hermes/)
  await assert.rejects(run('pi', '--thinking', 'high'), /Unsupported thinking/)
  await assert.rejects(run('dsh', '--model', 'fixture-unavailable'), /fixture-unavailable: no available account/)
  env.GEMINI_WEB_BASE_URL = await endpoint(t, undefined, [{ id: 'gemini-auto', available_account_count: 0 }])
  await assert.rejects(run('setup'), /No text models available/)
  env.GEMINI_WEB_BASE_URL = await endpoint(t, undefined, [{ id: 'gemini-auto', available_account_count: '0' }])
  await assert.rejects(run('models'), /Invalid or duplicate/)
})

test('a key requires an explicit destination before discovery', async () => {
  await assert.rejects(exec(process.execPath, [cli, 'setup'], {
    env: { GEMINI_WEB_API_KEY: 'example-key' },
  }), /Set GEMINI_WEB_BASE_URL explicitly/)
})

test('unset limits stay unset unless the user requests a context limit', async t => {
  const env = { GEMINI_WEB_BASE_URL: await endpoint(t, undefined, [
    { id: 'gemini-carbon-task', context_length: 1048576 },
    { id: 'default', max_tokens: null, max_output_tokens: null },
  ]) }
  const setup = async () => (await exec(process.execPath, [cli, 'setup'], { env })).stdout
  assert.match(await setup(), /default\tdefault\t—\tclient default\tclient default/)
  env.GEMINI_WEB_CONTEXT_LIMIT = '65536'
  const stdout = await setup()
  assert.match(stdout, /gemini-carbon-task\tgemini-carbon-task\t—\t65536\tclient default/)
  assert.match(stdout, /default\tdefault\t—\t65536\tclient default/)
  env.GEMINI_WEB_BASE_URL = await endpoint(t, undefined, [{ id: 'bad', max_tokens: 0 }])
  await assert.rejects(exec(process.execPath, [cli, 'setup'], { env }), /Invalid or duplicate/)
})

test('context limits lower advertised capacity without raising smaller models or changing explicit output budgets', async t => {
  const env = { GEMINI_WEB_BASE_URL: await endpoint(t, undefined, [
    { id: 'large', context_length: 1048576, max_output_tokens: 16384 },
    { id: 'small', context_window: 65536, max_tokens: 4096 },
  ]) }
  const setup = () => exec(process.execPath, [cli, 'setup'], { env })
  assert.match((await setup()).stdout, /large\tlarge\t—\t1048576\t16384/)
  env.GEMINI_WEB_CONTEXT_LIMIT = '131072'
  const { stdout } = await setup()
  assert.match(stdout, /large\tlarge\t—\t131072\t16384/)
  assert.match(stdout, /small\tsmall\t—\t65536\t4096/)
  env.GEMINI_WEB_CONTEXT_LIMIT = '16384'
  const limited = await setup()
  assert.doesNotMatch(limited.stdout, /large\t/)
  assert.match(limited.stdout, /small\tsmall\t—\t16384\t4096/)
  await assert.rejects(exec(process.execPath, [cli, 'pi', '--model', 'large'], { env }), /no input space for large/)
  env.GEMINI_WEB_CONTEXT_LIMIT = '4096'
  await assert.rejects(setup(), /no input space/)
  env.GEMINI_WEB_CONTEXT_LIMIT = '128k'
  await assert.rejects(setup(), /positive integer/)
})

test('Hermes gets the temporary gateway, reasoning flag and extra arguments', async t => {
  const home = temporaryHome(t)
  writeFileSync(join(home, 'hermes'), `#!/bin/sh
test -z "$GEMINI_WEB_API_KEY" && test "$OPENAI_BASE_URL" = "$6" || exit 1
test "$7" = --api-key && test -n "$8" && test "$8" = "$OPENAI_API_KEY" && test "$8" != test-key && test "$8" != other-key || exit 1
printf '%s\\n' "$1" "$2" "$3" "$4" "$5" "$6"
shift 8
printf '%s\\n' "$@"
`, { mode: 0o700 })
  const env = { PATH: home, HOME: home, GEMINI_WEB_API_KEY: 'test-key', OPENAI_API_KEY: 'other-key',
    GEMINI_WEB_BASE_URL: await endpoint(t, undefined, [{ id: 'fixture', thinking_levels: ['off'] }]) }
  const { stdout } = await exec(process.execPath,
    [cli, 'hermes', '--model', 'fixture', '--thinking', 'off', '--', '-q', 'two words'], { env })
  const args = stdout.trimEnd().split('\n')
  assert.deepEqual(args.slice(0, 5), ['chat', '--cli', '--provider', 'custom', '--base-url'])
  assert.match(args[5], /^http:\/\/127\.0\.0\.1:\d+\/v1$/)
  assert.notEqual(args[5], env.GEMINI_WEB_BASE_URL)
  assert.deepEqual(args.slice(6), ['--model', 'fixture', '--reasoning', 'none', '-q', 'two words'])
})

test('lab preparation preserves earlier work and grading ignores candidate tests', async t => {
  const home = temporaryHome(t)
  const runs = join(home, 'runs')
  const run = (...args) => exec(process.execPath, [join(lab, 'lab.mjs'), ...args], {
    env: { PATH: process.env.PATH, HOME: home },
  })
  await run('prepare', runs)
  assert.equal(readFileSync(join(runs, 'hermes', 'TASK.md'), 'utf8'), readFileSync(join(lab, 'fixture', 'TASK.md'), 'utf8'))
  const pi = join(runs, 'pi')
  const file = join(pi, 'windows.test.mjs')
  writeFileSync(file, '// edited locally\n')
  await assert.rejects(run('prepare', runs), /EEXIST/)
  assert.equal(readFileSync(file, 'utf8'), '// edited locally\n')
  await assert.rejects(run('check', pi), /input changed/)
  const source = join(pi, 'windows.mjs')
  const partial = readFileSync(source, 'utf8')
    .replace('last[1] = current[1]', 'last[1] = Math.max(last[1], current[1])')
    .replace('merged.push(current)', 'merged.push(merged.length ? current : [...current])')
  writeFileSync(source, partial)
  await assert.rejects(run('check', pi), /output aliases an input window/)
})

function completion(res, { model, messages, stream_options }, turn, step, content) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  const chunk = (delta, finish_reason = null) => res.write('data: ' + JSON.stringify({
    id: 'completion_' + turn, object: 'chat.completion.chunk', model,
    choices: [{ index: 0, delta, finish_reason }],
  }) + '\n\n')
  chunk({ role: 'assistant' })
  if (step) {
    const args = JSON.stringify(step[1])
    chunk({ tool_calls: [{ index: 0, id: 'call_' + turn, type: 'function',
      function: { name: step[0], arguments: args.slice(0, 9) } }] })
    chunk({ tool_calls: [{ index: 0, function: { arguments: args.slice(9) } }] })
    chunk({}, 'tool_calls')
  } else {
    chunk({ content })
    chunk({}, 'stop')
  }
  if (stream_options?.include_usage) {
    const prompt_tokens = Math.ceil(JSON.stringify(messages).length / 4)
    res.write('data: ' + JSON.stringify({
      id: 'completion_' + turn, object: 'chat.completion.chunk', model, choices: [],
      usage: { prompt_tokens, completion_tokens: 50, total_tokens: prompt_tokens + 50 },
    }) + '\n\n')
  }
  res.end('data: [DONE]\n\n')
}

test('lab compares isolated clients and models and reports usage even when grading fails', async t => {
  const home = temporaryHome(t)
  const runs = join(home, 'runs')
  const env = { HOME: home, PATH: home + ':' + process.env.PATH,
    OPENAI_API_KEY: 'ordinary-key', AIDER_OPENAI_API_KEY: 'other-key',
    GEMINI_WEB_BASE_URL: await endpoint(t, (body, res) => {
      assert.ok(['fixture-neon', 'fixture-other'].includes(body.model))
      assert.equal(body.reasoning_effort, 'high')
      completion(res, body, 1, null, 'OK')
    }, [models[0], { ...models[0], id: 'fixture-other' }]) }
  const run = (...args) => exec(process.execPath, [join(lab, 'lab.mjs'), ...args], { env })
  const script = `#!/usr/bin/env node
const assert = require('node:assert/strict')
const { OPENAI_API_KEY, AIDER_OPENAI_API_KEY, OPENAI_BASE_URL, VIBE_MODELS, VIBE_PROVIDERS } = process.env
const args = process.argv.slice(2)
assert.equal(args.at(-1), require('node:fs').readFileSync('TASK.md', 'utf8'))
let base, key, model
if (VIBE_MODELS) {
  const provider = JSON.parse(VIBE_PROVIDERS)[0]
  const selected = JSON.parse(VIBE_MODELS)[process.env.VIBE_ACTIVE_MODEL]
  assert.equal(selected.provider, provider.name)
  assert.equal(selected.max_context_length, 65536)
  assert.deepEqual(args.slice(0, -1), ['--model', selected.alias, '-p'])
  base = provider.api_base
  key = process.env[provider.api_key_env_var]
  model = selected.name
} else {
  assert.equal(AIDER_OPENAI_API_KEY, OPENAI_API_KEY)
  const name = args[3]
  assert.match(name, /^openai[/]/)
  assert.deepEqual(args.slice(0, -1), ['--openai-api-base', OPENAI_BASE_URL, '--model', name,
    '--weak-model', name, '--editor-model', name, '--no-auto-commits', 'windows.mjs', 'windows.test.mjs', '--message'])
  base = OPENAI_BASE_URL
  key = OPENAI_API_KEY
  model = name.slice(7)
}
fetch(base + '/chat/completions', {
  method: 'POST', headers: { Authorization: 'Bearer ' + key },
  body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Hello' }],
    stream: true, stream_options: { include_usage: true } }),
}).then(r => r.text()).then(text => assert.match(text, /\\[DONE\\]/))
`
  for (const client of ['aider', 'vibe']) writeFileSync(join(home, client), script, { mode: 0o700 })
  const compare = () => run('compare', runs, '--clients', 'aider,vibe', '--models', 'fixture-neon,fixture-other', '--thinking', 'high')
  await assert.rejects(compare(), /input changed/)
  for (const [round, model] of [['1', 'fixture-neon'], ['2', 'fixture-other']]) {
    for (const client of ['aider', 'vibe']) {
      const result = JSON.parse(readFileSync(join(runs, round, client + '.json')))
      assert.ok(result.elapsedMs > 0)
      assert.deepEqual(result, { client, model, thinking: 'high', success: 1, errors: 0,
        cancelled: 0, active: 0, inputTokens: 9, outputTokens: 50, estimatedInput: 0, estimatedOutput: 0,
        elapsedMs: result.elapsedMs, exitCode: 0, signal: null, grade: 'failed' })
    }
  }
  await assert.rejects(compare(), /EEXIST/)
})

test('lab requires a successful primary request for the selected model before grading', async t => {
  const home = temporaryHome(t)
  const runs = join(home, 'runs')
  const cwd = join(runs, '1', 'aider')
  const requests = []
  const env = { HOME: home, PATH: home + ':' + process.env.PATH,
    GEMINI_WEB_BASE_URL: await endpoint(t, (body, res) => {
      requests.push(body.model)
      if (body.messages[0].content === 'unavailable') return res.writeHead(503).end()
      completion(res, body, 1, null, 'OK')
    }),
    GEMINI_WEB_FALLBACK: '1', GEMINI_WEB_FALLBACK_MODEL: 'backup',
    GEMINI_WEB_FALLBACK_BASE_URL: await endpoint(t, () => assert.fail('Lab attempted fallback')),
  }
  const run = (...args) => exec(process.execPath, [join(lab, 'lab.mjs'), ...args], { env })
  writeFileSync(join(home, 'aider'), `#!/usr/bin/env node
const fs = require('node:fs')
fs.writeFileSync('windows.mjs', fs.readFileSync('windows.mjs', 'utf8')
  .replace('last[1] = current[1]', 'last[1] = Math.max(last[1], current[1])')
  .replace('merged.push(current)', 'merged.push([...current])'))
const { OPENAI_BASE_URL, OPENAI_API_KEY, REQUEST } = process.env
if (REQUEST) fetch(OPENAI_BASE_URL + '/chat/completions', {
  method: 'POST', headers: { Authorization: 'Bearer ' + OPENAI_API_KEY },
  body: JSON.stringify({ model: REQUEST === 'other' ? 'fixture-helium' : 'fixture-neon',
    messages: [{ role: 'user', content: REQUEST }], stream: true }),
}).then(r => r.text())
`, { mode: 0o700 })
  await assert.rejects(run('compare', runs, '--clients', 'aider', '--models', 'fixture-neon'), /No successful request/)
  const report = JSON.parse(readFileSync(join(runs, '1', 'aider.json')))
  assert.equal(report.exitCode, 0)
  assert.equal(report.grade, 'skipped')
  assert.equal(report.success, 0)
  await run('check', cwd)
  const trial = () => run('run', cwd, '--model', 'fixture-neon')
  env.REQUEST = 'other'
  await assert.rejects(trial(), /No successful request/)
  env.REQUEST = 'unavailable'
  await assert.rejects(trial(), /No successful request/)
  env.REQUEST = 'ok'
  const { stdout } = await trial()
  assert.equal(JSON.parse(stdout.trim().split('\n').at(-1)).grade, 'passed')
  assert.deepEqual(requests, ['fixture-neon', 'fixture-neon'])
})

const installed = process.env.RUN_INSTALLED === '1'
const longRun = installed || process.env.RUN_LONG === '1'

// A fresh Hermes home starts a separate gateway before the first model request.
function clientDeadline(t, client) {
  if (client !== 'hermes') return { options: { timeout: taskTimeoutMs } }

  const controller = new AbortController()
  function deadline(ms, phase) {
    return setTimeout(() => controller.abort(new Error('Hermes timed out during ' + phase)), ms)
  }

  let timer = deadline(hermesStartupMs, 'startup')
  let started = false
  t.after(() => clearTimeout(timer))
  function onRequest() {
    if (started) return
    started = true
    clearTimeout(timer)
    timer = deadline(taskTimeoutMs, 'the scripted task')
  }
  return { options: { signal: controller.signal }, onRequest }
}

test('Hermes gets a separate cold start budget and cannot extend its task by sending requests', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { options, onRequest } = clientDeadline(t, 'hermes')
  t.mock.timers.tick(150_000)
  assert.equal(options.signal.aborted, false)
  onRequest()
  t.mock.timers.tick(59_999)
  assert.equal(options.signal.aborted, false)
  onRequest()
  t.mock.timers.tick(1)
  assert.match(options.signal.reason.message, /scripted task/)

  const startup = clientDeadline(t, 'hermes')
  t.mock.timers.tick(180_000)
  assert.match(startup.options.signal.reason.message, /startup/)
})

async function runInstalled(client, cwd, env, model, options) {
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  env.GEMINI_WEB_BRIDGE_PORT = String(probe.address().port)
  probe.close()
  await exec(join(import.meta.dirname, 'install.sh'), ['--clients'], { cwd, env })
  const prompt = readFileSync(join(cwd, 'TASK.md'), 'utf8')
  const args = {
    pi: ['--model', 'gemini-web-local/' + model, '--thinking', 'high', '--no-session', '--print'],
    dsh: ['headless', '--patch', join(env.HOME, '.gemini-web-bridge', 'dsh', model + '.yml')],
    hermes: ['chat', '--cli', '--provider', 'gemini-web', '-m', model, '--reasoning', 'high', '-Q', '-q'],
  }
  const entry = join(import.meta.dirname, 'serve.mjs')
  const service = spawn(process.execPath, [entry], { env })
  try {
    await exec(process.execPath, [entry, '--check'], { env })
    const task = exec(client, [...args[client], prompt], { cwd, env, ...options })
    task.child.stdin.end()
    const run = await task
    const grade = await exec(process.execPath, [join(lab, 'lab.mjs'), 'check', cwd], { cwd, env })
    return { stdout: run.stdout + grade.stdout }
  } finally {
    service.kill()
  }
}

function clientEnvironment(client, home) {
  const env = { PATH: process.env.PATH, HOME: home, DSH_HOME: join(home, '.dsh'),
    DSH_TELEMETRY_MODE: 'DISABLED', PI_OFFLINE: '1' }
  if (client === 'hermes') {
    env.HERMES_HOME = join(home, '.hermes')
    // Reuse an installed runtime without provisioning dependencies in the test home.
    const bin = join(process.env.HOME, '.hermes', 'hermes-agent', 'venv', 'bin')
    if (existsSync(join(bin, 'hermes'))) {
      env.PATH = bin + ':' + env.PATH
      env.HERMES_INSTALL_STATE_DIR = join(home, 'install-state')
    }
    mkdirSync(env.HERMES_HOME)
    const existing = installed ? 'model:\n  provider: custom\n  default: original\n  base_url: http://127.0.0.1:1/v1\n' : ''
    // Let the CLI attach before the gateway can shut itself down.
    const settings = `security:
  allow_lazy_installs: false
gateway:
  unmanaged_idle_exit_seconds: ${hermesIdleSeconds}
`
    writeFileSync(join(env.HERMES_HOME, 'config.yaml'), existing + settings)
  }
  return env
}

async function prepareBrokenFixture(home, cwd, env) {
  await exec(process.execPath, [join(lab, 'lab.mjs'), 'prepare', join(home, 'runs')], { env })
  await assert.rejects(exec(process.execPath, ['--test'], { cwd, env }), error =>
    error.stdout.includes('a short reservation') && error.stdout.includes('ERR_ASSERTION'))
  await assert.rejects(exec(process.execPath, [join(lab, 'lab.mjs'), 'check', cwd], { env }), /input changed/)
}

function buildEditSteps(client, cwd) {
  const oldText = 'last[1] = current[1]\n    } else {\n      merged.push(current)'
  const newText = 'last[1] = Math.max(last[1], current[1])\n    } else {\n      merged.push([...current])'
  const file = 'windows.mjs'
  const readArgs = path => client === 'dsh' ? { file_path: path } : { path }
  const source = readArgs(file)
  const edit = client === 'pi' ? { ...source, edits: [{ oldText, newText }] }
    : { ...source, old_string: oldText, new_string: newText }
  const [read, update] = client === 'hermes' ? ['read_file', 'patch'] : ['read', 'edit']
  const steps = [[read, source]]
  if (longRun) {
    for (let i = 0; i < 48; i++) {
      const name = `record-${i}.txt`
      const rows = Array.from({ length: 78 }, (_, j) =>
        `Batch ${i} record ${j}: The reservation extends past the boundary of its containing slot.`)
      writeFileSync(join(cwd, name), rows.join('\n'))
      steps.push([read, readArgs(name)])
    }
  }
  steps.push([update, edit], [read, source])
  return { steps, file, oldText, newText }
}

function sendContextOverflow(res, transport) {
  const error = JSON.stringify({ error: { code: 'context_length_exceeded', message: 'Input limit' } })
  if (transport === 'sse') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    return res.end(': ping\n\ndata: ' + error + '\n\n')
  }
  res.writeHead(400, { 'Content-Type': 'application/json' })
  res.end(error)
}

function scriptedSession(client, selected, steps) {
  const overflows = new Map([[24, 'http'], [40, 'sse']])
  let turn = 0
  let cooldown
  let compaction
  let summaries = 0

  function respond(body, res) {
    const { messages, tools, stream, model, reasoning_effort } = body
    assert.equal(model, selected)
    assert.equal(stream, true)
    const title = client === 'dsh' && !tools?.length &&
      JSON.stringify(messages).includes('Generate the session title from this JSON array')
    if (title) {
      assert.equal(reasoning_effort, 'low')
      return completion(res, body, turn, null, 'Repair schedule')
    }
    if (client === 'pi' && turn === 0) {
      const budget = body.max_completion_tokens ?? body.max_tokens
      assert.ok(budget > 8192 && budget <= 65536)
    }

    const last = messages.at(-1)
    const batch = turn - 1 // The first read is the source file.
    if (longRun && client === 'dsh' && batch === 8) {
      if (!cooldown) {
        cooldown = { start: Date.now(), body }
        return res.writeHead(429, { 'Retry-After': '2' }).end()
      }
      assert.ok(Date.now() - cooldown.start >= 1950)
      assert.deepEqual(body, cooldown.body)
    }

    const transport = longRun && overflows.get(batch)
    if (transport) {
      const history = JSON.stringify(messages)
      if (!compaction) {
        assert.ok(history.includes(`Batch ${batch - 1} record 0`))
        compaction = { originalLength: history.length, marker: 'HANDOFF_' + batch, summarySent: false }
        return sendContextOverflow(res, transport)
      }
      if (!compaction.summarySent) {
        assert.equal(last.role, 'user')
        compaction.summarySent = true
        summaries++
        return completion(res, body, 'summary', null, compaction.marker + ': Fix mergeWindows in windows.mjs and verify it.')
      }
      assert.ok(history.includes(compaction.marker))
      assert.ok(history.length < compaction.originalLength, 'expected a shorter history after compaction')
      compaction = undefined
    }

    if (installed && client === 'dsh') assert.ok([undefined, 'low', 'high'].includes(reasoning_effort))
    else assert.equal(reasoning_effort, 'high')
    if (turn > 0 && !transport) {
      assert.equal(last.role, 'tool')
      assert.equal(last.tool_call_id, 'call_' + turn)
      if (turn === 1) assert.match(JSON.stringify(last.content), /last\[1\] = current\[1\]/)
      if (turn === steps.length) assert.match(JSON.stringify(last.content), /Math.max/)
    }
    const step = steps[turn]
    turn++
    if (step) assert.ok(tools.some(t => t.function.name === step[0]), 'Missing ' + step[0])
    completion(res, body, turn, step, 'FIXTURE_COMPLETE')
  }

  function assertComplete() {
    assert.equal(turn, steps.length + 1)
    assert.equal(summaries, longRun ? 2 : 0)
  }
  return { respond, assertComplete }
}

for (const client of ['pi', 'dsh', 'hermes']) {
  test(client + (longRun ? ' resumes editing after two context overflows' : ' reads, edits and verifies the fixture over SSE'), {
    skip: !longRun && (client === 'hermes' ? process.env.RUN_HERMES !== '1' : process.env.RUN_HARNESSES !== '1'),
  }, async t => {
    const home = temporaryHome(t)
    const cwd = join(home, 'runs', client)
    const env = clientEnvironment(client, home)
    await prepareBrokenFixture(home, cwd, env)
    const { steps, file, oldText, newText } = buildEditSteps(client, cwd)
    const selected = installed ? 'gemini-neon-task' : 'fixture-neon'
    const session = scriptedSession(client, selected, steps)
    const catalog = longRun ? [{ ...models[0], id: selected, context_window: 1048576 }] : models
    const { options, onRequest } = clientDeadline(t, client)
    const url = await endpoint(t, (body, res) => {
      onRequest?.()
      session.respond(body, res)
    }, catalog)
    if (longRun) env.GEMINI_WEB_CONTEXT_LIMIT = '65536'
    env.GEMINI_WEB_BASE_URL = url
    if (client === 'pi' && !installed) {
      const list = await exec(process.execPath, [cli, 'pi', '--model', selected, '--', '--list-models', selected], { cwd, env })
      assert.match(list.stdout, /gemini-web-local\s+fixture-neon\s+65\.5K\s+65\.5K/)
    }
    const { stdout } = installed ? await runInstalled(client, cwd, env, selected, options)
      : await exec(process.execPath, [join(lab, 'lab.mjs'), 'run', cwd, '--model', selected, '--thinking', 'high'],
        { cwd, env, ...options })
    assert.match(stdout, /FIXTURE_COMPLETE/)
    assert.match(stdout, /Independent merge checks passed/)
    if (!installed) {
      const result = JSON.parse(stdout.trim().split('\n').at(-1))
      assert.equal(result.grade, 'passed')
      assert.ok(result.success >= steps.length + 1)
    }
    session.assertComplete()
    assert.equal(readFileSync(join(cwd, file), 'utf8'),
      readFileSync(join(lab, 'fixture', file), 'utf8').replace(oldText, newText))
    const tests = await exec(process.execPath, ['--test'], { cwd, env })
    assert.match(tests.stdout, /a short reservation/)
  })
}

test('exec exposes the selected model and authenticated gateway only to the child', async t => {
  const env = { PATH: process.env.PATH, GEMINI_WEB_BASE_URL: await endpoint(t),
    GEMINI_WEB_API_KEY: 'fixture-secret', GEMINI_WEB_FALLBACK_API_KEY: 'fixture-fallback' }
  const script = `
    const { OPENAI_BASE_URL, OPENAI_API_KEY, OPENAI_MODEL, GEMINI_WEB_API_KEY } = process.env
    if (GEMINI_WEB_API_KEY || process.env.GEMINI_WEB_FALLBACK_API_KEY ||
        ['fixture-secret', 'fixture-fallback'].includes(OPENAI_API_KEY)) process.exit(1)
    const r = await fetch(OPENAI_BASE_URL + '/models', { headers: { Authorization: 'Bearer ' + OPENAI_API_KEY } })
    if ((await r.json()).data.some(m => m.id === OPENAI_MODEL)) console.log(OPENAI_MODEL)
  `
  const result = await exec(process.execPath, [cli, 'exec', '--model', 'fixture-helium', '--',
    process.execPath, '--input-type=module', '-e', script], { env })
  assert.equal(result.stdout.trim(), 'fixture-helium')
})

for (const client of ['codex', 'opencode', 'vibe', 'aider']) {
  const optIn = { vibe: 'RUN_VIBE', aider: 'RUN_AIDER' }[client] ?? 'RUN_CODING_CLIS'
  test(client + ' uses the temporary provider over SSE', { skip: process.env[optIn] !== '1' }, async t => {
    const home = temporaryHome(t)
    const codex = client === 'codex'
    const url = await endpoint(t, (body, res) => {
      assert.equal(body.model, 'fixture-neon')
      assert.equal(body.stream, true)
      assert.equal(codex ? body.reasoning.effort : body.reasoning_effort, 'high')
      if (!codex) return completion(res, body, 1, null, 'BRIDGE_OK')
      const item = { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: 'BRIDGE_OK', annotations: [] }] }
      const response = { id: 'resp_1', object: 'response', model: body.model, status: 'completed', output: [item],
        usage: { input_tokens: 8, output_tokens: 3, total_tokens: 11 } }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const events = [
        { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
        { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
        { type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: 'BRIDGE_OK' },
        { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response },
      ]
      res.end(events.map(e => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join(''))
    }, models, codex ? '/v1/responses' : '/v1/chat/completions')
    const env = { PATH: process.env.PATH, HOME: home, CODEX_HOME: home, XDG_CONFIG_HOME: join(home, '.config'),
      XDG_DATA_HOME: join(home, '.local/share'), XDG_CACHE_HOME: join(home, '.cache'), GEMINI_WEB_BASE_URL: url }
    const args = {
      codex: ['exec', '--skip-git-repo-check', '--ephemeral'],
      opencode: ['run', '--title', 'test'],
      vibe: ['--max-turns', '1', '-p'],
      aider: ['--no-git', '--no-check-update', '--no-analytics', '--no-show-model-warnings', '--message'],
    }[client]
    const settings = 'enable_telemetry = false\nenable_update_checks = false\nactive_model = "mistral-large-4-0"\n'
    if (client === 'vibe') {
      env.VIBE_HOME = join(home, '.vibe')
      env.VIBE_SESSION_LOGGING = '{"enabled":false}'
      mkdirSync(env.VIBE_HOME)
      writeFileSync(join(env.VIBE_HOME, 'config.toml'), settings)
    }
    const run = exec(process.execPath, [cli, client, '--model', 'fixture-neon', '--thinking', 'high', '--', ...args, 'Hello'],
      { cwd: home, env, timeout: 30000 })
    run.child.stdin.end()
    assert.match((await run).stdout, /BRIDGE_OK/)
    if (client === 'vibe') assert.equal(readFileSync(join(env.VIBE_HOME, 'config.toml'), 'utf8'), settings)
  })
}
