import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { configure } from './installer/configure.mjs'
import {
  applyFiles, blockRequests, config, gateway, gatewayChanges, label, mac, managedService,
  readOwned, removeService, restartGateway, restoreFiles, run, serviceDefinition, unit, verifyService, withLock,
} from './lifecycle.mjs'

async function install(args) {
  const manual = args.includes('--manual')
  const service = args.includes('--service')
  const previous = readOwned(config)
  const existing = service && managedService()
  const migrate = existing ? 'legacy' : previous && 'reconnect'
  const files = service
    ? gatewayChanges(name => readFileSync(join(import.meta.dirname, name)), migrate)
    : []
  if (existing) {
    if (manual) throw new Error('Cannot reach your gateway service manager.')
    verifyService(existing)
    blockRequests()
  }
  const options = args.filter(arg => arg !== '--manual')
  if (service && !existing) options.push('--foreground')
  const rollback = await configure(options)
  if (!service) return false
  const backups = []
  let created
  let started = false
  let restarting = false
  try {
    applyFiles(files, backups)
    if (manual) {
      console.log('Start the gateway manually: node "' + join(gateway, 'serve.mjs') + '"')
      return false
    }
    if (existing) {
      verifyService(existing)
      restarting = true
      restartGateway()
    } else {
      mkdirSync(dirname(unit), { recursive: true })
      const definition = serviceDefinition()
      writeFileSync(unit, definition, { mode: 0o600, flag: 'wx' })
      created = definition
      if (mac) {
        run('launchctl', 'bootstrap', 'gui/' + process.getuid(), unit)
        started = true
      } else {
        run('systemctl', '--user', 'daemon-reload')
        verifyService(created)
        started = true
        run('systemctl', '--user', 'enable', '--now', label + '.service')
      }
      run(process.execPath, join(gateway, 'serve.mjs'), '--check')
    }
  } catch (error) {
    console.error('Restoring previous settings.')
    rollback()
    if (started) removeService(created)
    else if (created && created.equals(readOwned(unit))) rmSync(unit)
    restoreFiles(backups)
    if (restarting) {
      verifyService(existing)
      restartGateway()
    }
    throw error
  }
  return true
}

let installSession = false
try {
  mkdirSync(gateway, { recursive: true, mode: 0o700 })
  await withLock(async () => {
    installSession = await install(process.argv.slice(2))
  })
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
  installSession = false
}

if (installSession && (mac || process.platform === 'linux') &&
    !/^(1|true|yes)$/i.test(process.env.GEMINI_WEB_NO_SESSION ?? '')) {
  try {
    const { installSessionServices } = await import('./session-service.mjs')
    await installSessionServices({ optional: true })
  } catch (error) {
    console.error('Browser session services: ' + error.message)
  }
}
