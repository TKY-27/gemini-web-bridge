import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { createRequire } from 'node:module'

const { parse, stringify } = createRequire(new URL('./installer/package.json', import.meta.url))('yaml')

const exec = promisify(execFile)
const read = file => readFileSync(file, 'utf8')
const installer = join(import.meta.dirname, 'install.sh')

async function useFreePort(env) {
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  env.GEMINI_WEB_BRIDGE_PORT = String(probe.address().port)
  probe.close()
}

async function setup(t) {
  const home = mkdtempSync(join(tmpdir(), 'gwb-install-'))
  t.after(() => rmSync(home, { recursive: true }))
  for (const manager of ['launchctl', 'systemctl']) {
    writeFileSync(join(home, manager), '#!/bin/sh\nexit 1\n', { mode: 0o700 })
  }
  for (const cli of ['pi', 'dsh', 'hermes']) {
    writeFileSync(join(home, cli), '#!/bin/sh\nexit 0\n', { mode: 0o700 })
  }
  symlinkSync(process.execPath, join(home, 'node'))
  const models = [
    { id: 'gemini-helium-task', context_length: 1048576, thinking_levels: ['low', 'high'] },
    { id: 'gemini-carbon', available_account_count: 0 }, { id: 'unrelated' },
  ]
  const upstream = createServer((req, res) => {
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: models }))
    assert.equal(req.headers.authorization, undefined)
    res.writeHead(400).end(JSON.stringify({ error: { code: 'context_length_exceeded', message: 'private' } }))
  })
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  t.after(() => upstream.close())
  const env = { HOME: home, TMPDIR: home, PATH: home + ':/usr/bin:/bin',
    GEMINI_WEB_NO_SESSION: '1', GEMINI_WEB_BASE_URL: 'http://127.0.0.1:' + upstream.address().port + '/v1',
    GEMINI_WEB_CONTEXT_LIMIT: '131072' }
  const install = () => exec(installer, ['--clients'], { env })
  return { home, env, install, models, upstream }
}

test('interactive install needs a choice and resumes when the backend becomes ready', { timeout: 15000 }, async t => {
  const { home, env, models, upstream } = await setup(t)
  for (const cli of ['pi', 'dsh', 'hermes']) rmSync(join(home, cli))
  const script = (name, body) => writeFileSync(join(home, name), '#!/bin/sh\n' + body + '\n', { mode: 0o700 })
  script('uname', 'echo Linux')
  script('systemctl', 'exit 1')
  script('curl', 'exit 0')
  script('pi-stub', 'echo "$@" >> "$HOME/pi.log"')
  script('npm', `case "$*" in
    *--global*@earendil-works/pi-coding-agent@*) cp "$HOME/pi-stub" "$HOME/pi" ;;
    *) exit 1 ;;
  esac`)
  const run = choice => {
    // BSD script needs a pipe for stdin. Node's child stdin is a socket.
    const cmd = process.platform === 'darwin' ? 'cat | script -q /dev/null "$installer"' : `script -qec '"$installer"' /dev/null`
    const task = exec('sh', ['-c', cmd], { env: { ...env, installer, SHELL: '/bin/sh' }, timeout: 10000 })
    task.child.stdout.on('data', data => {
      if (data.includes('Install [')) task.child.stdin.write(choice + '\n')
      if (/Cancelled\.|checksum mismatch|Restart your client/.test(data)) task.child.stdin.end()
    })
    return task
  }
  const config = join(home, '.gemini-web-bridge', 'config.json')
  assert.match((await run('q')).stdout, /Cancelled/)
  assert.ok(!existsSync(config) && !existsSync(join(home, 'pi')))
  await assert.rejects(run('3'), error => error.stdout.includes('Hermes installer checksum mismatch'))
  assert.equal(existsSync(config), false)
  const available = models.shift()
  upstream.once('request', () => {
    assert.equal(existsSync(config), false)
    models.push(available)
  })
  await useFreePort(env)
  assert.match((await run('1')).stdout, /Checking automatically[\s\S]*Restart your client/)
  assert.match(read(join(home, 'pi.log')), /install .*pi-extension/)
  assert.equal(JSON.parse(read(config)).models[0].id, 'gemini-helium-task')
  assert.ok(!existsSync(join(home, '.dsh')) && !existsSync(join(home, '.hermes')))
})

test('first install waits for authorized models before changing client settings', async t => {
  const { home, env, models } = await setup(t)
  await useFreePort(env)
  // Keep the test independent of the host's login services.
  writeFileSync(join(home, 'uname'), '#!/bin/sh\necho Linux\n', { mode: 0o700 })
  writeFileSync(join(home, 'systemctl'), '#!/bin/sh\nexit 1\n', { mode: 0o700 })
  const config = join(home, '.gemini-web-bridge', 'config.json')
  const run = () => exec(installer, [], { env })
  models.length = 0
  for (const entry of [null, { id: 'gemini-carbon', available_account_count: 0 }]) {
    if (entry) models.push(entry)
    await assert.rejects(run(), /Google AI plan[\s\S]*Retry the same command/)
    assert.equal(existsSync(config), false)
    assert.equal(existsSync(join(home, '.dsh')), false)
    assert.equal(existsSync(join(home, '.hermes')), false)
  }
  models.push({ id: 'gemini-helium-task', available_account_count: 1 })
  assert.match((await run()).stdout, /Start the gateway manually/)
  const saved = JSON.parse(read(config))
  assert.deepEqual(saved.models.map(m => m.id), ['gemini-helium-task'])
  assert.equal(existsSync(join(home, '.gemini-web2api')), false)
  delete env.GEMINI_WEB_BASE_URL
  const runtime = join(home, '.gemini-web-bridge')
  rmSync(join(runtime, 'gateway-files.json'))
  writeFileSync(join(runtime, 'serve.mjs'), '// previous manual gateway')
  const output = (await run()).stdout
  const backup = output.match(/Previous gateway modules saved under (.+)/)[1]
  assert.equal(read(join(backup, 'serve.mjs')), '// previous manual gateway')
  assert.equal(read(join(runtime, 'serve.mjs')), read(join(import.meta.dirname, 'serve.mjs')))
  assert.equal(read(config), JSON.stringify(saved, null, 2) + '\n')
})

test('a fresh install builds the missing backend and preserves an existing user service', async t => {
  const { home, env } = await setup(t)
  delete env.GEMINI_WEB_BASE_URL
  const script = (path, body) => writeFileSync(join(home, path), '#!/bin/sh\n' + body + '\n', { mode: 0o700 })
  for (const cmd of ['git', 'go', 'pnpm', 'systemctl']) script(cmd, 'exit 0')
  script('uname', 'echo Linux')
  script('curl', '[ -x "$HOME/.gemini-web2api/bin/gemini-web2api" ] || exit 7')
  mkdirSync(join(home, 'integrations/backend'), { recursive: true })
  mkdirSync(join(home, 'integrations/installer/node_modules/yaml'), { recursive: true })
  script('integrations/backend/build.sh', 'mkdir "$HOME/bin" && cp "$HOME/go" "$HOME/bin/gemini-web2api"')
  writeFileSync(join(home, 'integrations/install.sh'), read(installer), { mode: 0o700 })
  for (const file of ['install-gateway.mjs', 'lifecycle.mjs', 'gateway-files.json']) {
    writeFileSync(join(home, 'integrations', file), read(join(import.meta.dirname, file)))
  }
  for (const name of JSON.parse(read(join(home, 'integrations/gateway-files.json')))) {
    if (name !== 'lifecycle.mjs') writeFileSync(join(home, 'integrations', name), '// fixture')
  }
  writeFileSync(join(home, 'integrations/installer/configure.mjs'), 'export function configure() { throw new Error("reached registration") }')
  const run = () => exec(join(home, 'integrations/install.sh'), [], { env })
  await assert.rejects(run(), /reached registration/)
  const service = join(home, '.config/systemd/user/com.gemini-web.backend.service')
  assert.match(read(service), /--listen 127\.0\.0\.1:18007/)
  writeFileSync(service, 'custom service')
  script('curl', 'exit 7')
  await assert.rejects(run(), /Existing backend service/)
  assert.equal(read(service), 'custom service')
})

test('a busy endpoint or missing client stops installation before any service is changed', async t => {
  const { home, env } = await setup(t)
  delete env.GEMINI_WEB_BASE_URL
  writeFileSync(join(home, 'curl'), '#!/bin/sh\nexit 28\n', { mode: 0o700 })
  await assert.rejects(exec(installer, [], { env }), /Check the existing service/)
  for (const cli of ['pi', 'dsh', 'hermes']) rmSync(join(home, cli))
  await assert.rejects(exec(installer, [], { env }), /Install Pi, DSH, Hermes, Codex CLI, OpenCode, Mistral Vibe or Aider first/)
  assert.equal(existsSync(join(home, '.gemini-web2api')), false)
  assert.equal(existsSync(join(home, '.gemini-web-bridge')), false)
})

test('persistent registration merges providers, preserves defaults and is repeatable', async t => {
  const { home, env, install } = await setup(t)
  env.DSH_HOME = join(home, 'custom dsh')
  const profile = name => join(env.DSH_HOME, 'profiles', name, 'cordis.patch.yml')
  for (const name of ['web', 'headless', 'desktop']) mkdirSync(join(env.DSH_HOME, 'profiles', name), { recursive: true })
  const active = '- id: agent-default-model\n  config:\n    provider: other\n    model: original\n'
  writeFileSync(profile('web'), active + '- id: llm-pi-ai\n  config:\n    providers:\n      other:\n        baseURL: https://example.com/v1\n')
  writeFileSync(profile('headless'), '# defaults\n[]\n')
  writeFileSync(profile('desktop'), '- id: custom\n')
  const dotenv = join(env.DSH_HOME, '.env')
  writeFileSync(dotenv, 'OTHER=value')
  env.HERMES_HOME = join(home, 'custom home')
  mkdirSync(env.HERMES_HOME)
  const hermes = join(env.HERMES_HOME, 'config.yaml')
  const original = 'model: original\nproviders:\n  other:\n    base_url: https://example.com/v1\n'
  writeFileSync(hermes, original)
  await install()
  const files = [profile('web'), profile('headless'), profile('desktop'), hermes, dotenv]
  const first = files.map(read)
  assert.ok(first[0].startsWith(active))
  assert.match(first[0], /other:\n +baseURL: https:\/\/example.com\/v1/)
  assert.doesNotMatch(first[1], /agent-default-model/)
  assert.match(first[2], /id: custom/)
  for (const file of first.slice(0, 3)) assert.match(file, /initialDelayMs: 1500/)
  assert.ok(first[3].startsWith(original))
  assert.match(first[4], /^OTHER=value\nGEMINI_WEB_BRIDGE_TOKEN=[\w-]+\n$/)
  for (const file of first.slice(0, 4)) {
    assert.match(file, /127\.0\.0\.1:18008\/v1/)
    assert.match(file, /gemini-helium-task/)
    assert.match(file, /131072/)
    assert.doesNotMatch(file, /gemini-carbon|unrelated|apiKeyEnv: HOME/)
  }
  for (const file of first.slice(0, 3)) assert.match(file, /maxTokens: 65536/)
  assert.doesNotMatch(first[3], /maxTokens:/)
  assert.equal(statSync(dotenv).mode & 0o777, 0o600)
  assert.equal(statSync(hermes).mode & 0o777, 0o600)
  await install()
  assert.deepEqual(files.map(read), first)
})

test('reconnect refreshes generated limits and ports but keeps model overrides', async t => {
  const { home, env, install, models } = await setup(t)
  models[0].max_tokens = 8192
  await install()
  const web = join(home, '.dsh/profiles/web/cordis.patch.yml')
  const dsh = parse(read(web))
  const entry = dsh[0].config.providers['gemini-web-local'].models[0]
  entry.name = 'My model'
  entry.maxTokens = 24000
  writeFileSync(web, stringify(dsh))
  const file = join(home, '.hermes/config.yaml')
  const hermes = parse(read(file))
  const route = hermes.providers['gemini-web']
  route.discover_models = false
  route.context_length = 98304
  route.models[entry.id].context_length = 65536
  writeFileSync(file, stringify(hermes))

  delete models[0].max_tokens
  delete env.GEMINI_WEB_CONTEXT_LIMIT
  env.GEMINI_WEB_BRIDGE_PORT = '18018'
  const config = join(home, '.gemini-web-bridge/config.json')
  const legacy = JSON.parse(read(config))
  delete legacy.registered
  writeFileSync(config, JSON.stringify(legacy))
  rmSync(join(home, 'dsh'))
  await install()
  await install()
  assert.match(read(web), /18008/)
  writeFileSync(join(home, 'dsh'), '#!/bin/sh\nexit 0\n', { mode: 0o700 })
  await install()
  const updated = parse(read(web))[0].config.providers['gemini-web-local']
  assert.equal(updated.baseURL, 'http://127.0.0.1:18018/v1')
  assert.equal(updated.models[0].contextWindow, 1048576)
  assert.equal(updated.models[0].name, 'My model')
  assert.equal(updated.models[0].maxTokens, 24000)
  assert.match(read(join(home, '.dsh/profiles/headless/cordis.patch.yml')), /maxTokens: 65536/)
  assert.deepEqual(parse(read(file)).providers['gemini-web'], { ...route, base_url: updated.baseURL })
})

test('Pi registration checks the checkout path and resolves symlinks', async t => {
  const { home, env, install } = await setup(t)
  const alias = join(home, 'renamed repo')
  mkdirSync(alias)
  symlinkSync(import.meta.dirname, join(alias, 'integrations'))
  writeFileSync(join(home, 'pi'), '#!/bin/sh\nif [ "$1" = list ]; then echo "    $LISTED"; else echo "$1" >> "$HOME/actions"; fi\n')
  env.LISTED = join(home, 'old/gemini-web-bridge/integrations/pi-extension')
  await install()
  env.LISTED = join(alias, 'integrations/pi-extension')
  await install()
  assert.equal(read(join(home, 'actions')), 'install\n')
})

test('migrate direct connections while retaining the selected DSH model', async t => {
  const { home, install } = await setup(t)
  const root = join(home, '.dsh', 'profiles', 'web')
  mkdirSync(root, { recursive: true })
  const file = join(root, 'cordis.patch.yml')
  writeFileSync(file, '- id: llm-pi-ai\n  config:\n    providers:\n      gemini-web-local:\n        baseURL: http://127.0.0.1:18007/v1\n        apiKeyEnv: HOME\n- id: agent-default-model\n  config:\n    model: gemini-helium-task\n')
  mkdirSync(join(home, '.hermes'))
  const hermes = join(home, '.hermes', 'config.yaml')
  writeFileSync(hermes, 'providers:\n  gemini-web:\n    api: http://127.0.0.1:18007/v1\n')
  await install()
  assert.match(read(file), /model: gemini-helium-task/)
  assert.match(read(file), /apiKeyEnv: GEMINI_WEB_BRIDGE_TOKEN/)
  assert.match(read(hermes), /base_url: http:\/\/127.0.0.1:18008\/v1/)
  assert.doesNotMatch(read(hermes), /18007/)
})

test('a concurrent DSH edit stops installation before any planned settings are saved', async t => {
  const { home, install } = await setup(t)
  const root = join(home, '.dsh')
  const web = join(root, 'profiles/web/cordis.patch.yml')
  mkdirSync(join(root, 'profiles/web'), { recursive: true })
  writeFileSync(web, '[]\n')
  writeFileSync(join(home, 'dsh'), `#!/bin/sh
if [ "$1" = headless ]; then
  echo '# edited during installation' >> "$HOME/.dsh/profiles/web/cordis.patch.yml"
fi
`)
  await assert.rejects(install(), /Configuration changed during installation: .*cordis\.patch\.yml/)
  assert.equal(read(web), '[]\n# edited during installation\n')
  assert.ok(!existsSync(join(root, '.env')))
  assert.ok(!existsSync(join(home, '.gemini-web-bridge/config.json')))
})

test('invalid or conflicting Hermes routes leave all client settings intact', async t => {
  const { home, install } = await setup(t)
  mkdirSync(join(home, '.hermes'))
  const file = join(home, '.hermes', 'config.yaml')
  for (const yaml of ['providers: [', 'providers:\n  gemini-web:\n    base_url: https://example.com/v1\n']) {
    writeFileSync(file, yaml)
    await assert.rejects(install(), /Invalid YAML|Another endpoint/)
    assert.equal(read(file), yaml)
    assert.equal(existsSync(join(home, '.dsh', '.env')), false)
  }
})

test('installer refuses to replace a symlinked Hermes config', async t => {
  const { home, install } = await setup(t)
  const original = join(home, 'shared.yaml')
  writeFileSync(original, 'model: custom\n')
  mkdirSync(join(home, '.hermes'))
  symlinkSync(original, join(home, '.hermes', 'config.yaml'))
  await assert.rejects(install(), /Refusing to replace symlink/)
  assert.equal(read(original), 'model: custom\n')
})

test('the installed service authenticates clients and normalizes overflow only for its own models', { timeout: 10000 }, async t => {
  const { env, home, install, models } = await setup(t)
  delete models[0].context_length
  delete env.GEMINI_WEB_CONTEXT_LIMIT
  await useFreePort(env)
  await install()
  const service = spawn(process.execPath, [join(import.meta.dirname, 'serve.mjs')], { env })
  t.after(() => service.kill())
  await once(service.stdout, 'data')
  const { token, port } = JSON.parse(read(join(home, '.gemini-web-bridge', 'config.json')))
  const base = 'http://127.0.0.1:' + port + '/v1'
  assert.equal((await fetch(base + '/models')).status, 401)
  const headers = { authorization: 'Bearer ' + token }
  const { data } = await (await fetch(base + '/models', { headers })).json()
  assert.deepEqual(data.map(m => m.id), ['gemini-helium-task'])
  assert.equal(data[0].max_tokens, 65536)
  assert.ok(!('context_window' in data[0]))
  assert.doesNotMatch(read(join(home, '.dsh/profiles/web/cordis.patch.yml')), /contextWindow:/)
  assert.doesNotMatch(read(join(home, '.hermes/config.yaml')), /context_length:/)
  const chat = model => fetch(base + '/chat/completions', {
    headers, method: 'POST', body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }),
  })
  const lock = join(home, '.gemini-web-bridge/.update')
  mkdirSync(lock)
  writeFileSync(join(lock, 'switching'), String(process.pid))
  assert.equal((await chat('gemini-helium-task')).status, 503)
  rmSync(lock, { recursive: true })
  const reply = await (await chat('gemini-helium-task')).json()
  assert.equal(reply.error.code, 'context_length_exceeded')
  assert.doesNotMatch(reply.error.message, /private/)
  assert.match((await (await chat('unrelated')).json()).error.message, /Unknown model/)
})

test('doctor detects changed levels and model IDs even if the count stays the same', async t => {
  const { env, install, models } = await setup(t)
  await useFreePort(env)
  await install()
  delete env.GEMINI_WEB_CONTEXT_LIMIT
  const file = join(import.meta.dirname, 'serve.mjs')
  const service = spawn(process.execPath, [file], { env })
  try {
    await once(service.stdout, 'data')
    const check = () => exec(process.execPath, [file, '--doctor'], { env })
    const healthy = (await check()).stdout
    assert.match(healthy, /agree on 1 chat model/)
    assert.match(healthy, /Requests waiting for a rate limit reset: 0/)
    models[0].thinking_levels = ['low']
    await assert.rejects(check(), /out of date: gemini-helium-task/)
    models[0].id = 'gemini-neon-task'
    await assert.rejects(check(), /out of date: gemini-neon-task/)
  } finally {
    service.kill()
  }
})

test('reconnect refuses a customized service before registration or restart', async t => {
  const { env, home, install } = await setup(t)
  await useFreePort(env)
  await install()
  const mac = process.platform === 'darwin'
  const units = join(home, mac ? 'Library/LaunchAgents' : '.config/systemd/user')
  mkdirSync(units, { recursive: true })
  const unit = join(units, 'com.gemini-web.bridge' + (mac ? '.plist' : '.service'))
  const custom = mac ? '{"Label":"custom"}' : '[Service]\nEnvironment=LOCAL_PREFERENCE=true\n'
  writeFileSync(unit, custom)
  writeFileSync(join(home, 'uname'), '#!/bin/sh\necho ' + (mac ? 'Darwin' : 'Linux') + '\n', { mode: 0o700 })
  writeFileSync(join(home, mac ? 'launchctl' : 'systemctl'), `#!/bin/sh
[ "$2" = show-environment ] || echo "$@" >> "$HOME/actions"
`, { mode: 0o700 })
  const config = join(home, '.gemini-web-bridge/config.json')
  const saved = read(config)
  await useFreePort(env)
  await assert.rejects(exec(installer, ['--connect'], { env }), /Custom gateway service/)
  assert.equal(read(unit), custom)
  assert.equal(read(config), saved)
  assert.ok(!existsSync(join(home, 'actions')))
})

test('installation refuses to overwrite a gateway config edited during discovery', async t => {
  const { home, install, upstream } = await setup(t)
  const dir = join(home, '.gemini-web-bridge')
  mkdirSync(dir)
  const file = join(dir, 'config.json')
  upstream.once('request', () => writeFileSync(file, '{"port":19099}'))
  await assert.rejects(install(), /Configuration changed during installation/)
  assert.equal(read(file), '{"port":19099}')
  assert.equal(existsSync(join(home, '.dsh/.env')), false)
})

for (const client of ['codex', 'opencode', 'vibe', 'aider']) {
  test(client + ' alone can provision the gateway without client registration', async t => {
    const { home, env, install } = await setup(t)
    for (const cli of ['pi', 'dsh', 'hermes']) rmSync(join(home, cli))
    writeFileSync(join(home, client), '#!/bin/sh\necho "started ' + client + '"\n', { mode: 0o700 })
    const { stdout } = await install()
    const command = stdout.split('\n').find(line => line.startsWith('Run: node '))
    assert.equal(command, 'Run: node integrations/gemini-web.mjs ' + client + ' --model gemini-helium-task')
    const args = command.slice('Run: node '.length).split(' ')
    const run = await exec(process.execPath, args, { env, cwd: join(import.meta.dirname, '..') })
    assert.equal(run.stdout.trim(), 'started ' + client)
    if (client === 'codex') assert.match(stdout, /codex-profile/)
    assert.ok(existsSync(join(home, '.gemini-web-bridge/config.json')))
    for (const dir of ['.codex', '.config', '.vibe', '.aider.conf.yml', '.dsh', '.hermes']) {
      assert.equal(existsSync(join(home, dir)), false)
    }
  })
}

test('a user service boots solely from installed modules and a failed reconnect restores its config', async t => {
  const { home, env } = await setup(t)
  await useFreePort(env)
  const mac = process.platform === 'darwin'
  const gateway = join(home, '.gemini-web-bridge')
  env.UNIT = join(home, mac ? 'Library/LaunchAgents/com.gemini-web.bridge.plist' : '.config/systemd/user/com.gemini-web.bridge.service')
  writeFileSync(join(home, mac ? 'launchctl' : 'systemctl'), `#!/bin/sh
case "$1 $2" in
  "print "*) echo "path = $UNIT"; echo "$HOME/.gemini-web-bridge/serve.mjs" ;;
  "--user show") echo "FragmentPath=$UNIT"; echo DropInPaths=; echo NeedDaemonReload=no ;;
  "bootstrap "*|"--user enable") echo START_FIXTURE ;;
  "kickstart "*|"--user restart")
    if [ ! -f "$HOME/failed" ]; then touch "$HOME/failed"; exit 1; fi ;;
  "--user daemon-reload"|"--user show-environment") exit 0 ;;
  *) exit 1 ;;
esac
`)
  const task = exec(installer, ['--connect'], { env, timeout: 15000 })
  let service
  t.after(() => service?.kill())
  task.child.stdout.on('data', chunk => {
    if (chunk.includes('START_FIXTURE')) service = spawn(process.execPath, [join(gateway, 'serve.mjs')], { env })
  })
  await task
  assert.ok(service)
  assert.ok(existsSync(env.UNIT))
  const config = join(gateway, 'config.json')
  const saved = read(config)
  const { token, port } = JSON.parse(saved)
  const response = await fetch('http://127.0.0.1:' + port + '/v1/models', { headers: { authorization: 'Bearer ' + token } })
  assert.equal((await response.json()).data[0].id, 'gemini-helium-task')
  const clients = ['.dsh/profiles/web/cordis.patch.yml', '.dsh/profiles/headless/cordis.patch.yml', '.hermes/config.yaml']
    .map(name => join(home, name))
  const original = clients.map(read)
  await useFreePort(env)
  await assert.rejects(exec(installer, ['--connect'], { env }), /Restoring previous settings/)
  assert.equal(read(config), saved)
  assert.deepEqual(clients.map(read), original)
  assert.ok(existsSync(join(home, 'failed')))
  assert.ok(!existsSync(join(gateway, '.update')))
})

test('a failed first start undoes new settings, restores previous files and keeps intervening edits', async t => {
  const { home, env } = await setup(t)
  await useFreePort(env)
  const mac = process.platform === 'darwin'
  env.UNIT = join(home, mac ? 'Library/LaunchAgents/com.gemini-web.bridge.plist' : '.config/systemd/user/com.gemini-web.bridge.service')
  const hermes = join(home, '.hermes/config.yaml')
  mkdirSync(join(home, '.hermes'))
  writeFileSync(hermes, 'model: original\n')
  const dotenv = join(home, '.dsh/.env')
  mkdirSync(join(home, '.dsh'))
  writeFileSync(dotenv, '')
  writeFileSync(join(home, mac ? 'launchctl' : 'systemctl'), `#!/bin/sh
case "$1 $2" in
  "--user show-environment"|"--user daemon-reload"|"--user disable") exit 0 ;;
  "--user show") echo "FragmentPath=$UNIT"; echo DropInPaths=; echo NeedDaemonReload=no ;;
  "bootstrap "*|"--user enable")
    echo '# user edit' > "$HOME/.dsh/profiles/web/cordis.patch.yml"
    exit 1 ;;
  *) exit 1 ;;
esac
`)
  await assert.rejects(exec(installer, ['--connect'], { env }), /Could not restore .*web\/cordis.patch.yml/)
  assert.equal(read(join(home, '.dsh/profiles/web/cordis.patch.yml')), '# user edit\n')
  assert.equal(read(hermes), 'model: original\n')
  assert.equal(read(dotenv), '')
  assert.ok(!existsSync(join(home, '.dsh/profiles/headless/cordis.patch.yml')))
  assert.ok(!existsSync(env.UNIT))
  for (const name of ['config.json', 'serve.mjs', 'gateway-files.json', '.update']) {
    assert.ok(!existsSync(join(home, '.gemini-web-bridge', name)))
  }
})

test('Ctrl+C during interactive model discovery releases the installation lock', async t => {
  const { home, env, models } = await setup(t)
  models.length = 0
  const cmd = process.platform === 'darwin' ? 'cat | script -q /dev/null "$installer"' : `script -qec '"$installer"' /dev/null`
  const task = exec('sh', ['-c', cmd], { env: { ...env, installer, SHELL: '/bin/sh' }, timeout: 10000 })
  task.child.stdout.on('data', data => {
    if (data.includes('Checking automatically')) task.child.stdin.end('\x03')
  })
  const result = await task.catch(error => error)
  assert.match(result.stdout, /Checking automatically/)
  assert.ok(!result.killed)
  assert.ok(!existsSync(join(home, '.gemini-web-bridge/.update')))
  assert.ok(!existsSync(join(home, '.gemini-web-bridge/config.json')))
})
