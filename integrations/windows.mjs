import { execFileSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { windowsClient } from './client.mjs'

const here = import.meta.dirname
const installer = join(here, 'installer')
const run = (cmd, args) => execFileSync(cmd, args, { stdio: 'inherit' })
const npm = (...args) => execFileSync('cmd.exe', ['/d', '/c', 'npm.cmd', ...args], { cwd: installer, stdio: 'inherit' })

async function chooseClient() {
  if (!process.stdin.isTTY) throw new Error('Add Pi, DSH, Hermes, Codex CLI, OpenCode, Mistral Vibe or Aider to PATH.')
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  let choice
  try {
    choice = await rl.question('No client found. Install globally with npm? [1] Pi, [2] DSH, [Enter] Cancel: ')
  } finally {
    rl.close()
  }
  if (!['1', '2'].includes(choice)) return
  const [name, pkg] = choice === '1' ? ['pi', '@earendil-works/pi-coding-agent@1.10.0'] : ['dsh', '@deepseek-ai/dsh@0.2.2-rc.5']
  npm('install', '--global', '--ignore-scripts', '--engine-strict', pkg)
  if (!windowsClient(name)) throw new Error('Add the npm global directory to PATH and reopen the terminal.')
  return name
}

function registerPiExtension() {
  const [cmd, ...args] = windowsClient('pi')
  const extension = realpathSync(join(here, 'pi-extension'))
  const paths = execFileSync(cmd, [...args, 'list'], { encoding: 'utf8' }).split(/\r?\n/).map(s => s.trim())
  if (paths.some(p => p && existsSync(p) && realpathSync(p) === extension)) return
  run(cmd, [...args, 'install', extension])
  return () => run(cmd, [...args, 'remove', extension])
}

function service(action) {
  if (['install', 'start'].includes(action) && !existsSync(join(homedir(), '.gemini-web-bridge/config.json'))) {
    throw new Error('Run node integrations/windows.mjs first, then stop the foreground gateway with Ctrl+C.')
  }
  const powershell = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')
  run(powershell, ['-NoProfile', '-NonInteractive', '-File', join(here, 'windows-service.ps1'), action, process.execPath])
  if (action === 'start') run(process.execPath, [join(here, 'serve.mjs'), '--check'])
}

async function install() {
  if (process.platform !== 'win32') throw new Error('Use make install on macOS or Linux.')
  const [command, action] = process.argv.slice(2)
  if (process.argv.length === 4 && command === 'service' && ['install', 'start', 'stop', 'remove'].includes(action)) {
    return service(action)
  }
  if (command !== undefined) throw new Error('Usage: node integrations/windows.mjs [service install|start|stop|remove]')
  if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('Install Node.js 24 or newer with npm.')
  if (process.env.GEMINI_WEB_API_KEY) throw new Error('Use the one-shot launcher for a backend requiring a key.')

  const { findCindyDatabases } = await import('./cindy.mjs')
  const clients = ['pi', 'dsh', 'hermes'].filter(name => windowsClient(name))
  if (findCindyDatabases().length) clients.push('cindy')
  const launchers = ['codex', 'opencode', 'vibe', 'aider'].filter(name => windowsClient(name))
  if (!clients.length && !launchers.length) {
    const client = await chooseClient()
    if (!client) return
    clients.push(client)
  }
  if (!existsSync(join(installer, 'node_modules', 'yaml'))) npm('ci', '--ignore-scripts', '--no-audit', '--no-fund')
  const { configure } = await import('./installer/configure.mjs')
  const rollback = await configure(['--foreground', '--install', ...clients, ...launchers])
  let removePi
  try {
    if (clients.includes('pi')) removePi = registerPiExtension()
    await import('./serve.mjs')
  } catch (error) {
    rollback()
    try {
      removePi?.()
    } catch {
      console.error('Could not undo Pi registration. Check pi list.')
    }
    throw error
  }
  if (clients.length) console.log('Restart your client and choose Gemini Web.')
  console.log('Keep this terminal open. Press Ctrl+C to stop the gateway.')
}

install().catch(error => {
  if (error.status == null) console.error(error.message)
  process.exitCode = 1
})
