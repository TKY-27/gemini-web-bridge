import assert from 'node:assert/strict'
import { hash } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { promisify } from 'node:util'
import { execFile, execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

const root = join(import.meta.dirname, '..')
const script = join(import.meta.dirname, 'update.mjs')
const read = file => readFileSync(file, 'utf8')

function fixture(t, tag) {
  const home = mkdtempSync(join(tmpdir(), 'bridge update '))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const cwd = join(home, 'client')
  const origin = join(home, 'origin')
  const env = { HOME: home, PATH: home + ':' + process.env.PATH, GIT_CONFIG_NOSYSTEM: '1' }
  const run = (dir, cmd, ...args) => execFileSync(cmd, args, {
    cwd: dir, env, encoding: 'utf8', stdio: 'pipe', timeout: 20000,
  }).trim()
  const git = (...args) => run(cwd, 'git', ...args)
  const remote = (...args) => run(origin, 'git', ...args)
  run(home, 'git', 'clone', '--quiet', '--bare', '--no-tags', root, origin)
  remote('update-ref', 'refs/heads/main', 'HEAD')
  if (tag) remote('tag', tag)
  run(home, 'git', 'clone', '--quiet', '--depth', '1', '--branch', tag || 'main', pathToFileURL(origin).href, cwd)
  const update = (...args) => run(cwd, process.execPath, script, ...args)
  function publishCommit() {
    const parent = remote('rev-parse', 'refs/heads/main')
    const tree = remote('rev-parse', parent + '^{tree}')
    const sha = remote('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid',
      'commit-tree', tree, '-p', parent, '-m', 'Next release')
    remote('update-ref', 'refs/heads/main', sha)
    return sha
  }
  return { home, cwd, git, remote, update, env, publishCommit }
}

test('check is read-only and updates refuse local work or a feature branch', t => {
  const { cwd, home, git, update } = fixture(t)
  const file = join(cwd, 'notes')
  writeFileSync(file, 'keep')
  assert.match(update('--check'), /refs\/heads\/main/)
  assert.throws(() => update(), /local files/)
  assert.equal(read(file), 'keep')
  rmSync(file)
  git('switch', '-c', 'feature')
  assert.throws(() => update(), /Switch to main/)
  assert.equal(git('branch', '--show-current'), 'feature')
  assert.ok(!existsSync(join(home, '.gemini-web-bridge')))
})

test('main advances to the remote commit only after update', t => {
  const { git, update, publishCommit } = fixture(t)
  const before = git('rev-parse', 'HEAD')
  const latest = publishCommit()
  assert.ok(update('--check').includes(latest.slice(0, 10)))
  assert.equal(git('rev-parse', 'HEAD'), before)
  update()
  assert.equal(git('rev-parse', 'HEAD'), latest)
  assert.equal(git('branch', '--show-current'), 'main')
})

for (const [tag, latest] of [['v1.0.0', 'v1.9.0'], ['v1.0.0-beta.1', 'v2.0.0-beta.10']]) {
  test(tag + ' selects the newest compatible tag in a shallow checkout', t => {
    const { git, remote, update, publishCommit } = fixture(t, tag)
    const releaseCommit = publishCommit()
    for (const name of ['v1.9.0', 'v1.9.0-rc.3', 'v2.0.0-beta.2', 'v2.0.0-beta.10', 'v3-broken']) {
      remote('tag', name, releaseCommit)
    }
    assert.ok(update('--check').includes('refs/tags/' + latest + ' '))
    assert.equal(git('tag'), tag)
    update()
    assert.equal(git('rev-parse', 'HEAD'), releaseCommit)
    assert.ok(git('tag').split('\n').includes(latest))
    remote('tag', '-d', latest)
    assert.throws(() => update(), /missing or changed/)
  })
}

async function managedGateway(t) {
  const { home, cwd, update, env, git, remote } = fixture(t)
  env.GEMINI_WEB_NO_SESSION = '1'
  const modules = JSON.parse(read(join(import.meta.dirname, 'gateway-files.json')))
  for (const name of ['gateway-files.json', ...modules]) {
    copyFileSync(join(import.meta.dirname, name), join(cwd, 'integrations', name))
  }
  git('add', 'integrations')
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'Runtime')
  remote('fetch', cwd, 'main:main')
  const gateway = join(home, '.gemini-web-bridge')
  const mac = process.platform === 'darwin'
  const units = join(home, mac ? 'Library/LaunchAgents' : '.config/systemd/user')
  mkdirSync(units, { recursive: true })
  mkdirSync(gateway)
  let status = { active: 1, waiting: 0 }
  const id = 'gemini-helium-task'
  const models = [{ id, name: id, input: ['text'], efforts: [] }]
  const server = createServer((req, res) => {
    res.end(JSON.stringify(req.url === '/v1/models' ? { data: [{ id }] } : status))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const saved = JSON.stringify({ url: 'http://127.0.0.1:9000/v1', contextLimit: '64000', port: server.address().port, token: 'fixture', models })
  const config = join(gateway, 'config.json')
  writeFileSync(config, saved)
  const names = ['catalog.mjs', 'provider.mjs', 'serve.mjs']
  for (const name of names) writeFileSync(join(gateway, name), '// original\n')
  const unit = join(units, 'com.gemini-web.bridge' + (mac ? '.plist' : '.service'))
  writeFileSync(unit, mac ? JSON.stringify({
    Label: 'com.gemini-web.bridge', RunAtLoad: true, KeepAlive: true,
    ProgramArguments: ['/usr/bin/node', join(gateway, 'serve.mjs')], StandardErrorPath: join(gateway, 'bridge.err.log'),
  }) : `[Unit]
Description=Gemini Web Bridge
[Service]
ExecStart="/usr/bin/node" "%h/.gemini-web-bridge/serve.mjs"
Restart=on-failure
[Install]
WantedBy=default.target
`)
  const log = join(home, 'restarts')
  env.UNIT = unit
  for (const name of ['launchctl', 'systemctl']) writeFileSync(join(home, name), `#!/bin/sh
case "$1 $2" in
  "print "*) echo "path = $UNIT"; echo "$HOME/.gemini-web-bridge/serve.mjs"; exit 0 ;;
  "--user show") echo "FragmentPath=$UNIT"; echo DropInPaths=; echo NeedDaemonReload=no; exit 0 ;;
  "bootout "*|"--user disable"|"--user daemon-reload") echo "$@" >> "$HOME/restarts"; exit 0 ;;
esac
head -n 1 "$HOME/.gemini-web-bridge/serve.mjs" >> "$HOME/restarts"
[ "$FAIL" != 1 ] || grep -q original "$HOME/.gemini-web-bridge/serve.mjs"
`, { mode: 0o700 })
  const run = file => promisify(execFile)(process.execPath, [file], { cwd, env, timeout: 15000 })
  const apply = () => run(script)
  const uninstall = () => run(join(import.meta.dirname, 'uninstall.mjs'))
  return { update, apply, uninstall, server, env, log, saved, config, gateway, cwd, names, modules, unit, setStatus(value) { status = value } }
}

test('busy and unverified gateways prevent restarts, including legacy cooldowns', async t => {
  const { update, apply, env, log, setStatus } = await managedGateway(t)
  assert.match(update('--check'), /Gateway: refresh required/)
  assert.ok(!existsSync(log))
  await assert.rejects(apply(), /Gateway busy/)
  setStatus({ waiting: 0 })
  await assert.rejects(apply(), /Older gateway/)
  env.ASSUME_IDLE = '1'
  setStatus({ waiting: 1 })
  await assert.rejects(apply(), /Gateway busy/)
  assert.ok(!existsSync(log))
})

test('gateway restart failure restores the old files and preserves external backend settings', async t => {
  const { apply, log, env, saved, config, gateway, cwd, names, modules, setStatus } = await managedGateway(t)
  env.FAIL = '1'
  setStatus({ active: 0, waiting: 0 })
  await assert.rejects(apply(), /Restoring previous gateway files/)
  assert.ok(!existsSync(join(gateway, '.update')))
  assert.equal(read(log), read(join(cwd, 'integrations/serve.mjs')).split('\n')[0] + '\n// original\n')
  for (const name of names) assert.equal(read(join(gateway, name)), '// original\n')
  for (const name of [...modules.filter(name => !names.includes(name)), 'gateway-files.json']) assert.ok(!existsSync(join(gateway, name)))
  assert.equal(read(config), saved)
})

test('a three-file installation upgrades, verifies the installed runtime and uninstalls only managed files', async t => {
  const { apply, update, uninstall, log, gateway, cwd, config, saved, setStatus, modules, unit, env } = await managedGateway(t)
  setStatus({ active: 0, waiting: 0 })
  await apply()
  for (const name of modules) assert.equal(read(join(gateway, name)), read(join(cwd, 'integrations', name)))
  assert.match(update('--check'), /Gateway: current/)
  await apply()
  assert.equal(read(log).trim(), read(join(cwd, 'integrations/serve.mjs')).split('\n')[0])
  assert.equal(read(config), saved)

  const backend = join(env.HOME, '.gemini-web2api')
  mkdirSync(backend)
  writeFileSync(join(backend, 'user-data'), 'keep')
  const custom = join(gateway, 'monitor.mjs')
  writeFileSync(custom, '// local edit')
  await assert.rejects(apply(), /modified gateway file/)
  setStatus({ active: 1, waiting: 0 })
  await assert.rejects(uninstall(), /Gateway busy/)
  assert.ok(existsSync(unit))
  setStatus({ active: 0, waiting: 0 })
  await uninstall()
  assert.match(read(log), /bootout|disable --now/)
  assert.equal(read(custom), '// local edit')
  assert.equal(read(config), saved)
  assert.equal(read(join(backend, 'user-data')), 'keep')
  for (const name of modules.filter(name => name !== 'monitor.mjs')) assert.ok(!existsSync(join(gateway, name)))
  assert.ok(!existsSync(unit))
  assert.match((await uninstall()).stdout, /No managed gateway/)
})

test('retired modules are protected against edits and restored on failed upgrades', async t => {
  const { apply, gateway, env, setStatus } = await managedGateway(t)
  setStatus({ active: 0, waiting: 0 })
  await apply()
  const receipt = join(gateway, 'gateway-files.json')
  const retired = join(gateway, 'retired.mjs')
  const hashes = JSON.parse(read(receipt))
  hashes['retired.mjs'] = hash('sha256', 'original')
  writeFileSync(receipt, JSON.stringify(hashes))
  writeFileSync(retired, 'edited')
  await assert.rejects(apply(), /modified gateway file/)
  assert.equal(read(retired), 'edited')
  writeFileSync(retired, 'original')
  env.FAIL = '1'
  await assert.rejects(apply(), /Restoring previous gateway files/)
  assert.equal(read(retired), 'original')
  assert.deepEqual(JSON.parse(read(receipt)), hashes)
  delete env.FAIL
  await apply()
  assert.ok(!existsSync(retired))
  assert.ok(!Object.hasOwn(JSON.parse(read(receipt)), 'retired.mjs'))
})

test('a lock, symlink or mismatched service prevents changes to the installation', async t => {
  const { apply, uninstall, env, unit, gateway, config, saved, log, setStatus } = await managedGateway(t)
  setStatus({ active: 0, waiting: 0 })
  const lock = join(gateway, '.update')
  mkdirSync(lock)
  await assert.rejects(uninstall(), /EEXIST/)
  await assert.rejects(apply(), /EEXIST/)
  rmSync(lock, { recursive: true })
  const file = join(gateway, 'catalog.mjs')
  rmSync(file)
  symlinkSync(config, file)
  await assert.rejects(apply(), /Unexpected file/)
  await assert.rejects(uninstall(), /Unexpected file/)
  rmSync(file)
  env.UNIT = unit + '.other'
  await assert.rejects(uninstall(), /Custom or stale/)
  await assert.rejects(apply(), /Custom or stale/)
  assert.ok(existsSync(unit))
  assert.equal(read(join(gateway, 'serve.mjs')), '// original\n')
  assert.equal(read(config), saved)
  assert.ok(!existsSync(log))
})

test('manual upgrades require a stopped gateway and retain unverified legacy modules', async t => {
  const { apply, unit, gateway, server, log, config, saved, cwd, modules } = await managedGateway(t)
  rmSync(unit)
  await assert.rejects(apply(), /Stop the foreground gateway/)
  assert.equal(read(join(gateway, 'serve.mjs')), '// original\n')
  await new Promise(resolve => server.close(resolve))
  const { stdout } = await apply()
  const backup = stdout.match(/Previous gateway modules saved under (.+)/)[1]
  assert.equal(read(join(backup, 'serve.mjs')), '// original\n')
  for (const name of modules) assert.equal(read(join(gateway, name)), read(join(cwd, 'integrations', name)))
  assert.equal(read(config), saved)
  assert.ok(!existsSync(log))
  for (const name of [...modules, 'gateway-files.json']) rmSync(join(gateway, name))
  await apply()
  assert.ok(!existsSync(join(gateway, 'serve.mjs')))
})

test('gateway updates keep an installed variant with matching backend inputs', async t => {
  const { env, config, saved, update, unit, cwd } = await managedGateway(t)
  const bin = join(env.HOME, '.gemini-web2api/bin')
  mkdirSync(bin, { recursive: true })
  const binary = join(bin, 'gemini-web2api')
  const service = unit.replace('com.gemini-web.bridge', 'com.gemini-web.backend')
  writeFileSync(service, process.platform === 'darwin'
    ? JSON.stringify({ ProgramArguments: [binary] })
    : '[Service]\nExecStart="%h/.gemini-web2api/bin/gemini-web2api" --listen 127.0.0.1:18007 --auth local\n')
  writeFileSync(config, JSON.stringify({ ...JSON.parse(saved), url: 'http://127.0.0.1:18007/v1' }))
  const revision = hash('sha256', read(join(cwd, 'integrations/backend/task-thinking.patch'))).slice(0, 12)
  const pin = read(join(cwd, 'integrations/backend/build.sh')).match(/^PIN=(.*)$/m)[1]
  const setVersion = suffix => writeFileSync(binary, '#!/bin/sh\necho Gemini-Web2API ' + pin + '-taskthinking' + suffix + '\n', { mode: 0o700 })
  for (const suffix of ['', '+example']) {
    setVersion('.' + revision + suffix)
    assert.match(update('--check'), /Backend: .* \(current\)/)
    setVersion(suffix)
    assert.match(update('--check'), /Backend: .* → update/)
    setVersion('.old' + suffix)
    assert.match(update('--check'), /Backend: .* → update/)
  }
})
