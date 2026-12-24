import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { promisify } from 'node:util'
import { windowsClient } from './client.mjs'

const exec = promisify(execFile)
const here = import.meta.dirname

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'bridge test '))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const root = join(home, 'node_modules/@earendil-works/pi-coding-agent')
  mkdirSync(root, { recursive: true })
  writeFileSync(join(home, 'pi.cmd'), 'exit /b 1')
  writeFileSync(join(root, 'package.json'), JSON.stringify({ bin: { pi: 'cli.cjs' } }))
  const script = join(root, 'cli.cjs')
  writeFileSync(script, `const args = process.argv.slice(2)
    const fs = require('node:fs')
    if (args[0] === 'install' && process.env.FAIL_PI) { console.error('Pi install failed'); process.exit(1) }
    if (args[0] === 'install') fs.writeFileSync('registered', args[1], { flag: 'wx' })
    else if (args[0] === 'remove' && fs.readFileSync('registered', 'utf8') === args[1]) fs.unlinkSync('registered')
    else if (args[0] === 'list' && fs.existsSync('registered')) console.log(fs.readFileSync('registered', 'utf8'))
    else console.log(JSON.stringify(args))`)
  return { home, script }
}

test('Windows npm clients receive paths and prompts without cmd interpretation', async t => {
  const { home, script } = fixture(t)
  const [cmd, ...args] = windowsClient('pi', home)
  assert.deepEqual([cmd, ...args], [process.execPath, script])
  const prompt = 'a & b | 50% "example" > out'
  const { stdout } = await exec(cmd, [...args, prompt])
  assert.deepEqual(JSON.parse(stdout), [prompt])
  assert.equal(windowsClient('hermes', home), undefined)
  writeFileSync(join(home, 'hermes.exe'), '')
  assert.deepEqual(windowsClient('hermes', home), [join(home, 'hermes.exe')])
})

async function installer(t) {
  const { home } = fixture(t)
  const dsh = join(home, 'node_modules/@deepseek-ai/dsh')
  mkdirSync(dsh, { recursive: true })
  writeFileSync(join(home, 'dsh.cmd'), 'exit /b 1')
  writeFileSync(join(dsh, 'package.json'), JSON.stringify({ bin: { dsh: 'cli.cjs' } }))
  writeFileSync(join(dsh, 'cli.cjs'), `if (process.argv[3] !== '--dump-default-config') process.exit(1)
    require('node:fs').appendFileSync('profiles', process.argv[2] + ' ')`)
  const model = { id: 'gemini-neon-task', thinking_levels: ['low'] }
  const backend = createServer((req, res) => res.end(JSON.stringify({ data: [model] })))
  backend.listen(0, '127.0.0.1')
  await once(backend, 'listening')
  t.after(() => backend.close())
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const env = { HOME: home, PATH: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot,
    GEMINI_WEB_BASE_URL: 'http://127.0.0.1:' + backend.address().port + '/v1',
    GEMINI_WEB_BRIDGE_PORT: String(probe.address().port) }
  await new Promise(resolve => probe.close(resolve))
  const config = join(home, '.gemini-web-bridge/config.json')
  // Run the installer in an isolated child with the fixture's Windows npm clients on every OS.
  const args = [join(here, 'windows.mjs')]
  if (process.platform !== 'win32') args.unshift('--import', "data:text/javascript,Object.defineProperty(process,'platform',{value:'win32'})")
  return { home, env, args, model, config }
}

test('Windows installer registers Pi, backs up on refresh and serves the new catalog', { timeout: 30000 }, async t => {
  const { home, env, args, model, config } = await installer(t)
  let initial
  for (const level of ['low', 'high']) {
    model.thinking_levels = [level]
    const server = spawn(process.execPath, args, { cwd: home, env, stdio: ['ignore', 'pipe', 'inherit'] })
    try {
      let ready = false
      for await (const line of createInterface({ input: server.stdout })) {
        if (line.startsWith('Gemini Web Bridge listening')) { ready = true; break }
      }
      assert.ok(ready)
      assert.deepEqual(JSON.parse(readFileSync(config)).models[0].efforts, [level])
      if (level === 'low') initial = readFileSync(config)
      assert.match(readFileSync(join(home, 'registered'), 'utf8'), /pi-extension$/)
      assert.equal(readFileSync(join(home, 'profiles'), 'utf8'), 'web headless ')
      assert.match(readFileSync(join(home, '.dsh/profiles/web/cordis.patch.yml'), 'utf8'), /gemini-neon-task/)
      const check = await exec(process.execPath, [join(here, 'serve.mjs'), '--doctor'], { env })
      assert.match(check.stdout, /agree on 1 chat model/)
    } finally {
      if (server.exitCode === null) {
        const exited = once(server, 'exit')
        server.kill()
        await exited
      }
    }
  }
  const backups = join(home, '.gemini-web-bridge/backups')
  const saved = readdirSync(backups, { recursive: true }).filter(path => path.endsWith('config.json'))
  assert.equal(saved.length, 1)
  assert.deepEqual(readFileSync(join(backups, saved[0])), initial)
})

test('Windows setup accepts launch-only clients without registering other providers', { timeout: 15000 }, async t => {
  const { home, env, args, config } = await installer(t)
  for (const name of ['pi.cmd', 'dsh.cmd']) rmSync(join(home, name))
  const clients = ['opencode', 'vibe', 'aider', 'codex']
  for (const client of clients) writeFileSync(join(home, client + '.exe'), '')
  const server = spawn(process.execPath, args, { cwd: home, env, stdio: ['ignore', 'pipe', 'inherit'] })
  const lines = []
  try {
    for await (const line of createInterface({ input: server.stdout })) {
      lines.push(line)
      if (line.startsWith('Gemini Web Bridge listening')) break
    }
    assert.ok(lines.some(line => line.startsWith('Gemini Web Bridge listening')))
  } finally {
    if (server.exitCode === null) {
      const exited = once(server, 'exit')
      server.kill()
      await exited
    }
  }
  assert.ok(existsSync(config))
  for (const name of clients) assert.ok(lines.includes('Run: node integrations/gemini-web.mjs ' + name + ' --model gemini-neon-task'))
  for (const file of ['registered', '.dsh', '.hermes', '.codex']) assert.equal(existsSync(join(home, file)), false)
})

test('Windows setup restores settings after Pi installation or gateway startup fails', { timeout: 15000 }, async t => {
  const { home, env, args, config } = await installer(t)
  const run = overrides => exec(process.execPath, args, { cwd: home, env: { ...env, ...overrides }, timeout: 5000 })
  const profile = join(home, '.dsh/profiles/web/cordis.patch.yml')
  const registered = join(home, 'registered')
  await assert.rejects(run({ FAIL_PI: '1' }), /Pi install failed/)
  assert.ok(!existsSync(config))
  assert.ok(!existsSync(profile))
  assert.ok(!existsSync(join(home, '.dsh/.env')))
  const original = '{"token":"previous","models":[]}\n'
  mkdirSync(join(home, '.gemini-web-bridge'), { recursive: true })
  writeFileSync(config, original)
  writeFileSync(profile, '[] # user settings\n')
  const invalid = { GEMINI_WEB_IDLE_TIMEOUT_MS: '0' }
  await assert.rejects(run(invalid), /Invalid GEMINI_WEB_IDLE_TIMEOUT_MS/)
  assert.equal(readFileSync(config, 'utf8'), original)
  assert.equal(readFileSync(profile, 'utf8'), '[] # user settings\n')
  assert.ok(!existsSync(registered))
  const extension = join(here, 'pi-extension')
  writeFileSync(registered, extension)
  await assert.rejects(run(invalid), /Invalid GEMINI_WEB_IDLE_TIMEOUT_MS/)
  assert.equal(readFileSync(registered, 'utf8'), extension)
})

test('Windows service requires setup and rejects unknown operations before invoking Task Scheduler', {
  skip: process.platform !== 'win32',
}, async t => {
  const { home } = fixture(t)
  // Node needs the real SystemRoot. Omit the scheduler script from this isolated checkout.
  for (const name of ['windows.mjs', 'client.mjs']) copyFileSync(join(here, name), join(home, name))
  const invoke = action => exec(process.execPath, [join(home, 'windows.mjs'), 'service', action], {
    env: { USERPROFILE: home, SystemRoot: process.env.SystemRoot },
  })
  await assert.rejects(invoke('install'), /Run node integrations\/windows.mjs first/)
  await assert.rejects(invoke('start'), /Run node integrations\/windows.mjs first/)
  await assert.rejects(invoke('restart'), /Usage:/)
})

test('Windows task runs at user logon with limited rights and only manages its own checkout', {
  skip: process.platform !== 'win32',
}, async () => {
  // Build real ScheduledTasks definitions. Intercept every operation that touches the scheduler.
  const { stdout } = await exec(join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', String.raw`
      $ErrorActionPreference = 'Stop'
      Import-Module ScheduledTasks
      function Register-ScheduledTask($TaskName, $TaskPath, $Description, $Action, $Trigger, $Principal, $Settings, [switch]$Force) {
        $owner = [Security.Principal.WindowsIdentity]::GetCurrent()
        if ($Force -or $TaskName -ne "Gemini Web Bridge $($owner.User.Value)" -or $TaskPath -ne '\') { throw 'registration' }
        if ($Principal.UserId -ne $owner.Name -or $Principal.LogonType -ne 'Interactive' -or
            $Principal.RunLevel -ne 'Limited' -or $Trigger.UserId -ne $owner.Name) { throw 'principal' }
        if ($Action.Execute -ne $node -or $Action.Arguments -ne 'serve.mjs' -or
            $Action.WorkingDirectory -ne $pwd.Path) { throw 'action' }
        if ($Settings.ExecutionTimeLimit -ne 'PT0S' -or $Settings.MultipleInstances -ne 'IgnoreNew') { throw 'settings' }
        $global:task = @{ Description = $Description; Actions = @($Action); Principal = $Principal; Name = $TaskName; Path = $TaskPath }
      }
      function Get-ScheduledTask($TaskName, $TaskPath) {
        if ($TaskName -ne $global:task.Name -or $TaskPath -ne $global:task.Path) { throw 'wrong task' }
        $global:task
      }
      function Start-ScheduledTask($InputObject) { $global:running = $true }
      function Stop-ScheduledTask($InputObject) { $global:running = $false }
      function Unregister-ScheduledTask($InputObject, [switch]$Confirm) {
        if ($global:running -or $Confirm) { throw 'unsafe removal' }
        $global:task = $null
      }
      $node = 'C:\Program Files\nodejs\node.exe'
      & ./windows-service.ps1 install $node
      & ./windows-service.ps1 start $node
      if (!$running) { throw 'start' }
      & ./windows-service.ps1 stop $node
      if ($running) { throw 'stop' }
      $task.Principal = @{ RunLevel = 'Highest'; LogonType = 'Interactive' }
      try { & ./windows-service.ps1 start $node; throw 'unexpected start' }
      catch { if ($_.Exception.Message -notlike '*permissions*') { throw } }
      $task.Principal.RunLevel = 'Limited'
      & ./windows-service.ps1 start $node
      $task.Actions[0].WorkingDirectory = 'C:\another checkout'
      try { & ./windows-service.ps1 remove $node; throw 'unexpected removal' }
      catch { if ($_.Exception.Message -notlike '*does not belong*') { throw } }
      if (!$running) { throw 'stopped another task' }
      $task.Actions[0].WorkingDirectory = $pwd.Path
      & ./windows-service.ps1 remove $node
      if ($task) { throw 'remove' }
      'verified'
    `], { cwd: here })
  assert.match(stdout, /verified/)
})
