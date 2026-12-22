import { execFileSync } from 'node:child_process'
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  renameSync, rmdirSync, rmSync, writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { localDefault } from './catalog.mjs'
import { advanceCheckout, fetchTarget, inspectCheckout, integrationFile, verifyCheckout } from './checkout.mjs'

const home = homedir()
const gateway = join(home, '.gemini-web-bridge')
const config = join(gateway, 'config.json')
const backend = join(home, '.gemini-web2api/bin/gemini-web2api')
const lock = join(gateway, '.update')
const switching = join(lock, 'switching')
const pendingFile = join(lock, 'next')
const gatewayLabel = 'com.gemini-web.bridge'
const backendInputs = ['build.sh', 'task-thinking.patch']

function run(command, ...args) {
  execFileSync(command, args, { stdio: 'inherit' })
}

function serviceFile(name) {
  if (process.platform === 'darwin') return join(home, 'Library/LaunchAgents', name + '.plist')
  const configHome = process.env.XDG_CONFIG_HOME || join(home, '.config')
  return join(configHome, 'systemd/user', name + '.service')
}

function gatewayChanges(sha) {
  const unit = serviceFile(gatewayLabel)
  if (!existsSync(unit)) return []

  const service = readFileSync(unit, 'utf8')
  const entryPoint = join(gateway, 'serve.mjs')
  if (!service.includes(entryPoint) && !service.includes('%h/.gemini-web-bridge/serve.mjs')) {
    throw new Error('Custom gateway service. Update it manually.')
  }

  const changes = []
  for (const name of ['catalog.mjs', 'provider.mjs', 'serve.mjs']) {
    const file = join(gateway, name)
    if (!lstatSync(file).isFile()) throw new Error('Unexpected gateway file: ' + file)
    const original = readFileSync(file)
    const next = integrationFile(sha, name)
    if (!next.equals(original)) changes.push({ file, original, next })
  }
  console.log('Gateway:', changes.length ? 'refresh required' : 'current')
  return changes
}

function needsBackendUpdate(head, sha) {
  const { url } = JSON.parse(readFileSync(config, 'utf8'))
  if (url !== localDefault || !existsSync(serviceFile('com.gemini-web.backend'))) return false
  if (!lstatSync(backend).isFile()) throw new Error('Unexpected backend executable.')

  const buildScript = integrationFile(sha, 'backend/build.sh').toString()
  const pin = buildScript.match(/^PIN=(v[\d.]+)$/m)?.[1]
  if (!pin) throw new Error('Cannot determine the target backend version.')
  const installed = execFileSync(backend, ['version'], { encoding: 'utf8' }).trim()
  const inputsChanged = head !== sha && backendInputs.some(name => {
    const path = 'backend/' + name
    return !integrationFile(head, path).equals(integrationFile(sha, path))
  })
  const rebuild = installed !== 'Gemini-Web2API ' + pin + '-taskthinking' || inputsChanged
  console.log('Backend:', installed, rebuild ? '→ update to ' + pin : '(current)')
  return rebuild
}

function planServices(head, sha) {
  if (!lstatSync(config).isFile()) throw new Error('Unexpected gateway configuration path.')
  const files = gatewayChanges(sha)
  const updateBackend = needsBackendUpdate(head, sha)
  return { files, updateBackend }
}

function prepareBackend(dir, sha) {
  mkdirSync(dir, { recursive: true })
  for (const name of [...backendInputs, 'update.sh', 'prebuilt.mjs']) {
    const contents = integrationFile(sha, 'backend/' + name)
    writeFileSync(join(dir, name), contents, { mode: 0o700 })
  }
  run(join(dir, 'build.sh'))
}

function restartGateway() {
  if (process.platform === 'darwin') {
    run('launchctl', 'kickstart', '-k', 'gui/' + process.getuid() + '/' + gatewayLabel)
  } else {
    run('systemctl', '--user', 'restart', gatewayLabel + '.service')
  }
  run(process.execPath, join(gateway, 'serve.mjs'), '--check')
}

function replaceFile(file, contents) {
  writeFileSync(pendingFile, contents, { mode: 0o600, flag: 'wx' })
  renameSync(pendingFile, file)
}

function installGateway(files, backups) {
  for (const { file, next, original } of files) {
    if (!readFileSync(file).equals(original)) throw new Error('Gateway file changed during update: ' + file)
    replaceFile(file, next)
    backups.set(file, original)
  }
  restartGateway()
}

function restoreServices(backups, rollbackBackend) {
  if (rollbackBackend) {
    try {
      run(rollbackBackend, '--rollback')
    } catch {
      console.error('Backend rollback failed. Check the service.')
    }
  }
  if (!backups.size) return
  console.error('Restoring previous gateway files.')
  rmSync(pendingFile, { force: true })
  for (const [file, original] of backups) replaceFile(file, original)
  restartGateway()
}

function updateServices(checkout, { files, updateBackend }) {
  const work = mkdtempSync(join(tmpdir(), 'gwb-update-'))
  const backendDir = join(work, 'integrations/backend')
  const idleCheck = join(import.meta.dirname, 'idle.mjs')
  const backups = new Map()
  let rollbackBackend
  try {
    run(process.execPath, idleCheck)
    if (updateBackend) prepareBackend(backendDir, checkout.sha)

    // Block new requests before checking for work that started during the build.
    writeFileSync(switching, String(process.pid))
    run(process.execPath, idleCheck)
    verifyCheckout(checkout)
    if (updateBackend) {
      const updater = join(backendDir, 'update.sh')
      const previousInode = lstatSync(backend).ino
      run(updater)
      // An identical build keeps the installed file and its older rollback copy.
      if (lstatSync(backend).ino !== previousInode) rollbackBackend = updater
    }
    if (files.length) {
      verifyCheckout(checkout)
      installGateway(files, backups)
    }
    advanceCheckout(checkout)
  } catch (error) {
    restoreServices(backups, rollbackBackend)
    throw error
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

function updateInstallation(checkout) {
  mkdirSync(lock, { mode: 0o700 })
  try {
    const plan = planServices(checkout.head, checkout.sha)
    if (plan.updateBackend || plan.files.length) updateServices(checkout, plan)
    else advanceCheckout(checkout)
  } finally {
    rmSync(switching, { force: true })
    rmSync(pendingFile, { force: true })
    rmdirSync(lock)
  }
}

function main(args) {
  if (args.length > 1 || (args.length && args[0] !== '--check')) {
    throw new Error('Use make update or make check-update.')
  }
  const checkout = inspectCheckout()
  const { head, ref, sha, changed } = checkout
  console.log(`Bridge: ${head.slice(0, 10)} → ${ref} (${sha.slice(0, 10)})${changed ? '' : ' (current)'}`)

  const managed = process.platform !== 'win32' && existsSync(config)
  if (managed && !lstatSync(gateway).isDirectory()) throw new Error('Unexpected gateway path.')
  if (args[0] === '--check') {
    if (managed && changed) console.log('Comparing installed services with the local checkout.')
    if (managed) planServices(head, head)
    return
  }

  fetchTarget(checkout)
  if (managed) updateInstallation(checkout)
  else advanceCheckout(checkout)
  console.log('Update complete. Restart any open clients and foreground gateways.')
}

try {
  main(process.argv.slice(2))
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
