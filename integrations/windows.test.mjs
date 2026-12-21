import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
    if (args[0] === 'install') fs.writeFileSync('registered', args[1], { flag: 'wx' })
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

test('Windows installer registers Pi, backs up on refresh and serves the new catalog', {
  skip: process.platform !== 'win32', timeout: 30000,
}, async t => {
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
  const env = { PATH: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot,
    GEMINI_WEB_BASE_URL: 'http://127.0.0.1:' + backend.address().port + '/v1',
    GEMINI_WEB_BRIDGE_PORT: String(probe.address().port) }
  await new Promise(resolve => probe.close(resolve))
  const config = join(home, '.gemini-web-bridge/config.json')
  let initial
  for (const level of ['low', 'high']) {
    model.thinking_levels = [level]
    const server = spawn(process.execPath, [join(here, 'windows.mjs')], { cwd: home, env, stdio: ['ignore', 'pipe', 'inherit'] })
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
