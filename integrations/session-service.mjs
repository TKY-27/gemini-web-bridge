import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import {
  checkDirectory, config, gateway, mac, nodeBinary, readOwned, run, serviceFile, withLock,
} from './lifecycle.mjs'
import { findChromeBinary } from './tools-browser.mjs'
import {
  DEFAULT_CDP, formatKeepaliveResult, probeBrowserSignIn, resolveBackendUrls, runKeepalive, validateKeepaliveTimeout,
} from './keepalive.mjs'

export const chromeLabel = 'com.gemini-web.chrome'
export const keepaliveLabel = 'com.gemini-web.keepalive'
export const sessionReceipt = join(gateway, 'session-services.json')
export const chromeProfile = join(gateway, 'chrome-cdp')
export const keepaliveEntry = join(gateway, 'keepalive.mjs')
export const keepaliveInterval = 300
export const chromeUnit = serviceFile(chromeLabel)
export const keepaliveUnit = serviceFile(keepaliveLabel)
export const keepaliveTimerUnit = mac ? null : keepaliveUnit.replace(/\.service$/, '.timer')

export function autoSessionServicesEnabled() {
  return (mac || process.platform === 'linux') &&
    !/^(1|true|yes)$/i.test(process.env.GEMINI_WEB_NO_SESSION ?? '')
}

function preferredCdp(previous, explicit) {
  if (explicit != null) return explicit
  const env = process.env.GEMINI_WEB_CDP
  if (env?.trim()) return env
  const saved = previous?.data.cdp?.address
  if (saved) return saved
  try {
    return managedChromeCdp(readOwned(chromeUnit))?.address ?? DEFAULT_CDP
  } catch {
    return DEFAULT_CDP
  }
}

export function parseCdpAddress(raw = DEFAULT_CDP) {
  const text = String(raw ?? '').trim()
  const match = /^(localhost|127\.0\.0\.1):(\d{1,5})$/.exec(text)
  if (!match) {
    throw new Error(`Use a loopback CDP address like 127.0.0.1:9222 (got ${text || 'empty'}).`)
  }
  const port = Number(match[2])
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('CDP port must be between 1 and 65535.')
  }
  return { address: `127.0.0.1:${port}`, host: '127.0.0.1', port }
}

function plutil(format, input) {
  return execFileSync('plutil', ['-convert', format, '-o', '-', '--', '-'], { input })
}

function systemdQuote(value) {
  const text = String(value)
  if (/[\r\n]/.test(text)) throw new Error('Unsupported newline in service path.')
  return `"${text
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('$', '$$')
    .replaceAll('%', '%%')}"`
}

function systemdPath(value) {
  const text = String(value)
  if (/[\r\n]/.test(text)) throw new Error('Unsupported newline in service path.')
  return text.replaceAll('%', '%%')
}

function serviceDefinitions(binary, cdp) {
  const node = nodeBinary()
  const chromeArgs = [
    binary,
    '--remote-debugging-address=127.0.0.1',
    `--remote-debugging-port=${cdp.port}`,
    `--user-data-dir=${chromeProfile}`,
    '--no-first-run',
    '--no-default-browser-check',
    'https://gemini.google.com/',
  ]
  const keepaliveArgs = [node, keepaliveEntry, '--cdp', cdp.address, '--adopt']
  const chromeOut = join(gateway, 'chrome-cdp.log')
  const chromeErr = join(gateway, 'chrome-cdp.err.log')
  const keepaliveOut = join(gateway, 'keepalive.log')
  const keepaliveErr = join(gateway, 'keepalive.err.log')
  if (mac) {
    return {
      node,
      chrome: plutil('xml1', JSON.stringify({
        Label: chromeLabel,
        ProgramArguments: chromeArgs,
        RunAtLoad: true,
        KeepAlive: true,
        StandardOutPath: chromeOut,
        StandardErrorPath: chromeErr,
      })),
      keepalive: plutil('xml1', JSON.stringify({
        Label: keepaliveLabel,
        ProgramArguments: keepaliveArgs,
        StartInterval: keepaliveInterval,
        RunAtLoad: true,
        StandardOutPath: keepaliveOut,
        StandardErrorPath: keepaliveErr,
      })),
      timer: null,
    }
  }
  return {
    node,
    chrome: Buffer.from(`[Unit]
Description=Gemini Web dedicated Chrome
[Service]
ExecStart=${chromeArgs.map(systemdQuote).join(' ')}
Restart=always
RestartSec=2
StandardOutput=append:${systemdPath(chromeOut)}
StandardError=append:${systemdPath(chromeErr)}
[Install]
WantedBy=default.target
`),
    keepalive: Buffer.from(`[Unit]
Description=Gemini Web session keepalive
[Service]
Type=oneshot
ExecStart=${keepaliveArgs.map(systemdQuote).join(' ')}
StandardOutput=append:${systemdPath(keepaliveOut)}
StandardError=append:${systemdPath(keepaliveErr)}
`),
    timer: Buffer.from(`[Unit]
Description=Gemini Web session keepalive timer
[Timer]
OnActiveSec=1min
OnUnitActiveSec=${keepaliveInterval}s
AccuracySec=30s
Unit=${keepaliveLabel}.service
[Install]
WantedBy=timers.target
`),
  }
}

function buildReceipt(defs, cdp, binary) {
  const data = {
    version: 1,
    node: defs.node,
    cdp: { address: cdp.address, port: cdp.port, profile: chromeProfile },
    chrome: { unit: chromeUnit, definition: defs.chrome.toString('utf8'), binary },
    keepalive: {
      unit: keepaliveUnit,
      definition: defs.keepalive.toString('utf8'),
      interval: keepaliveInterval,
    },
  }
  if (!mac) {
    data.keepalive.timerUnit = keepaliveTimerUnit
    data.keepalive.timerDefinition = defs.timer.toString('utf8')
  }
  return data
}

function serializeReceipt(data) {
  return Buffer.from(JSON.stringify(data, null, 2) + '\n')
}

function readSessionReceipt() {
  const raw = readOwned(sessionReceipt)
  if (!raw) return null
  let data
  try {
    data = JSON.parse(raw.toString('utf8'))
  } catch {
    throw new Error('Invalid browser session service receipt: ' + sessionReceipt)
  }
  if (!data || data.version !== 1 || typeof data.chrome?.definition !== 'string' ||
      typeof data.keepalive?.definition !== 'string' || data.chrome.unit !== chromeUnit ||
      data.keepalive.unit !== keepaliveUnit ||
      (!mac && (data.keepalive.timerUnit !== keepaliveTimerUnit ||
        typeof data.keepalive.timerDefinition !== 'string'))) {
    throw new Error('Invalid browser session service receipt: ' + sessionReceipt)
  }
  return { raw, data }
}

function sameContent(actual, expected) {
  if (actual === undefined || expected === undefined) return actual === expected
  return actual.equals(Buffer.isBuffer(expected) ? expected : Buffer.from(expected))
}

function sameDefinition(actual, expected) {
  if (sameContent(actual, expected)) return true
  if (!mac || actual === undefined || expected === undefined) return false
  try {
    const parse = value => JSON.parse(plutil('json', Buffer.isBuffer(value) ? value : Buffer.from(value)))
    return isDeepStrictEqual(parse(actual), parse(expected))
  } catch {
    return false
  }
}

function legacyKeepaliveDefinition(definition, kind = 'service') {
  if (!definition) return false
  if (mac) {
    try {
      const data = JSON.parse(plutil('json', definition))
      const args = data.ProgramArguments
      return data.Label === keepaliveLabel && data.StartInterval === keepaliveInterval &&
        Array.isArray(args) && args.length === 2 && args[0] === '/bin/sh' &&
        /\/keepalive\.sh$/.test(args[1])
    } catch {
      return false
    }
  }
  const text = definition.toString()
  return kind === 'timer'
    ? /^Unit=com\.gemini-web\.keepalive\.service$/m.test(text)
    : /^ExecStart=.*keepalive\.sh/m.test(text)
}

function unescapeSystemd(text) {
  let out = ''
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === '\\' && i + 1 < text.length) {
      out += text[++i]
    } else if ((ch === '$' || ch === '%') && text[i + 1] === ch) {
      out += ch
      i++
    } else {
      out += ch
    }
  }
  return out
}

function parseSystemdExecStart(definition) {
  const line = definition.toString().split(/\r?\n/).find(entry => entry.startsWith('ExecStart='))
  if (!line) return []
  const body = line.slice('ExecStart='.length)
  const args = []
  let i = 0
  while (i < body.length) {
    while (body[i] === ' ') i++
    if (i >= body.length) break
    if (body[i] !== '"') return []
    i++
    let raw = ''
    let closed = false
    while (i < body.length) {
      if (body[i] === '"') {
        closed = true
        i++
        break
      }
      if (body[i] === '\\' && i + 1 < body.length) {
        raw += body[i] + body[i + 1]
        i += 2
      } else {
        raw += body[i++]
      }
    }
    if (!closed || (i < body.length && body[i] !== ' ')) return []
    args.push(unescapeSystemd(raw))
  }
  return args
}

function macDefinition(definition) {
  try {
    return JSON.parse(plutil('json', definition))
  } catch {
    return null
  }
}

function managedChromeCdp(definition) {
  if (!definition) return null
  let data
  let args
  if (mac) {
    data = macDefinition(definition)
    if (!data || data.Label !== chromeLabel || !Array.isArray(data.ProgramArguments)) return null
    args = data.ProgramArguments
  } else {
    args = parseSystemdExecStart(definition)
  }
  if (args.length !== 7 || args[1] !== '--remote-debugging-address=127.0.0.1' ||
      args[3] !== `--user-data-dir=${chromeProfile}` || args[4] !== '--no-first-run' ||
      args[5] !== '--no-default-browser-check' || args[6] !== 'https://gemini.google.com/') return null
  const port = /^--remote-debugging-port=(\d+)$/.exec(args[2])?.[1]
  if (!port) return null
  let cdp
  try { cdp = parseCdpAddress(`127.0.0.1:${port}`) } catch { return null }
  return sameDefinition(definition, serviceDefinitions(args[0], cdp).chrome) ? cdp : null
}

function recognizedKeepalive(definition, kind = 'service') {
  if (!definition) return false
  if (legacyKeepaliveDefinition(definition, kind)) return true
  if (mac) {
    const data = macDefinition(definition)
    if (!data || data.Label !== keepaliveLabel || data.StartInterval !== keepaliveInterval ||
        data.RunAtLoad !== true || !Array.isArray(data.ProgramArguments)) return false
    const args = data.ProgramArguments
    if (args.length !== 5 || !/^\/[^\r\n]+\/node$/.test(args[0]) ||
        args[1] !== keepaliveEntry || args[2] !== '--cdp' || args[4] !== '--adopt') return false
    try { parseCdpAddress(args[3]) } catch { return false }
    return data.StandardOutPath === join(gateway, 'keepalive.log') &&
      data.StandardErrorPath === join(gateway, 'keepalive.err.log')
  }
  if (kind === 'timer') return legacyKeepaliveDefinition(definition, 'timer')
  const text = definition.toString()
  const args = parseSystemdExecStart(definition)
  if (args.length !== 5 || !/^\/[^\r\n]+\/node$/.test(args[0]) ||
      args[1] !== keepaliveEntry || args[2] !== '--cdp' || args[4] !== '--adopt') return false
  try { parseCdpAddress(args[3]) } catch { return false }
  return /^Type=oneshot$/m.test(text) &&
    text.includes(`StandardOutput=append:${join(gateway, 'keepalive.log').replaceAll('%', '%%')}`) &&
    text.includes(`StandardError=append:${join(gateway, 'keepalive.err.log').replaceAll('%', '%%')}`)
}

function recognizedReceiptlessSession({ chrome, keepalive, timer }) {
  if (!chrome && !keepalive && !timer) return false
  const chromeCdp = chrome ? managedChromeCdp(chrome) : null
  if (chrome && !chromeCdp) return false
  if (keepalive && !recognizedKeepalive(keepalive, 'service')) return false
  if (timer && !recognizedKeepalive(timer, 'timer')) return false
  return true
}

function writeChecked(path, next, original) {
  if (!sameContent(readOwned(path), original)) throw new Error('Service file changed during update: ' + path)
  if (next === undefined) {
    rmSync(path)
    return
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmp, next, { mode: 0o600, flag: 'wx' })
    renameSync(tmp, path)
  } finally {
    rmSync(tmp, { force: true })
  }
}

function serviceTarget(label, kind) {
  if (mac) return `gui/${process.getuid()}/${label}`
  return kind === 'timer' ? `${label}.timer` : `${label}.service`
}

function unitState(label, kind = 'service') {
  if (mac) {
    try {
      const output = execFileSync('launchctl', ['print', serviceTarget(label, kind)], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
      })
      const state = output.match(/^\s*state = (.+)$/m)?.[1]?.trim()
      return { loaded: true, active: state === 'running' }
    } catch {
      return { loaded: false, active: false }
    }
  }
  try {
    const target = serviceTarget(label, kind)
    const output = execFileSync('systemctl', ['--user', 'show', target, '--property=LoadState,ActiveState'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    })
    const props = {}
    for (const line of output.trim().split(/\r?\n/)) {
      const index = line.indexOf('=')
      if (index > 0) props[line.slice(0, index)] = line.slice(index + 1)
    }
    const loaded = props.LoadState === 'loaded'
    const active = loaded && ['active', 'activating', 'reloading'].includes(props.ActiveState)
    return { loaded, active }
  } catch {
    return { loaded: false, active: false }
  }
}

function stopChrome() {
  if (mac) run('launchctl', 'bootout', serviceTarget(chromeLabel, 'service'))
  else run('systemctl', '--user', 'disable', '--now', `${chromeLabel}.service`)
}

function startChrome() {
  if (mac) run('launchctl', 'bootstrap', `gui/${process.getuid()}`, chromeUnit)
  else {
    run('systemctl', '--user', 'daemon-reload')
    run('systemctl', '--user', 'enable', '--now', `${chromeLabel}.service`)
  }
}

function stopKeepalive() {
  if (mac) run('launchctl', 'bootout', serviceTarget(keepaliveLabel, 'service'))
  else run('systemctl', '--user', 'disable', '--now', `${keepaliveLabel}.timer`)
}

function startKeepalive() {
  if (mac) run('launchctl', 'bootstrap', `gui/${process.getuid()}`, keepaliveUnit)
  else {
    run('systemctl', '--user', 'daemon-reload')
    run('systemctl', '--user', 'enable', '--now', `${keepaliveLabel}.timer`)
  }
}

export async function probeCdp(address) {
  try {
    const res = await fetch(`http://${address}/json/version`, {
      redirect: 'error',
      signal: AbortSignal.timeout(800),
    })
    return res.ok
  } catch {
    return false
  }
}

async function waitForCdp(address, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await probeCdp(address)) return
    await delay(250)
  }
  throw new Error(`Dedicated Chrome did not open a CDP endpoint at ${address}. Check ${join(gateway, 'chrome-cdp.err.log')}.`)
}

async function waitForCdpClosed(address, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!(await probeCdp(address))) return
    await delay(150)
  }
  throw new Error(`CDP endpoint ${address} is still in use after stopping ${chromeLabel}.`)
}

function verifyManagedUnit(kind, path, original, previousDefinition, nextDefinition, legacy) {
  if (!original) return
  const matchesPrevious = previousDefinition !== undefined && sameDefinition(original, previousDefinition)
  const matchesNext = sameDefinition(original, nextDefinition)
  if (!matchesPrevious && !matchesNext && !(previousDefinition === undefined && legacy?.(original))) {
    throw new Error(`Custom ${kind}. Manage it manually: ${path}`)
  }
}

function skippedInfo(cdp) {
  return {
    skipped: true,
    reason: 'no_chrome',
    cdp,
    profile: chromeProfile,
    chrome: { label: chromeLabel, unit: chromeUnit },
    keepalive: {
      label: keepaliveLabel,
      unit: keepaliveUnit,
      ...(mac ? {} : { timerUnit: keepaliveTimerUnit }),
    },
  }
}

async function setupSessionServices({ cdp, previous, optional }) {
  if (!readOwned(config)) throw new Error('Gateway is not configured. Run make install first.')
  const installedBinary = previous?.data.chrome?.binary
  const binary = findChromeBinary() ??
    (installedBinary && existsSync(installedBinary) ? installedBinary : undefined)
  if (!binary) {
    if (optional) return skippedInfo(cdp)
    throw new Error('No Chrome, Chromium, Brave, or Edge binary was found. Install Google Chrome/Chromium or set GEMINI_WEB_CHROME_PATH.')
  }
  if (!readOwned(keepaliveEntry)) {
    throw new Error('Installed gateway runtime is missing keepalive.mjs. Run make install or make update first.')
  }
  const defs = serviceDefinitions(binary, cdp)
  const nextReceipt = buildReceipt(defs, cdp, binary)
  const nextReceiptRaw = serializeReceipt(nextReceipt)
  const originals = {
    chrome: readOwned(chromeUnit),
    keepalive: readOwned(keepaliveUnit),
    timer: mac ? undefined : readOwned(keepaliveTimerUnit),
    receipt: previous?.raw,
  }
  verifyManagedUnit('Chrome service', chromeUnit, originals.chrome,
    previous?.data.chrome.definition, defs.chrome, original => managedChromeCdp(original) !== null)
  verifyManagedUnit('keepalive service', keepaliveUnit, originals.keepalive,
    previous?.data.keepalive.definition, defs.keepalive, original => recognizedKeepalive(original, 'service'))
  if (!mac) {
    verifyManagedUnit('keepalive timer', keepaliveTimerUnit, originals.timer,
      previous?.data.keepalive.timerDefinition, defs.timer, original => recognizedKeepalive(original, 'timer'))
  }

  const chromeChanged = !sameDefinition(originals.chrome, defs.chrome)
  const keepaliveChanged = !sameDefinition(originals.keepalive, defs.keepalive)
  const timerChanged = !mac && !sameDefinition(originals.timer, defs.timer)
  const chromeBefore = unitState(chromeLabel, 'service')
  const keepaliveBefore = unitState(keepaliveLabel, mac ? 'service' : 'timer')
  const restartChrome = chromeChanged || !chromeBefore.active
  // A launchd StartInterval job is normally loaded but idle between runs.
  const keepaliveReady = mac ? keepaliveBefore.loaded : keepaliveBefore.active
  const restartKeepalive = mac
    ? (keepaliveChanged || !keepaliveReady)
    : (timerChanged || !keepaliveReady)
  const receiptChanged = !sameContent(originals.receipt, nextReceiptRaw)
  const previousCdp = previous?.data.cdp?.address ?? managedChromeCdp(originals.chrome)?.address

  if (restartChrome) {
    const oldOwnsPort = chromeBefore.active && previousCdp === cdp.address
    if (!oldOwnsPort && await probeCdp(cdp.address)) {
      throw new Error(`Another browser is already listening on CDP at ${cdp.address}. Stop it or choose another port with --cdp.`)
    }
  }

  const backups = []
  const writeWithBackup = (path, next, original) => {
    writeChecked(path, next, original)
    backups.push({ path, original, next })
  }
  let chromeTouched = false
  let keepaliveTouched = false
  try {
    if (restartChrome && chromeBefore.loaded) {
      chromeTouched = true
      stopChrome()
      await waitForCdpClosed(previousCdp ?? cdp.address, 6000)
    }
    if (restartKeepalive && keepaliveBefore.loaded) {
      keepaliveTouched = true
      stopKeepalive()
    }
    if (chromeChanged) writeWithBackup(chromeUnit, defs.chrome, originals.chrome)
    if (keepaliveChanged) writeWithBackup(keepaliveUnit, defs.keepalive, originals.keepalive)
    if (timerChanged) writeWithBackup(keepaliveTimerUnit, defs.timer, originals.timer)
    if (receiptChanged) writeWithBackup(sessionReceipt, nextReceiptRaw, originals.receipt)
    if (restartChrome) {
      chromeTouched = true
      startChrome()
    }
    if (restartKeepalive) {
      keepaliveTouched = true
      startKeepalive()
    } else if (!mac && keepaliveChanged) {
      run('systemctl', '--user', 'daemon-reload')
    }
    if (restartChrome || chromeBefore.loaded) {
      await waitForCdp(cdp.address, restartChrome ? 15000 : 5000)
    }
  } catch (error) {
    let restoredUnit = false
    for (const change of backups.reverse()) {
      try {
        writeChecked(change.path, change.original, change.next)
        if (change.path !== sessionReceipt) restoredUnit = true
      } catch {}
    }
    if (keepaliveTouched) {
      try { stopKeepalive() } catch {}
    }
    if (chromeTouched) {
      try { stopChrome() } catch {}
    }
    if (restoredUnit && !mac) {
      try { run('systemctl', '--user', 'daemon-reload') } catch {}
    }
    if (chromeBefore.loaded && chromeTouched) {
      try {
        startChrome()
        await waitForCdp(previousCdp ?? cdp.address, 5000)
      } catch {}
    }
    if (keepaliveBefore.loaded && keepaliveTouched) {
      try { startKeepalive() } catch {}
    }
    throw error
  }

  return {
    cdp,
    profile: chromeProfile,
    binary,
    changed: chromeChanged || keepaliveChanged || timerChanged || receiptChanged || restartChrome || restartKeepalive,
    chrome: { label: chromeLabel, unit: chromeUnit },
    keepalive: {
      label: keepaliveLabel,
      unit: keepaliveUnit,
      ...(mac ? {} : { timerUnit: keepaliveTimerUnit }),
    },
  }
}

async function activateSession(info, options) {
  const { ctx, json, wait, timeoutSec } = options
  const result = {
    ok: true,
    action: 'installed',
    cdp: info.cdp,
    profile: info.profile,
    chrome: info.chrome,
    keepalive: info.keepalive,
    signedIn: false,
  }
  const finish = keep => {
    result.signedIn = true
    result.keepalive = keep
    if (!json) {
      if (keep.action === 'reimported') {
        for (const line of formatKeepaliveResult(keep)) console.log(line)
      } else {
        console.log(`Session active: ${keep.snapshot.availableAccounts}/${keep.snapshot.totalAccounts} account(s).`)
      }
    }
    return result
  }
  const browserSignedIn = async keep => {
    if (keep?.action === 'reimported') return keep
    if (!keep) return null
    const probe = await probeBrowserSignIn(ctx, info.cdp.address)
    return probe.signedIn ? keep : null
  }
  const check = async () => {
    try {
      return await browserSignedIn(
        await runKeepalive(ctx, { cdp: info.cdp.address, timeout: 120, adopt: true }),
      )
    } catch (error) {
      if (error.code === 'not_signed_in') return null
      throw error
    }
  }
  try {
    let keepalive = null
    try {
      keepalive = await runKeepalive(ctx, { cdp: info.cdp.address, timeout: 120, adopt: true })
    } catch (error) {
      if (error.code !== 'not_signed_in') throw error
    }
    const active = await browserSignedIn(keepalive)
    if (active) return finish(active)
  } catch (error) {
    result.error = error.message
    if (!json) console.log(`Keepalive check failed: ${error.message}`)
    return result
  }

  const interactive = wait === true || (wait == null && !json && process.stdin.isTTY && process.stdout.isTTY)
  if (!interactive) {
    result.pending = 'sign_in'
    if (!json) {
      console.log(`Sign in to Gemini in the dedicated Chrome window (CDP ${info.cdp.address}).`)
      console.log('The keepalive service retries every 5 minutes; run "make keepalive" to retry now.')
    }
    return result
  }

  if (!json) console.log(`Sign in to Gemini in the dedicated Chrome window. Waiting up to ${timeoutSec}s...`)
  const deadline = Date.now() + timeoutSec * 1000
  while (Date.now() < deadline) {
    await delay(Math.min(3000, Math.max(0, deadline - Date.now())))
    try {
      const active = await check()
      if (active) return finish(active)
    } catch (error) {
      result.error = error.message
      if (!json) console.log(`Keepalive check failed: ${error.message}`)
      return result
    }
  }
  result.pending = 'sign_in'
  if (!json) console.log(`Timed out after ${timeoutSec}s waiting for sign-in. The keepalive service will keep trying every 5 minutes.`)
  return result
}

export function sessionServicesPlan(options = {}) {
  if (!autoSessionServicesEnabled()) return { needed: false, enabled: false }
  if (!readOwned(config)) return { needed: false, enabled: true }
  const previous = readSessionReceipt()
  const installedBinary = previous?.data.chrome?.binary
  const binary = findChromeBinary() ??
    (installedBinary && existsSync(installedBinary) ? installedBinary : undefined)
  if (!binary) return { needed: false, enabled: true, skipped: true, installed: Boolean(previous) }
  const cdp = parseCdpAddress(preferredCdp(previous, options.cdp))
  const defs = serviceDefinitions(binary, cdp)
  const nextReceipt = serializeReceipt(buildReceipt(defs, cdp, binary))
  const filesMatch = sameDefinition(readOwned(chromeUnit), defs.chrome) &&
    sameDefinition(readOwned(keepaliveUnit), defs.keepalive) &&
    (mac || sameDefinition(readOwned(keepaliveTimerUnit), defs.timer))
  const receiptMatch = Boolean(previous?.raw.equals(nextReceipt))
  const chromeActive = unitState(chromeLabel, 'service').active
  const keepaliveState = unitState(keepaliveLabel, mac ? 'service' : 'timer')
  const keepaliveActive = mac ? keepaliveState.loaded : keepaliveState.active
  if (filesMatch && receiptMatch && chromeActive && keepaliveActive) {
    return { needed: false, enabled: true, installed: true, cdp: cdp.address }
  }
  return {
    needed: true,
    enabled: true,
    installed: Boolean(previous),
    reason: previous ? 'refresh' : 'install',
    cdp: cdp.address,
  }
}

export async function installSessionServices(options = {}) {
  const ctx = options.ctx ?? resolveBackendUrls()
  const timeoutSec = validateKeepaliveTimeout(options.timeout, 300)
  const run = async () => {
    if (!existsSync(gateway)) throw new Error('Gateway is not configured. Run make install first.')
    const previous = readSessionReceipt()
    const cdp = parseCdpAddress(preferredCdp(previous, options.cdp))
    const info = await setupSessionServices({ cdp, previous, optional: Boolean(options.optional) })
    if (info.skipped) {
      if (!options.json) {
        console.log('Browser session services skipped: no Chrome, Chromium, Brave, or Edge binary was found.')
      }
      return { ok: true, action: 'skipped', reason: info.reason, cdp: info.cdp, profile: info.profile }
    }
    if (!options.json) {
      console.log(`Dedicated Chrome: ${chromeLabel} (CDP ${info.cdp.address}, profile ${info.profile})`)
      console.log(mac
        ? `Session keepalive: ${keepaliveLabel} (every ${keepaliveInterval / 60} minutes)`
        : `Session keepalive: ${keepaliveLabel}.timer (every ${keepaliveInterval / 60} minutes)`)
    }
    return activateSession(info, {
      ctx, json: Boolean(options.json), wait: options.wait, timeoutSec,
    })
  }
  return options.locked ? run() : withLock(run)
}

export async function uninstallSessionServices(options = {}) {
  if (!existsSync(gateway)) return { removed: false }
  const run = async () => {
    const previous = readSessionReceipt()
    const currentChrome = readOwned(chromeUnit)
    const currentKeepalive = readOwned(keepaliveUnit)
    const currentTimer = mac ? undefined : readOwned(keepaliveTimerUnit)
    if (!previous) {
      if (!currentChrome && !currentKeepalive && !currentTimer) return { removed: false }
      if (!recognizedReceiptlessSession({
        chrome: currentChrome, keepalive: currentKeepalive, timer: currentTimer,
      })) {
        const existing = [
          currentChrome && chromeUnit,
          currentKeepalive && keepaliveUnit,
          currentTimer && keepaliveTimerUnit,
        ].filter(Boolean)
        throw new Error('Unrecognized browser session service files. Remove them manually before uninstalling: ' + existing.join(', '))
      }
    } else {
      const checks = [
        ['Chrome service', chromeUnit, currentChrome, previous.data.chrome.definition],
        ['keepalive service', keepaliveUnit, currentKeepalive, previous.data.keepalive.definition],
      ]
      if (!mac) checks.push(['keepalive timer', keepaliveTimerUnit, currentTimer, previous.data.keepalive.timerDefinition])
      for (const [kind, path, current, expected] of checks) {
        if (current && !sameDefinition(current, expected)) {
          throw new Error(`Custom ${kind}. Manage it manually: ${path}`)
        }
      }
    }

    const chromeLoaded = unitState(chromeLabel, 'service').loaded
    if (chromeLoaded) stopChrome()
    if (mac) {
      if (unitState(keepaliveLabel, 'service').loaded) stopKeepalive()
    } else {
      if (unitState(keepaliveLabel, 'timer').loaded) stopKeepalive()
      if (unitState(keepaliveLabel, 'service').active) {
        run('systemctl', '--user', 'stop', `${keepaliveLabel}.service`)
      }
    }

    const removed = []
    const removeIfPresent = (path, current) => {
      if (path === null || current === undefined) return
      writeChecked(path, undefined, current)
      removed.push(path)
    }
    removeIfPresent(chromeUnit, currentChrome)
    removeIfPresent(keepaliveUnit, currentKeepalive)
    removeIfPresent(keepaliveTimerUnit, currentTimer)
    writeChecked(sessionReceipt, undefined, previous?.raw)
    if (!mac) run('systemctl', '--user', 'daemon-reload')
    return { removed: true, units: removed }
  }
  return options.locked ? run() : withLock(run)
}
