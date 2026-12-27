import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const read = file => readFileSync(file, 'utf8')

function fixture(t, os) {
  const home = mkdtempSync(join(tmpdir(), 'backend update-'))
  t.after(() => rmSync(home, { recursive: true }))
  const service = join(home, '.gemini-web2api')
  const active = join(service, 'bin/gemini-web2api')
  const update = join(home, 'integrations/backend/update.sh')
  for (const dir of ['bin', 'integrations/backend', '.gemini-web2api/bin', '.gemini-web2api/auth']) {
    mkdirSync(join(home, dir), { recursive: true })
  }
  copyFileSync(join(import.meta.dirname, 'backend/update.sh'), update)
  const script = (file, cmd) => writeFileSync(join(home, file), '#!/bin/sh\n' + cmd + '\n', { mode: 0o700 })
  script('.gemini-web2api/bin/gemini-web2api', 'echo Gemini-Web2API old')
  script('bin/gemini-web2api', 'echo Gemini-Web2API new')
  symlinkSync(process.execPath, join(home, 'node'))
  script('uname', 'echo ' + os)
  script('sleep', 'exit 0')
  script('curl', `for url do :; done
  if [ "$url" = http://127.0.0.1:18007/readyz ]; then
    if [ "$FAIL" = timeout ]; then exit 28
    elif [ "$FAIL" = invalid ]; then echo '{}'
    elif [ "$FAIL" = legacy ]; then echo 'Not found'; echo 404; exit 0
    elif [ "$FAIL" = lost ]; then
      if [ "$("$ACTIVE" version)" = "Gemini-Web2API old" ]; then echo '{"accounts":1,"available":0}'
      else echo '{"accounts":0,"available":0}'; fi
    elif [ "$GUEST_ONLY" = yes ]; then echo '{"status":"ready","accounts":0,"available":0}'
    elif [ "$FAIL" != guest ] || [ "$("$ACTIVE" version)" = "Gemini-Web2API old" ]; then
      echo '{"status":"ready","accounts":1,"available":1}'
    else echo '{"status":"ready","accounts":1,"available":0}'
    fi
    echo 200
  elif [ "$FAIL" = health ] && [ "$("$ACTIVE" version)" = "Gemini-Web2API new" ]; then
    echo '{"error":"not ready"}'
  else echo '{"data":[]}'
  fi`)
  const restart = `"$ACTIVE" version >> "$HOME/restarts"
    [ "$FAIL" != restart ] || [ "$("$ACTIVE" version)" = "Gemini-Web2API old" ]`
  const plist = join(home, 'Library/LaunchAgents/com.gemini-web.backend.plist')
  mkdirSync(join(home, 'Library/LaunchAgents'), { recursive: true })
  writeFileSync(plist, 'managed')
  script('plutil', 'case "$2" in Label) echo com.gemini-web.backend ;; ProgramArguments.0) echo "$ACTIVE" ;; esac')
  script('launchctl', `case "$1" in
    print) [ ! -f "$HOME/unloaded" ] || exit 1
      echo "path = $PLIST"; echo "program = $PROGRAM"; echo "state = running" ;;
    bootout) [ "$3" = "$PLIST" ] && [ ! -f "$HOME/unloaded" ] && touch "$HOME/unloaded" ;;
    bootstrap) [ "$3" = "$PLIST" ] && [ -f "$HOME/unloaded" ] || exit 1
      ${restart} || exit 1
      rm "$HOME/unloaded" ;;
    *) exit 1 ;;
  esac`)
  script('systemctl', `case "$2" in
    show) echo "{ path=$PROGRAM ; argv[]=$PROGRAM ; }" ;;
    is-active) exit 0 ;;
    restart) ${restart} ;;
    *) exit 1 ;;
  esac`)
  const env = { HOME: home, PATH: home + ':/usr/bin:/bin', ACTIVE: active, PROGRAM: active, PLIST: plist }
  const run = (...args) => exec(update, args, { env })
  return { home, env, run, active, previous: active + '.previous', log: join(home, 'restarts') }
}

for (const os of ['Darwin', 'Linux']) {
  test(os + ' backend update preserves auth, skips identical builds and supports rollback', async t => {
    const { home, env, run, active, previous, log } = fixture(t, os)
    if (os === 'Linux') env.GUEST_ONLY = 'yes'
    const auth = join(home, '.gemini-web2api/auth/account')
    writeFileSync(auth, 'untouched')
    const original = read(active)
    const next = read(join(home, 'bin/gemini-web2api'))
    await run()
    await run()
    assert.equal(read(active), next)
    assert.equal(read(previous), original)
    assert.equal(read(log), 'Gemini-Web2API new\n')
    await run('--rollback')
    assert.equal(read(active), original)
    assert.equal(read(previous), next)
    assert.equal(read(auth), 'untouched')
  })
}

test('an unreadable account baseline stops the switch, but an older backend without readyz can upgrade', async t => {
  const { env, run, active, log } = fixture(t, 'Linux')
  const original = read(active)
  for (const failure of ['timeout', 'invalid']) {
    env.FAIL = failure
    await assert.rejects(run(), /Cannot verify registered accounts/)
    assert.equal(read(active), original)
    assert.equal(existsSync(log), false)
  }
  env.FAIL = 'legacy'
  assert.match((await run()).stderr, /no \/readyz endpoint/)
  assert.notEqual(read(active), original)
})

for (const failure of ['health', 'restart', 'guest', 'lost']) {
  test('failed ' + failure + ' restores the prior binary and restarts it', async t => {
    const { home, env, run, active, previous, log } = fixture(t, 'Linux')
    const auth = join(home, '.gemini-web2api/auth/account')
    writeFileSync(auth, 'untouched')
    const original = read(active)
    writeFileSync(previous, 'earlier backup')
    env.FAIL = failure
    await assert.rejects(run(), /Restoring the previous binary/)
    assert.equal(read(auth), 'untouched')
    assert.equal(read(active), original)
    assert.equal(read(previous), 'earlier backup')
    assert.equal(read(log), 'Gemini-Web2API new\nGemini-Web2API old\n')
  })
}

test('macOS reloads the old service if bootstrap fails and refuses a different plist', async t => {
  const { env, run, active, log } = fixture(t, 'Darwin')
  const original = read(active)
  env.FAIL = 'restart'
  await assert.rejects(run(), /Restoring the previous binary/)
  assert.equal(read(active), original)
  assert.equal(read(log), 'Gemini-Web2API new\nGemini-Web2API old\n')
  env.PLIST += '.other'
  await assert.rejects(run(), /managed service definition/)
  assert.equal(read(active), original)
})

test('unmanaged services and symlinked backups are left alone', async t => {
  const { env, run, active, previous, log } = fixture(t, 'Darwin')
  const original = read(active)
  env.PROGRAM = active + '-custom'
  await assert.rejects(run(), /No managed/)
  env.PROGRAM = active
  symlinkSync(active, previous)
  await assert.rejects(run(), /Invalid rollback path/)
  assert.equal(read(active), original)
  assert.equal(existsSync(log), false)
})

test('a corrupted release download cannot replace a working backend', async t => {
  const { home, env } = fixture(t, 'Linux')
  const dir = join(home, 'integrations/backend')
  for (const name of ['build.sh', 'prebuilt.mjs', 'task-thinking.patch']) {
    copyFileSync(join(import.meta.dirname, 'backend', name), join(dir, name))
  }
  // The fixture must match the current backend inputs regardless of the published release hash.
  const inputHash = createHash('sha256').update(Buffer.concat(
    ['build.sh', 'task-thinking.patch'].map(name => readFileSync(join(dir, name))),
  )).digest('hex')
  const prebuilt = join(dir, 'prebuilt.mjs')
  const source = read(prebuilt)
  const pattern = /const buildInputsSha256 = '[^']+'/
  assert.match(source, pattern, 'fixture could not locate buildInputsSha256')
  writeFileSync(prebuilt, source.replace(pattern, `const buildInputsSha256 = '${inputHash}'`))
  const existing = join(home, 'bin/gemini-web2api')
  const before = read(existing)
  writeFileSync(join(home, 'curl'), `#!/bin/sh
while [ "$1" != -o ]; do shift; done
echo broken > "$2"
`)
  await assert.rejects(exec(join(dir, 'build.sh'), [], { env: { ...env, PREBUILT: '1' } }), /checksum mismatch/)
  assert.equal(read(existing), before)
})

test('only the updater holding the gateway lock can roll back while the gateway is down', async t => {
  const { home, run, active } = fixture(t, 'Linux')
  const original = read(active)
  await run()
  const gateway = join(home, '.gemini-web-bridge')
  const lock = join(gateway, '.update')
  mkdirSync(lock, { recursive: true })
  writeFileSync(join(gateway, 'config.json'), '{}')
  const owner = join(lock, 'switching')
  writeFileSync(owner, 'other')
  await assert.rejects(run('--rollback'), /Another bridge update/)
  assert.notEqual(read(active), original)
  writeFileSync(owner, String(process.pid))
  await run('--rollback')
  assert.equal(read(active), original)
})

test('manual rollback can tolerate a stopped gateway but never a rejected token', async t => {
  const { home, env, run, active } = fixture(t, 'Linux')
  const original = read(active)
  await run()
  for (const file of ['idle.mjs', 'catalog.mjs']) {
    copyFileSync(join(import.meta.dirname, file), join(home, 'integrations', file))
  }
  const server = createServer((req, res) => res.writeHead(401).end())
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const gateway = join(home, '.gemini-web-bridge')
  mkdirSync(gateway)
  const config = { port: server.address().port, token: 'fixture' }
  writeFileSync(join(gateway, 'config.json'), JSON.stringify(config))
  env.ASSUME_IDLE = '1'
  await assert.rejects(run('--rollback'), /rejected the saved token/)
  server.close()
  await once(server, 'close')
  delete env.ASSUME_IDLE
  await assert.rejects(run('--rollback'), /Gateway unreachable/)
  env.ASSUME_IDLE = '1'
  await run('--rollback')
  assert.equal(read(active), original)
})
