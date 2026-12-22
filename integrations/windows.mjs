import { execFileSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { windowsClient } from './client.mjs'

const here = import.meta.dirname
const installer = join(here, 'installer')
const run = (cmd, args) => execFileSync(cmd, args, { stdio: 'inherit' })
const npm = (...args) => execFileSync('cmd.exe', ['/d', '/c', 'npm.cmd', ...args], { cwd: installer, stdio: 'inherit' })

async function chooseClient() {
  if (!process.stdin.isTTY) throw new Error('Install Pi, DSH or Codex with npm or put hermes.exe on PATH.')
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
  if (!paths.some(p => p && existsSync(p) && realpathSync(p) === extension)) run(cmd, [...args, 'install', extension])
}

async function install() {
  if (process.platform !== 'win32') throw new Error('Use make install on macOS or Linux.')
  if (process.argv.length !== 2) throw new Error('Usage: node integrations/windows.mjs')
  if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('Install Node.js 24 or newer with npm.')
  if (process.env.GEMINI_WEB_API_KEY) throw new Error('Use the one-shot launcher for a backend requiring a key.')

  const clients = ['pi', 'dsh', 'hermes', 'codex'].filter(name => windowsClient(name))
  if (!clients.length) {
    const client = await chooseClient()
    if (!client) return
    clients.push(client)
  }
  if (!existsSync(join(installer, 'node_modules', 'yaml'))) npm('ci', '--ignore-scripts', '--no-audit', '--no-fund')
  run(process.execPath, [join(installer, 'configure.mjs'), '--foreground', '--install', ...clients])
  if (clients.includes('pi')) registerPiExtension()
  if (clients.includes('codex')) console.log('Codex: node integrations/gemini-web.mjs codex-profile --model ID')
  console.log('Restart your client and choose Gemini Web. Keep this terminal open. Press Ctrl+C to stop the gateway.')
  await import('./serve.mjs')
}

install().catch(error => {
  if (error.status == null) console.error(error.message)
  process.exitCode = 1
})
