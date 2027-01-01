import { execFileSync } from 'node:child_process'
import { hash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { localDefault } from './catalog.mjs'
import { advanceCheckout, fetchTarget, inspectCheckout, integrationFile, verifyCheckout } from './checkout.mjs'
import {
  applyFiles, blockRequests, checkDirectory, config, gateway, gatewayChanges, legacy, managedService, readOwned, receipt,
  restartGateway, restoreFiles, run, serviceFile, verifyService, withLock,
} from './lifecycle.mjs'
import { installSessionServices, sessionServicesPlan } from './session-service.mjs'

const backend = join(homedir(), '.gemini-web2api/bin/gemini-web2api')
const backendInputs = ['build.sh', 'task-thinking.patch']

function needsBackendUpdate(head, sha, url) {
  if (url !== localDefault) return false
  const service = readOwned(serviceFile('com.gemini-web.backend'))
  if (!service) return false
  const managed = process.platform === 'darwin'
    ? JSON.parse(execFileSync('plutil', ['-convert', 'json', '-o', '-', '--', '-'], { input: service })).ProgramArguments?.[0] === backend
    : service.toString().includes('\nExecStart="%h/.gemini-web2api/bin/gemini-web2api" --listen 127.0.0.1:18007 ')
  if (!managed) return false
  const info = lstatSync(backend)
  if (!info.isFile() || info.uid !== process.getuid()) throw new Error('Unexpected backend executable.')

  const buildScript = integrationFile(sha, 'backend/build.sh').toString()
  const pin = buildScript.match(/^PIN=(v[\d.]+)$/m)?.[1]
  if (!pin) throw new Error('Cannot determine the target backend version.')
  const installed = execFileSync(backend, ['version'], { encoding: 'utf8' }).trim()
  const inputsChanged = head !== sha && backendInputs.some(name => {
    const path = 'backend/' + name
    return !integrationFile(head, path).equals(integrationFile(sha, path))
  })
  // A prior git pull can change the patch without changing the upstream pin or checkout HEAD.
  const revision = hash('sha256', integrationFile(sha, 'backend/task-thinking.patch')).slice(0, 12)
  const standard = 'Gemini-Web2API ' + pin + '-taskthinking.' + revision
  const variant = installed.startsWith(standard + '+')
  const rebuild = inputsChanged || (installed !== standard && !variant)
  if (rebuild && installed.includes('-taskthinking') && installed.includes('+')) {
    console.warn('Backend inputs changed. The standard build will replace the plugin. Reinstall a matching plugin after the update.')
  }
  console.log('Backend:', installed, rebuild ? '→ update to ' + pin + '-taskthinking.' + revision : '(current)')
  return rebuild
}

function planServices(head, sha) {
  const settings = readOwned(config)
  const service = managedService()
  if (!service && !readOwned(receipt) && !legacy.every(name => readOwned(join(gateway, name)))) return { files: [] }
  const files = gatewayChanges(name => integrationFile(sha, name), 'legacy')
  console.log('Gateway:', files.length ? 'refresh required' : 'current')
  const updateBackend = service && needsBackendUpdate(head, sha, JSON.parse(settings).url)
  const session = service ? sessionServicesPlan() : null
  if (session?.enabled) {
    if (session.skipped) console.log('Browser session:', session.installed ? 'refresh skipped (Chrome not found)' : 'skipped (Chrome not found)')
    else if (session.needed) console.log('Browser session:', session.reason === 'refresh' ? 'refresh required' : 'install required')
    else console.log('Browser session: current')
  }
  return { files, updateBackend, settings, service, session }
}

function prepareBackend(dir, sha) {
  mkdirSync(dir, { recursive: true })
  for (const name of [...backendInputs, 'update.sh', 'prebuilt.mjs']) {
    const contents = integrationFile(sha, 'backend/' + name)
    writeFileSync(join(dir, name), contents, { mode: 0o700 })
  }
  run(join(dir, 'build.sh'))
}

async function updateManual(checkout, { files, settings }) {
  const { port } = JSON.parse(settings)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid gateway port.')
  const guard = createServer(socket => socket.destroy()).listen(port, '127.0.0.1')
  const backups = []
  try {
    await once(guard, 'listening')
    verifyCheckout(checkout)
    if (!settings.equals(readOwned(config)) || managedService()) throw new Error('Gateway settings changed during update.')
    applyFiles(files, backups)
    advanceCheckout(checkout)
  } catch (error) {
    restoreFiles(backups)
    if (error.code === 'EADDRINUSE') throw new Error('Stop the foreground gateway before updating its installed modules.')
    throw error
  } finally {
    guard.close()
  }
}

async function updateServices(checkout, { files, updateBackend, settings, service }) {
  const work = mkdtempSync(join(tmpdir(), 'gwb-update-'))
  const backendDir = join(work, 'integrations/backend')
  const idleCheck = join(import.meta.dirname, 'idle.mjs')
  const backups = []
  let rollbackBackend
  try {
    run(process.execPath, idleCheck)
    if (updateBackend) prepareBackend(backendDir, checkout.sha)

    // Block new requests before checking for work that started during the build.
    if (!settings.equals(readOwned(config))) {
      throw new Error('Gateway settings changed during update.')
    }
    blockRequests()
    verifyService(service)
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
      applyFiles(files, backups)
      restartGateway()
    }
    advanceCheckout(checkout)
  } catch (error) {
    if (rollbackBackend) {
      try {
        run(rollbackBackend, '--rollback')
      } catch {
        console.error('Backend rollback failed. Check the service.')
      }
    }
    restoreFiles(backups)
    if (backups.length) {
      verifyService(service)
      restartGateway()
    }
    throw error
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

async function main(args) {
  if (args.length > 1 || (args.length && args[0] !== '--check')) {
    throw new Error('Use make update or make check-update.')
  }
  const checkout = inspectCheckout()
  const { head, ref, sha, changed } = checkout
  console.log(`Bridge: ${head.slice(0, 10)} → ${ref} (${sha.slice(0, 10)})${changed ? '' : ' (current)'}`)

  const managed = process.platform !== 'win32' && existsSync(config)
  if (managed) checkDirectory()
  if (args[0] === '--check') {
    if (managed && changed) console.log('Comparing installed services with the local checkout.')
    if (managed) planServices(head, head)
    return
  }

  fetchTarget(checkout)
  if (managed) {
    let sessionNeeded = false
    await withLock(async () => {
      const plan = planServices(head, sha)
      if (!plan.updateBackend && !plan.files.length && !plan.session?.needed) return advanceCheckout(checkout)
      if (!plan.service) return updateManual(checkout, plan)
      await updateServices(checkout, plan)
      sessionNeeded = Boolean(plan.session?.needed)
    })
    if (sessionNeeded) {
      try {
        const result = await installSessionServices({ optional: true, wait: false, json: true })
        if (result.error) console.error('Browser session keepalive: ' + result.error)
        else if (result.pending) console.log('Browser session: sign in to Gemini in the dedicated Chrome window, then run "make keepalive".')
        else if (result.signedIn) {
          const snap = result.keepalive?.snapshot
          console.log('Browser session: active' + (snap ? ` (${snap.availableAccounts}/${snap.totalAccounts} account(s)).` : '.'))
        }
      } catch (error) {
        console.error('Browser session services: ' + error.message)
      }
    }
  } else advanceCheckout(checkout)
  console.log('Update complete. Restart any open clients and foreground gateways.')
}

try {
  await main(process.argv.slice(2))
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
