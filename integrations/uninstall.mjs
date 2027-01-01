import { hash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  blockRequests, config, gateway, legacy, managedService, readOwned, readReceipt, receipt, removeService, replace, unit, withLock,
} from './lifecycle.mjs'
import { uninstallSessionServices } from './session-service.mjs'

async function uninstall() {
  const service = managedService()
  if (!service) return console.log('No managed gateway service installed.')
  if (!readOwned(config)) throw new Error('Missing gateway configuration. Check ' + config)
  await uninstallSessionServices({ locked: true })
  const saved = readOwned(receipt)
  const hashes = readReceipt(saved)
  const files = []
  for (const name of hashes ? Object.keys(hashes) : legacy) {
    const file = join(gateway, name)
    const original = readOwned(file)
    if (!original) continue
    const owned = hashes ? hash('sha256', original) === hashes[name]
      : original.equals(readFileSync(join(import.meta.dirname, name)))
    if (owned) files.push({ file, original })
    else console.log('Keeping unrecognized file:', file)
  }
  blockRequests()
  removeService(service)
  for (const file of files) replace(file)
  if (saved) replace({ file: receipt, original: saved })
  console.log('Gateway removed. Kept your settings, clients, backups and backend.')
}

try {
  if (process.argv.length !== 2 || !['darwin', 'linux'].includes(process.platform)) {
    throw new Error('Use make uninstall on macOS or Linux.')
  }
  if (existsSync(gateway) || existsSync(unit)) await withLock(uninstall)
  else console.log('No managed gateway service installed.')
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
