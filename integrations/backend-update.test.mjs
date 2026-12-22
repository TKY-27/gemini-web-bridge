import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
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
  script('curl', `if [ "$FAIL" = health ] && [ "$("$ACTIVE" version)" = "Gemini-Web2API new" ]; then
    echo '{"error":"not ready"}'
  else echo '{"data":[]}'
  fi`)
  const restart = `"$ACTIVE" version >> "$HOME/restarts"
    [ "$FAIL" != restart ] || [ "$("$ACTIVE" version)" = "Gemini-Web2API old" ]`
  script('launchctl', `case "$1" in
    print) echo "program = $PROGRAM"; echo "state = running" ;;
    kickstart) ${restart} ;;
    *) exit 1 ;;
  esac`)
  script('systemctl', `case "$2" in
    show) echo "{ path=$PROGRAM ; argv[]=$PROGRAM ; }" ;;
    is-active) exit 0 ;;
    restart) ${restart} ;;
    *) exit 1 ;;
  esac`)
  const env = { HOME: home, PATH: home + ':/usr/bin:/bin', ACTIVE: active, PROGRAM: active }
  const run = (...args) => exec(update, args, { env })
  return { home, env, run, active, previous: active + '.previous', log: join(home, 'restarts') }
}

for (const os of ['Darwin', 'Linux']) {
  test(os + ' backend update preserves auth, skips identical builds and supports rollback', async t => {
    const { home, run, active, previous, log } = fixture(t, os)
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

for (const failure of ['health', 'restart']) {
  test('failed ' + failure + ' restores the prior binary and restarts it', async t => {
    const { env, run, active, previous, log } = fixture(t, 'Linux')
    const original = read(active)
    writeFileSync(previous, 'earlier backup')
    env.FAIL = failure
    await assert.rejects(run(), /Restoring the previous binary/)
    assert.equal(read(active), original)
    assert.equal(read(previous), 'earlier backup')
    assert.equal(read(log), 'Gemini-Web2API new\nGemini-Web2API old\n')
  })
}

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
