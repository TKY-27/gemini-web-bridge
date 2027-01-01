import { execFileSync } from 'node:child_process'
import { hash } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

const home = homedir()
export const gateway = join(home, '.gemini-web-bridge')
export const config = join(gateway, 'config.json')
export const receipt = join(gateway, 'gateway-files.json')
export const label = 'com.gemini-web.bridge'
export const mac = process.platform === 'darwin'
const entry = join(gateway, 'serve.mjs')
const lock = join(gateway, '.update')
const switching = join(lock, 'switching')
const pending = join(lock, 'next')
export const legacy = ['catalog.mjs', 'provider.mjs', 'serve.mjs']

export function run(command, ...args) {
  execFileSync(command, args, { stdio: 'inherit' })
}

export function serviceFile(name) {
  if (mac) return join(home, 'Library/LaunchAgents', name + '.plist')
  const configHome = process.env.XDG_CONFIG_HOME || join(home, '.config')
  return join(configHome, 'systemd/user', name + '.service')
}

export const unit = serviceFile(label)

export function readOwned(path) {
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (!info) return
  if (!info.isFile() || info.uid !== process.getuid()) throw new Error('Unexpected file: ' + path)
  return readFileSync(path)
}

export function checkDirectory() {
  const dir = lstatSync(gateway)
  if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o022)) {
    throw new Error('Unexpected gateway path or permissions: ' + gateway)
  }
}

export async function withLock(action) {
  checkDirectory()
  mkdirSync(lock, { mode: 0o700 })
  function unlock() {
    rmSync(switching, { force: true })
    rmSync(pending, { force: true })
    rmdirSync(lock)
  }
  function interrupt() {
    unlock()
    process.exit(130)
  }
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP']
  for (const signal of signals) process.once(signal, interrupt)
  try {
    return await action()
  } finally {
    for (const signal of signals) process.off(signal, interrupt)
    unlock()
  }
}

export function blockRequests() {
  writeFileSync(switching, String(process.pid), { flag: 'wx' })
  run(process.execPath, join(import.meta.dirname, 'idle.mjs'))
}

function agent(node) {
  return {
    Label: label, ProgramArguments: [node, entry], RunAtLoad: true, KeepAlive: true,
    StandardErrorPath: join(gateway, 'bridge.err.log'),
  }
}

function systemd(node) {
  return `[Unit]
Description=Gemini Web Bridge
[Service]
ExecStart="${node}" "%h/.gemini-web-bridge/serve.mjs"
Restart=on-failure
[Install]
WantedBy=default.target
`
}

function plutil(format, input) {
  return execFileSync('plutil', ['-convert', format, '-o', '-', '--', '-'], { input })
}

export function nodeBinary(env = process.env, execPath = process.execPath) {
  let target
  try { target = realpathSync(execPath) } catch { target = execPath }
  const matches = candidate => {
    if (candidate === execPath) return false
    try { return realpathSync(candidate) === target } catch { return false }
  }
  const candidates = String(env?.PATH ?? '').split(delimiter).filter(dir => dir.startsWith('/')).map(dir => join(dir, 'node'))
  if (process.argv0?.startsWith('/')) candidates.push(process.argv0)
  return candidates.find(matches) ?? execPath
}

export function serviceDefinition() {
  const node = nodeBinary()
  if (mac) return plutil('xml1', JSON.stringify(agent(node)))
  if (/["\\%$\r\n]/.test(node)) throw new Error('Unsupported Node path for systemd.')
  return Buffer.from(systemd(node))
}

export function managedService() {
  const source = readOwned(unit)
  if (!source) return
  const data = mac ? JSON.parse(plutil('json', source)) : source.toString()
  const node = mac ? data.ProgramArguments?.[0] : data.match(/^ExecStart="([^"]+)"/m)?.[1]
  if (!/^\/[^\r\n]+\/node$/.test(node) || !isDeepStrictEqual(data, mac ? agent(node) : systemd(node))) {
    throw new Error('Custom gateway service. Manage it manually: ' + unit)
  }
  return source
}

export function restartGateway() {
  if (mac) run('launchctl', 'kickstart', '-k', 'gui/' + process.getuid() + '/' + label)
  else run('systemctl', '--user', 'restart', label + '.service')
  run(process.execPath, entry, '--check')
}

function validateNames(names) {
  if (!Array.isArray(names) || names.some(name => typeof name !== 'string' || !/^[a-z][a-z0-9-]*\.mjs$/.test(name)) ||
      new Set(names).size !== names.length || !legacy.every(name => names.includes(name))) {
    throw new Error('Invalid gateway file list.')
  }
  return names
}

export function readReceipt(contents) {
  if (!contents) return
  const hashes = JSON.parse(contents)
  validateNames(Object.keys(hashes))
  if (Object.values(hashes).some(value => !/^[a-f0-9]{64}$/.test(value))) throw new Error('Invalid gateway file hashes.')
  return hashes
}

export function gatewayChanges(source, migrate) {
  const names = new Set(validateNames(JSON.parse(source('gateway-files.json'))))
  const previous = readOwned(receipt)
  const known = readReceipt(previous)
  const files = []
  const hashes = {}
  for (const name of new Set([...names, ...Object.keys(known ?? {})])) {
    const file = join(gateway, name)
    const original = readOwned(file)
    const next = names.has(name) ? source(name) : undefined
    if (next) hashes[name] = hash('sha256', next)
    if (isDeepStrictEqual(original, next)) continue
    const preserve = original && migrate && !previous && (legacy.includes(name) || migrate === 'reconnect')
    if (original && !preserve && known?.[name] !== hash('sha256', original)) {
      throw new Error('Keep or move the modified gateway file before retrying: ' + file)
    }
    files.push({ file, original, next, preserve })
  }
  const next = Buffer.from(JSON.stringify(hashes, null, 2) + '\n')
  if (!previous?.equals(next)) files.push({ file: receipt, original: previous, next })
  return files
}

export function replace({ file, original, next }) {
  if (!isDeepStrictEqual(readOwned(file), original)) throw new Error('Gateway file changed: ' + file)
  if (!next) return rmSync(file)
  writeFileSync(pending, next, { mode: 0o600, flag: 'wx' })
  renameSync(pending, file)
}

export function applyFiles(files, backups) {
  // Old installations have no hashes to distinguish installed code from edits.
  const unverified = files.filter(change => change.preserve)
  if (unverified.length) {
    const dir = mkdtempSync(join(gateway, 'previous-runtime-'))
    for (const { file, original } of unverified) {
      writeFileSync(join(dir, basename(file)), original, { flag: 'wx', mode: 0o600 })
    }
    console.log('Previous gateway modules saved under ' + dir)
  }
  for (const change of files) {
    replace(change)
    backups.push({ file: change.file, original: change.next, next: change.original })
  }
}

export function restoreFiles(backups) {
  if (!backups.length) return
  console.error('Restoring previous gateway files.')
  rmSync(pending, { force: true })
  for (const change of backups.reverse()) {
    try {
      replace(change)
    } catch (error) {
      console.error('Could not restore ' + change.file + ': ' + error.message)
    }
  }
}

export function verifyService(expected) {
  if (!expected.equals(managedService())) throw new Error('Gateway service changed.')
  if (mac) {
    const info = execFileSync('launchctl', ['print', 'gui/' + process.getuid() + '/' + label], { encoding: 'utf8' })
    if (info.match(/^\s*path = (.*)$/m)?.[1] === unit && info.split('\n').some(line => line.trim() === entry)) return
  } else {
    const info = execFileSync('systemctl', ['--user', 'show', label + '.service', '--all',
      '--property=FragmentPath,DropInPaths,NeedDaemonReload'], { encoding: 'utf8' }).split('\n')
    if (info.includes('FragmentPath=' + unit) && info.includes('DropInPaths=') && info.includes('NeedDaemonReload=no')) return
  }
  throw new Error('Custom or stale gateway service. Check ' + unit)
}

export function removeService(expected) {
  verifyService(expected)
  if (mac) run('launchctl', 'bootout', 'gui/' + process.getuid(), unit)
  else run('systemctl', '--user', 'disable', '--now', label + '.service')
  replace({ file: unit, original: expected })
  if (!mac) run('systemctl', '--user', 'daemon-reload')
}
