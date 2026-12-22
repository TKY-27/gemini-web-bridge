import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { promisify } from 'node:util'
import { execFile, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
  const { home, cwd, update, env } = fixture(t)
  const gateway = join(home, '.gemini-web-bridge')
  const mac = process.platform === 'darwin'
  const units = join(home, mac ? 'Library/LaunchAgents' : '.config/systemd/user')
  mkdirSync(units, { recursive: true })
  mkdirSync(gateway)
  let status = { active: 1, waiting: 0 }
  const server = createServer((req, res) => res.end(JSON.stringify(status)))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const saved = JSON.stringify({ url: 'http://127.0.0.1:9000/v1', contextLimit: '64000', port: server.address().port, token: 'fixture' })
  const config = join(gateway, 'config.json')
  writeFileSync(config, saved)
  const names = ['catalog.mjs', 'provider.mjs', 'serve.mjs']
  for (const name of names) writeFileSync(join(gateway, name), '// original\n')
  writeFileSync(join(units, 'com.gemini-web.bridge' + (mac ? '.plist' : '.service')), join(gateway, 'serve.mjs'))
  const log = join(home, 'restarts')
  writeFileSync(join(home, mac ? 'launchctl' : 'systemctl'), `#!/bin/sh
head -n 1 "$HOME/.gemini-web-bridge/serve.mjs" >> "$HOME/restarts"
grep -q original "$HOME/.gemini-web-bridge/serve.mjs"
`, { mode: 0o700 })
  const apply = () => promisify(execFile)(process.execPath, [script], { cwd, env, timeout: 15000 })
  return { update, apply, env, log, saved, config, gateway, cwd, names, setStatus(value) { status = value } }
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
  const { apply, log, saved, config, gateway, cwd, names, setStatus } = await managedGateway(t)
  setStatus({ active: 0, waiting: 0 })
  await assert.rejects(apply(), /Restoring previous gateway files/)
  assert.ok(!existsSync(join(gateway, '.update')))
  assert.equal(read(log), read(join(cwd, 'integrations/serve.mjs')).split('\n')[0] + '\n// original\n')
  for (const name of names) assert.equal(read(join(gateway, name)), '// original\n')
  assert.equal(read(config), saved)
})
