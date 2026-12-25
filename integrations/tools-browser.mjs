// Zero-dependency Chrome DevTools Protocol (CDP) Browser Use tool suite.
// Uses only Node.js built-ins (node:*, globalThis.WebSocket, fetch, AbortSignal)
// and ./schema.mjs for strict tool argument validation.

import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { validateToolArguments } from './schema.mjs'

const MAX_PATTERN_LENGTH = 200
const MAX_WAIT_MS = 12_000
const DEFAULT_CDP_TIMEOUT_MS = 15_000
const LAUNCH_TIMEOUT_MS = 15_000
const MAX_SNAPSHOT_CACHE = 5

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const METADATA_HOSTS = new Set([
  '169.254.169.254',
  '169.254.170.2',
  '100.100.100.200',
  'fd00:ec2::254',
  '[fd00:ec2::254]',
  'metadata.google.internal',
  'metadata.goog',
])

const INTERACTIVE_ROLES = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'combobox',
  'listbox',
  'option',
  'checkbox',
  'radio',
  'switch',
  'slider',
  'spinbutton',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'treeitem',
  'gridcell',
])

const SKIP_TEXT_PARENT_ROLES = new Set([
  'button',
  'link',
  'option',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'heading',
])

// --- Shared Result & Error Helpers ---

function okJson(value, extraContent = []) {
  return {
    isError: false,
    content: [{ type: 'json', value }, ...extraContent],
  }
}

function errResult(error_code, error, hint, extra = {}) {
  const payload = {
    ok: false,
    error_code,
    error: String(error),
    ...(hint ? { hint } : {}),
    ...extra,
  }
  return {
    isError: true,
    content: [{ type: 'json', value: payload }],
  }
}

class ToolError extends Error {
  constructor(code, message, hint = '', extra = {}) {
    super(message)
    this.code = code
    this.hint = hint
    this.extra = extra
  }
}

class DialogOpenError extends ToolError {
  constructor(dialog) {
    super(
      'dialog_open',
      `JavaScript ${dialog?.type || 'alert'} dialog is blocking the page: ${JSON.stringify(dialog?.message ?? '')}`,
      'Call browser_handle_dialog with action "accept" or "dismiss" before interacting with the page.',
      { dialog }
    )
    this.dialog = dialog
  }
}

// --- Policy & Safety Helpers ---

function sanitizeChildEnv(overrides = {}, baseEnv = process.env) {
  const out = {}
  for (const [key, value] of Object.entries(baseEnv || {})) {
    if (value === undefined) continue
    if (/^(GEMINI_WEB_|GWB_|DYLD_|LD_)/i.test(key)) continue
    if (key === 'OPENAI_API_KEY' || key === 'NODE_OPTIONS') continue
    out[key] = value
  }
  for (const [key, value] of Object.entries(overrides || {})) {
    if (value === undefined) delete out[key]
    else out[key] = String(value)
  }
  return out
}

function getChildEnv(ctx, overrides = {}) {
  if (typeof ctx?.policy?.childEnv === 'function') {
    return ctx.policy.childEnv(overrides)
  }
  return sanitizeChildEnv(overrides)
}

function normalizeHost(hostname) {
  const lowered = String(hostname || '').toLowerCase().replace(/\.+$/, '')
  return lowered.startsWith('[') && lowered.endsWith(']') ? lowered.slice(1, -1) : lowered
}

function isLoopbackHost(hostname) {
  const raw = String(hostname || '').toLowerCase()
  const host = normalizeHost(raw)
  if (LOOPBACK_HOSTS.has(raw) || LOOPBACK_HOSTS.has(host)) return true
  if (host === '0.0.0.0' || host === '::') return true
  if (host.endsWith('.localhost')) return true
  if (/^127(?:\.\d{1,3}){3}$/.test(host)) return true
  if (/^::ffff:127(?:\.\d{1,3}){3}$/.test(host) || /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{4}$/.test(host)) return true
  return false
}

function isMetadataHost(hostname) {
  const raw = String(hostname || '').toLowerCase()
  const host = normalizeHost(raw)
  if (METADATA_HOSTS.has(raw) || METADATA_HOSTS.has(host)) return true
  if (host === '::ffff:169.254.169.254' || host === '::ffff:a9fe:a9fe') return true
  if (host === '::ffff:169.254.170.2' || host === '::ffff:a9fe:aa02') return true
  if (host === '::ffff:100.100.100.200' || host === '::ffff:6464:64c8') return true
  return false
}

function matchesBlockedHost(hostname, blockedHosts) {
  if (!Array.isArray(blockedHosts) || blockedHosts.length === 0) return false
  const host = normalizeHost(hostname)
  for (const entry of blockedHosts) {
    if (typeof entry !== 'string' || !entry.trim()) continue
    const blocked = normalizeHost(entry.trim())
    if (host === blocked || host.endsWith('.' + blocked)) return true
  }
  return false
}

function checkNavigationUrl(rawUrl, { allowLoopback = true, blockedHosts = [], allowBlank = false, policy = null } = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new ToolError('invalid_url', 'URL must be a non-empty string.', 'Provide an http:// or https:// URL.')
  }
  const trimmed = rawUrl.trim()
  if (allowBlank && trimmed === 'about:blank') return 'about:blank'

  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new ToolError('invalid_url', `Invalid URL: ${trimmed}`, 'Provide a valid http:// or https:// URL.')
  }

  const protocol = parsed.protocol.toLowerCase()
  if (protocol !== 'http:' && protocol !== 'https:') {
    throw new ToolError(
      'url_blocked',
      `Navigation protocol "${protocol}" is blocked.`,
      'Only http: and https: URLs are allowed for top-level browser navigation.'
    )
  }

  if (isMetadataHost(parsed.hostname)) {
    throw new ToolError(
      'url_blocked',
      `Navigation to cloud metadata host "${parsed.hostname}" is blocked.`,
      'Cloud metadata endpoints are always blocked for security.'
    )
  }

  if (matchesBlockedHost(parsed.hostname, blockedHosts)) {
    throw new ToolError(
      'url_blocked',
      `Navigation to blocked host "${parsed.hostname}" is not allowed.`,
      'This host is listed in blockedHosts.'
    )
  }

  if (!allowLoopback && isLoopbackHost(parsed.hostname)) {
    throw new ToolError(
      'url_blocked',
      `Loopback host "${parsed.hostname}" is blocked by policy.`,
      'Set allowLoopback: true to permit local loopback navigation.'
    )
  }

  if (typeof policy?.checkUrl === 'function') {
    let decision
    try {
      decision = policy.checkUrl(parsed.href, { allowLoopback })
    } catch (err) {
      throw new ToolError('url_blocked', err.message || 'URL blocked by policy.', 'Choose a URL permitted by policy.')
    }
    if (decision === false || (decision && typeof decision === 'object' && decision.allowed === false)) {
      throw new ToolError(
        'url_blocked',
        decision?.reason || decision?.error || `URL blocked by policy: ${parsed.href}`,
        'Choose a URL permitted by policy.'
      )
    }
  }

  return parsed.href
}

function validateCdpUrl(rawUrl, { allowRemoteCdp = false } = {}) {
  let parsed
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new ToolError('invalid_cdp_url', `Invalid CDP URL: ${rawUrl}`, 'Provide a loopback http:// or ws:// CDP URL.')
  }
  const protocol = parsed.protocol.toLowerCase()
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(protocol)) {
    throw new ToolError('invalid_cdp_url', `Unsupported CDP URL protocol: ${protocol}`, 'Use http://, https://, ws://, or wss://.')
  }
  if (parsed.username || parsed.password) {
    throw new ToolError('invalid_cdp_url', 'CDP URL must not include embedded credentials.')
  }
  if (!allowRemoteCdp && !isLoopbackHost(parsed.hostname)) {
    throw new ToolError(
      'cdp_url_blocked',
      `CDP endpoint host "${parsed.hostname}" is not a loopback address.`,
      'CDP connections are restricted to loopback hosts (127.0.0.1, localhost, [::1]) by default.'
    )
  }
  return parsed
}

function resolveSavePath(savePath, ctx) {
  if (typeof savePath !== 'string' || !savePath.trim() || savePath.includes('\0')) {
    throw new ToolError('invalid_path', 'Invalid save_path value.', 'Provide a valid file path without null bytes.')
  }
  if (typeof ctx?.policy?.resolvePath === 'function') {
    try {
      const resolved = ctx.policy.resolvePath(savePath, { write: true })
      if (typeof resolved === 'string') return resolved
      if (resolved && typeof resolved.path === 'string') return resolved.path
      throw new Error('Policy rejected save_path')
    } catch (err) {
      throw new ToolError('path_blocked', err.message || 'save_path blocked by policy.')
    }
  }
  return resolve(savePath)
}

// --- Exported Pure Helpers ---

/**
 * Locate an installed Chrome/Chromium/Brave/Edge or Playwright Chromium binary.
 */
export function findChromeBinary(env = process.env, platform = process.platform) {
  const isFile = p => {
    if (!p || typeof p !== 'string') return false
    try {
      return existsSync(p) && statSync(p).isFile()
    } catch {
      return false
    }
  }

  const explicit = env?.GEMINI_WEB_CHROME_PATH
  if (explicit && isFile(explicit)) return explicit

  const home = env?.HOME || env?.USERPROFILE || homedir()
  const candidates = []

  if (platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      join(home, 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
      join(home, 'Applications/Chromium.app/Contents/MacOS/Chromium'),
      join(home, 'Applications/Brave Browser.app/Contents/MacOS/Brave Browser'),
      join(home, 'Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge')
    )
  } else if (platform === 'win32') {
    const roots = [
      env?.PROGRAMFILES,
      env?.['PROGRAMFILES(X86)'],
      env?.LOCALAPPDATA,
      'C:\\Program Files',
      'C:\\Program Files (x86)',
    ].filter(Boolean)
    const rels = [
      'Google\\Chrome\\Application\\chrome.exe',
      'Chromium\\Application\\chrome.exe',
      'BraveSoftware\\Brave-Browser\\Application\\brave.exe',
      'Microsoft\\Edge\\Application\\msedge.exe',
    ]
    for (const root of roots) {
      for (const rel of rels) candidates.push(join(root, rel))
    }
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/snap/bin/chromium',
      '/usr/bin/brave-browser',
      '/usr/bin/microsoft-edge',
      '/usr/local/bin/chromium',
      '/usr/local/bin/google-chrome'
    )
    const pathEntries = String(env?.PATH || '').split(':').filter(Boolean)
    const names = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'brave-browser', 'microsoft-edge']
    for (const dir of pathEntries) {
      for (const name of names) candidates.push(join(dir, name))
    }
  }

  for (const candidate of candidates) {
    if (isFile(candidate)) return candidate
  }

  // Search ms-playwright browser caches
  const pwRoots = []
  if (env?.PLAYWRIGHT_BROWSERS_PATH && env.PLAYWRIGHT_BROWSERS_PATH !== '0') {
    pwRoots.push(env.PLAYWRIGHT_BROWSERS_PATH)
  }
  if (platform === 'darwin') {
    pwRoots.push(join(home, 'Library/Caches/ms-playwright'))
  } else if (platform === 'win32') {
    if (env?.LOCALAPPDATA) pwRoots.push(join(env.LOCALAPPDATA, 'ms-playwright'))
    pwRoots.push(join(home, 'AppData/Local/ms-playwright'))
  } else {
    if (env?.XDG_CACHE_HOME) pwRoots.push(join(env.XDG_CACHE_HOME, 'ms-playwright'))
    pwRoots.push(join(home, '.cache/ms-playwright'))
  }

  const pwRelPaths = platform === 'darwin'
    ? [
        'chrome-mac/Chromium.app/Contents/MacOS/Chromium',
        'chrome-mac-arm64/Chromium.app/Contents/MacOS/Chromium',
        'chrome-mac/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
        'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
        'chrome-headless-shell-mac-arm64/chrome-headless-shell',
        'chrome-headless-shell-mac/chrome-headless-shell',
      ]
    : platform === 'win32'
      ? ['chrome-win/chrome.exe', 'chrome-win64/chrome.exe', 'chrome-headless-shell-win64/chrome-headless-shell.exe']
      : ['chrome-linux/chrome', 'chrome-linux64/chrome', 'chrome-headless-shell-linux64/chrome-headless-shell']

  for (const pwRoot of pwRoots) {
    if (!existsSync(pwRoot)) continue
    let entries
    try {
      entries = readdirSync(pwRoot)
        .filter(name => /^chromium(?:_headless_shell)?-/.test(name))
        .sort()
        .reverse()
    } catch {
      continue
    }
    for (const entry of entries) {
      for (const rel of pwRelPaths) {
        const full = join(pwRoot, entry, rel)
        if (isFile(full)) return full
      }
    }
  }

  return null
}

/**
 * Pure validator enforcing a ReDoS-safe regular expression subset:
 * - <= 200 chars, non-empty
 * - Rejects quantified groups like (ab)+, (a+)*, (foo)?
 * - Rejects consecutive quantifiers like a++, a*?, a+?
 * - Rejects bounded quantifiers {n,m}
 * - Rejects backreferences \1..\9 and \k<...>
 * - Rejects lookarounds / special groups (?...)
 * Returns a compiled case-insensitive RegExp if valid; throws Error otherwise.
 */
export function validateSafePattern(pattern) {
  if (typeof pattern !== 'string' || pattern.length === 0) {
    throw new Error('Pattern must be a non-empty string')
  }
  if (pattern.length > MAX_PATTERN_LENGTH) {
    throw new Error(`Pattern exceeds maximum length of ${MAX_PATTERN_LENGTH} characters`)
  }

  let inCharClass = false
  let parenDepth = 0
  let prevToken = 'start' // 'start' | 'atom' | 'group_close' | 'quantifier' | 'operator'

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]

    if (ch === '\\') {
      if (i + 1 >= pattern.length) {
        throw new Error('Pattern cannot end with an unescaped backslash')
      }
      const next = pattern[i + 1]
      if (!inCharClass) {
        if (next >= '1' && next <= '9') {
          throw new Error(`Backreference \\${next} is not allowed in safe patterns`)
        }
        if (next === 'k') {
          throw new Error('Named backreferences (\\k) are not allowed in safe patterns')
        }
      }
      i += 1
      if (!inCharClass) prevToken = 'atom'
      continue
    }

    if (inCharClass) {
      if (ch === ']') {
        inCharClass = false
        prevToken = 'atom'
      }
      continue
    }

    if (ch === '[') {
      inCharClass = true
      continue
    }

    if (ch === '(') {
      if (pattern[i + 1] === '?') {
        throw new Error('Lookarounds and special groups (?...) are not allowed in safe patterns')
      }
      parenDepth += 1
      prevToken = 'operator'
      continue
    }

    if (ch === ')') {
      if (parenDepth === 0) {
        throw new Error('Unbalanced closing parenthesis in pattern')
      }
      parenDepth -= 1
      prevToken = 'group_close'
      continue
    }

    if (ch === '{') {
      throw new Error('Brace quantifiers {n,m} are not allowed in safe patterns')
    }

    if (ch === '*' || ch === '+' || ch === '?') {
      if (prevToken === 'group_close') {
        throw new Error('Quantified groups such as (ab)+ are not allowed in safe patterns')
      }
      if (prevToken === 'quantifier') {
        throw new Error('Consecutive quantifiers are not allowed in safe patterns')
      }
      if (prevToken === 'start' || prevToken === 'operator') {
        throw new Error(`Unexpected quantifier "${ch}" with nothing to quantify`)
      }
      prevToken = 'quantifier'
      continue
    }

    if (ch === '|' || ch === '^' || ch === '$') {
      prevToken = 'operator'
      continue
    }

    prevToken = 'atom'
  }

  if (inCharClass) {
    throw new Error('Unclosed character class "[" in pattern')
  }
  if (parenDepth !== 0) {
    throw new Error('Unclosed group "(" in pattern')
  }

  try {
    return new RegExp(pattern, 'i')
  } catch (err) {
    throw new Error(`Invalid regular expression: ${err.message}`)
  }
}

// --- Zero-Dependency CDP Connection & Session Multiplexer ---

function sleep(ms, signal) {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(new ToolError('aborted', 'Operation aborted.'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolvePromise()
    }, ms)
    function onAbort() {
      clearTimeout(timer)
      rejectPromise(new ToolError('aborted', 'Operation aborted.'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function resolveCdpWsUrl(cdpUrl, allowRemoteCdp) {
  const parsed = validateCdpUrl(cdpUrl, { allowRemoteCdp })
  if (parsed.protocol === 'ws:' || parsed.protocol === 'wss:') {
    return parsed.href
  }
  const base = parsed.href.replace(/\/+$/, '')
  const endpoint = base.endsWith('/json/version') ? base : base + '/json/version'
  let response
  try {
    response = await fetch(endpoint, {
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    })
  } catch (err) {
    throw new ToolError(
      'cdp_connect_failed',
      `Failed to query CDP endpoint ${endpoint}: ${err.message}`,
      'Ensure Chrome is running with --remote-debugging-port and reachable at cdpUrl.'
    )
  }
  if (!response.ok) {
    throw new ToolError('cdp_connect_failed', `CDP version endpoint returned HTTP ${response.status}.`)
  }
  const data = await response.json()
  if (!data?.webSocketDebuggerUrl) {
    throw new ToolError('cdp_connect_failed', 'CDP /json/version response missing webSocketDebuggerUrl.')
  }
  validateCdpUrl(data.webSocketDebuggerUrl, { allowRemoteCdp })
  return data.webSocketDebuggerUrl
}

function launchManagedChrome({ executablePath, headless, viewport, childEnv }) {
  const binary = executablePath || findChromeBinary()
  if (!binary) {
    throw new ToolError(
      'chrome_not_found',
      'No Chrome, Chromium, Brave, or Edge binary was found.',
      'Install Google Chrome/Chromium or set GEMINI_WEB_CHROME_PATH.'
    )
  }

  const userDataDir = mkdtempSync(join(tmpdir(), 'gwb-cdp-'))
  const args = [
    `--user-data-dir=${userDataDir}`,
    '--remote-debugging-port=0',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-default-apps',
    '--disable-extensions',
    '--disable-sync',
    '--disable-translate',
    '--metrics-recording-only',
    '--mute-audio',
    '--disable-popup-blocking',
    '--disable-prompt-on-repost',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--password-store=basic',
    '--use-mock-keychain',
    `--window-size=${viewport.width},${viewport.height}`,
  ]
  if (headless) {
    args.push('--headless=new')
  }
  if (process.platform === 'linux' && (process.env.CI || process.env.GITHUB_ACTIONS || process.getuid?.() === 0)) {
    args.push('--no-sandbox', '--disable-dev-shm-usage')
  }
  args.push('about:blank')

  const child = spawn(binary, args, {
    env: childEnv,
    stdio: ['ignore', 'ignore', 'pipe'],
  })

  const wsUrlPromise = new Promise((resolveUrl, rejectUrl) => {
    let settled = false
    let stderrBuf = ''
    const activePortPath = join(userDataDir, 'DevToolsActivePort')

    const cleanup = () => {
      clearInterval(pollTimer)
      clearTimeout(timeoutTimer)
      child.stderr?.off('data', onStderr)
      child.off('exit', onExit)
      child.off('error', onError)
    }

    const succeed = wsUrl => {
      if (settled) return
      settled = true
      cleanup()
      resolveUrl(wsUrl)
    }

    const fail = err => {
      if (settled) return
      settled = true
      cleanup()
      const cleanupDir = () => {
        try { rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch {}
      }
      if (child.exitCode === null) {
        child.once('exit', cleanupDir)
        try { child.kill('SIGKILL') } catch { cleanupDir() }
      } else {
        cleanupDir()
      }
      rejectUrl(err)
    }

    const onStderr = chunk => {
      stderrBuf += chunk.toString('utf8')
      if (stderrBuf.length > 32_768) stderrBuf = stderrBuf.slice(-16_384)
      const match = /DevTools listening on (ws:\/\/\S+)/.exec(stderrBuf)
      if (match) succeed(match[1])
    }

    const onExit = (code, signal) => {
      fail(new ToolError(
        'chrome_launch_failed',
        `Chrome exited prematurely before DevTools became ready (code=${code}, signal=${signal}).`,
        stderrBuf.trim().slice(-400) || 'Check Chrome binary permissions or sandbox flags.'
      ))
    }

    const onError = err => {
      fail(new ToolError('chrome_launch_failed', `Failed to spawn Chrome: ${err.message}`))
    }

    const pollTimer = setInterval(() => {
      if (!existsSync(activePortPath)) return
      try {
        const raw = readFileSync(activePortPath, 'utf8').trim()
        const [portLine, pathLine] = raw.split(/\r?\n/)
        const port = Number(portLine)
        if (Number.isInteger(port) && port > 0 && pathLine && pathLine.startsWith('/')) {
          succeed(`ws://127.0.0.1:${port}${pathLine.trim()}`)
        }
      } catch {
        // File might still be written; retry next tick
      }
    }, 50)

    const timeoutTimer = setTimeout(() => {
      fail(new ToolError(
        'chrome_launch_timeout',
        `Timed out after ${LAUNCH_TIMEOUT_MS}ms waiting for Chrome DevTools WebSocket URL.`,
        stderrBuf.trim().slice(-400)
      ))
    }, LAUNCH_TIMEOUT_MS)

    child.stderr?.on('data', onStderr)
    child.once('exit', onExit)
    child.once('error', onError)
  })

  return { child, userDataDir, wsUrlPromise, binary }
}

class BrowserSessionManager {
  constructor(options) {
    this.options = options
    this.ws = null
    this.child = null
    this.userDataDir = null
    this.ownedBrowser = false
    this.connected = false
    this.connectPromise = null
    this.closed = false

    this.nextId = 1
    this.pending = new Map() // id -> { resolve, reject, sessionId, method, timer }
    this.pages = new Map() // targetId -> PageState
    this.sessionToTarget = new Map() // sessionId -> targetId
    this.activeTargetId = null
    this.eventWaiters = new Set() // { filter, resolve }
    this.exitCleanup = null
  }

  async ensureConnected(ctx) {
    if (ctx) this.activeCtx = ctx
    if (this.connected && this.ws && this.ws.readyState === WebSocket.OPEN) return
    if (this.connectPromise) return this.connectPromise

    this.closed = false
    this.connectPromise = this._connect(ctx).finally(() => {
      this.connectPromise = null
    })
    return this.connectPromise
  }

  async _cleanupStaleConnection() {
    const oldWs = this.ws
    this.ws = null
    if (oldWs) {
      try { oldWs.close() } catch {}
    }
    for (const waiter of Array.from(this.eventWaiters)) {
      this.eventWaiters.delete(waiter)
      waiter.reject?.(new ToolError('cdp_disconnected', 'Browser CDP connection reset.'))
    }
    this.pages.clear()
    this.sessionToTarget.clear()
    this.activeTargetId = null

    if (this.ownedBrowser && this.child) {
      const prevChild = this.child
      this.child = null
      if (prevChild.exitCode === null && !prevChild.killed) {
        await new Promise(resolveExit => {
          const timer = setTimeout(() => {
            try { prevChild.kill('SIGKILL') } catch {}
            resolveExit()
          }, 1500)
          prevChild.once('exit', () => {
            clearTimeout(timer)
            resolveExit()
          })
          try { prevChild.kill('SIGTERM') } catch {}
        })
      }
    }
    if (this.ownedBrowser && this.userDataDir) {
      const prevDir = this.userDataDir
      this.userDataDir = null
      try { rmSync(prevDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch {}
    }
  }

  async _connect(ctx) {
    await this._cleanupStaleConnection()
    this.activeCtx = ctx
    let wsUrl
    if (this.options.cdpUrl) {
      this.ownedBrowser = false
      wsUrl = await resolveCdpWsUrl(this.options.cdpUrl, this.options.allowRemoteCdp)
    } else {
      this.ownedBrowser = true
      const launched = launchManagedChrome({
        executablePath: this.options.executablePath,
        headless: this.options.headless,
        viewport: this.options.viewport,
        childEnv: getChildEnv(ctx),
      })
      this.child = launched.child
      this.userDataDir = launched.userDataDir
      this._registerProcessCleanup()
      wsUrl = await launched.wsUrlPromise
    }

    await this._openWebSocket(wsUrl)
    await this.send('Target.setDiscoverTargets', { discover: true })
    await this.send('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
    })

    // Attach to any existing page targets that were already created before auto-attach
    const { targetInfos = [] } = await this.send('Target.getTargets')
    for (const info of targetInfos) {
      if (info.type !== 'page') continue
      if (!this.pages.has(info.targetId)) {
        try {
          const { sessionId } = await this.send('Target.attachToTarget', {
            targetId: info.targetId,
            flatten: true,
          })
          await this._registerPageSession(info, sessionId)
        } catch {
          // Target may have already been attached via auto-attach event
        }
      }
    }

    // Ensure at least one page exists
    if (this.pages.size === 0) {
      const { targetId } = await this.send('Target.createTarget', { url: 'about:blank' })
      await this._waitForPageAttached(targetId, 5000)
    }

    if (!this.activeTargetId || !this.pages.has(this.activeTargetId)) {
      this.activeTargetId = this.pages.keys().next().value || null
    }
    this.connected = true
  }

  _registerProcessCleanup() {
    if (this.exitCleanup) return
    this.exitCleanup = () => {
      try { this.child?.kill('SIGKILL') } catch {}
      if (this.userDataDir) {
        try { rmSync(this.userDataDir, { recursive: true, force: true }) } catch {}
      }
    }
    process.once('exit', this.exitCleanup)
  }

  _unregisterProcessCleanup() {
    if (!this.exitCleanup) return
    process.off('exit', this.exitCleanup)
    this.exitCleanup = null
  }

  _openWebSocket(wsUrl) {
    return new Promise((resolveWs, rejectWs) => {
      const ws = new WebSocket(wsUrl)
      let opened = false
      const timer = setTimeout(() => {
        if (!opened) {
          try { ws.close() } catch {}
          rejectWs(new ToolError('cdp_connect_timeout', `Timed out connecting to CDP WebSocket ${wsUrl}`))
        }
      }, 10_000)

      ws.addEventListener('open', () => {
        opened = true
        clearTimeout(timer)
        this.ws = ws
        resolveWs()
      })

      ws.addEventListener('message', event => {
        this._handleMessage(event.data)
      })

      ws.addEventListener('error', () => {
        if (!opened) {
          clearTimeout(timer)
          rejectWs(new ToolError('cdp_connect_failed', `WebSocket error connecting to ${wsUrl}`))
        }
      })

      ws.addEventListener('close', () => {
        clearTimeout(timer)
        this.connected = false
        for (const [id, entry] of this.pending.entries()) {
          clearTimeout(entry.timer)
          entry.reject(new ToolError('cdp_disconnected', 'Browser CDP connection closed.'))
          this.pending.delete(id)
        }
        for (const waiter of Array.from(this.eventWaiters)) {
          this.eventWaiters.delete(waiter)
          waiter.reject?.(new ToolError('cdp_disconnected', 'Browser CDP connection closed.'))
        }
      })
    })
  }

  _handleMessage(raw) {
    let msg
    try {
      msg = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'))
    } catch {
      return
    }

    if (typeof msg.id === 'number') {
      const entry = this.pending.get(msg.id)
      if (!entry) return
      this.pending.delete(msg.id)
      clearTimeout(entry.timer)
      if (msg.error) {
        entry.reject(new ToolError(
          'cdp_error',
          `CDP ${entry.method} failed: ${msg.error.message || JSON.stringify(msg.error)}`,
          '',
          { cdpCode: msg.error.code }
        ))
      } else {
        entry.resolve(msg.result ?? {})
      }
      return
    }

    if (typeof msg.method === 'string') {
      this._handleEvent(msg.method, msg.params || {}, msg.sessionId || null)
    }
  }

  _handleEvent(method, params, sessionId) {
    if (method === 'Target.attachedToTarget') {
      const info = params.targetInfo
      if (info && info.type === 'page' && params.sessionId) {
        this._registerPageSession(info, params.sessionId).catch(() => {})
      }
    } else if (method === 'Target.detachedFromTarget') {
      const targetId = this.sessionToTarget.get(params.sessionId)
      if (targetId) {
        this._rejectSessionPending(params.sessionId, new ToolError('page_closed', 'Target session detached.'))
        this.sessionToTarget.delete(params.sessionId)
        this.pages.delete(targetId)
        if (this.activeTargetId === targetId) {
          this.activeTargetId = this.pages.keys().next().value || null
        }
      }
    } else if (method === 'Target.targetInfoChanged') {
      const info = params.targetInfo
      if (info && this.pages.has(info.targetId)) {
        const page = this.pages.get(info.targetId)
        if (info.url) page.url = info.url
        if (info.title !== undefined) page.title = info.title
      }
    } else if (method === 'Target.targetDestroyed') {
      const page = this.pages.get(params.targetId)
      if (page) {
        this._rejectSessionPending(page.sessionId, new ToolError('page_closed', 'Page target was closed.'))
        this.sessionToTarget.delete(page.sessionId)
        this.pages.delete(params.targetId)
        if (this.activeTargetId === params.targetId) {
          this.activeTargetId = this.pages.keys().next().value || null
        }
      }
    } else if (sessionId) {
      const targetId = this.sessionToTarget.get(sessionId)
      const page = targetId ? this.pages.get(targetId) : null
      if (page) {
        if (method === 'Page.javascriptDialogOpening') {
          page.activeDialog = {
            type: params.type || 'alert',
            message: params.message ?? '',
            defaultPrompt: params.defaultPrompt ?? '',
            url: params.url || page.url,
          }
          // Immediately abort any pending DOM/Runtime/Input commands on this session to prevent deadlock!
          this._rejectSessionPending(sessionId, new DialogOpenError(page.activeDialog), 'Page.handleJavaScriptDialog')
        } else if (method === 'Page.javascriptDialogClosed') {
          page.activeDialog = null
        } else if (method === 'Fetch.requestPaused') {
          const reqUrl = params.request?.url || ''
          let blocked = false
          if (reqUrl && reqUrl !== 'about:blank') {
            try {
              checkNavigationUrl(reqUrl, {
                allowLoopback: this.options.allowLoopback,
                blockedHosts: this.options.blockedHosts,
                policy: this.activeCtx?.policy,
              })
            } catch {
              blocked = true
            }
          }
          if (blocked) {
            this.send('Fetch.failRequest', { requestId: params.requestId, errorReason: 'BlockedByClient' }, sessionId).catch(() => {})
          } else {
            this.send('Fetch.continueRequest', { requestId: params.requestId }, sessionId).catch(() => {})
          }
        } else if (method === 'Page.frameNavigated' && !params.frame?.parentId) {
          if (params.frame?.url) page.url = params.frame.url
          this.invalidatePage(page)
        } else if (method === 'Page.navigatedWithinDocument') {
          if (params.url) page.url = params.url
          this.invalidatePage(page)
        } else if (method === 'DOM.documentUpdated') {
          this.invalidatePage(page)
        }
      }
    }

    for (const waiter of Array.from(this.eventWaiters)) {
      if (waiter.filter(method, params, sessionId)) {
        this.eventWaiters.delete(waiter)
        waiter.resolve({ method, params, sessionId })
      }
    }
  }

  _rejectSessionPending(sessionId, error, exceptMethod = null) {
    for (const [id, entry] of this.pending.entries()) {
      if (entry.sessionId !== sessionId) continue
      if (exceptMethod && entry.method === exceptMethod) continue
      clearTimeout(entry.timer)
      this.pending.delete(id)
      entry.reject(error)
    }
  }

  async _registerPageSession(targetInfo, sessionId) {
    let page = this.pages.get(targetInfo.targetId)
    if (page && page.sessionId === sessionId) {
      if (targetInfo.url) page.url = targetInfo.url
      if (targetInfo.title !== undefined) page.title = targetInfo.title
      return page.readyPromise
    }

    page = {
      targetId: targetInfo.targetId,
      sessionId,
      url: targetInfo.url || 'about:blank',
      title: targetInfo.title || '',
      activeDialog: null,
      generation: 1,
      uidMap: new Map(),
      snapshots: new Map(),
      readyPromise: null,
    }
    this.pages.set(targetInfo.targetId, page)
    this.sessionToTarget.set(sessionId, targetInfo.targetId)
    if (!this.activeTargetId) this.activeTargetId = targetInfo.targetId

    page.readyPromise = (async () => {
      const enables = [
        this.send('Page.enable', {}, sessionId),
        this.send('DOM.enable', {}, sessionId),
        this.send('Accessibility.enable', {}, sessionId),
        this.send('Runtime.enable', {}, sessionId),
        this.send('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document' }] }, sessionId),
      ]
      if (this.ownedBrowser && this.options.viewport) {
        enables.push(
          this.send('Emulation.setDeviceMetricsOverride', {
            width: this.options.viewport.width,
            height: this.options.viewport.height,
            deviceScaleFactor: 1,
            mobile: false,
          }, sessionId)
        )
      }
      await Promise.allSettled(enables)
    })()

    return page.readyPromise
  }

  async _waitForPageAttached(targetId, timeoutMs = 5000) {
    const existing = this.pages.get(targetId)
    if (existing) {
      await existing.readyPromise
      return existing
    }
    // Try explicit attach if auto-attach hasn't delivered yet
    const attachPromise = this.send('Target.attachToTarget', { targetId, flatten: true })
      .then(async ({ sessionId }) => {
        const { targetInfo } = await this.send('Target.getTargetInfo', { targetId }).catch(() => ({ targetInfo: { targetId, type: 'page' } }))
        await this._registerPageSession(targetInfo || { targetId, type: 'page' }, sessionId)
        return this.pages.get(targetId)
      })
      .catch(() => null)

    const eventPromise = this.waitForEvent(
      (method, params) => method === 'Target.attachedToTarget' && params.targetInfo?.targetId === targetId,
      timeoutMs
    ).then(async () => {
      const page = this.pages.get(targetId)
      if (page) await page.readyPromise
      return page
    }).catch(() => null)

    const page = await Promise.race([attachPromise, eventPromise])
    if (!page) {
      const late = this.pages.get(targetId)
      if (late) {
        await late.readyPromise
        return late
      }
      throw new ToolError('page_attach_timeout', `Timed out attaching to page ${targetId}.`)
    }
    return page
  }

  waitForEvent(filter, timeoutMs = 10_000, signal = null) {
    return new Promise((resolveEvent, rejectEvent) => {
      if (signal?.aborted) {
        rejectEvent(new ToolError('aborted', 'Operation aborted.'))
        return
      }
      const waiter = {
        filter,
        resolve: val => {
          clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
          resolveEvent(val)
        },
        reject: err => {
          clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
          rejectEvent(err)
        },
      }
      const onAbort = () => {
        clearTimeout(timer)
        this.eventWaiters.delete(waiter)
        rejectEvent(new ToolError('aborted', 'Operation aborted.'))
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort)
        this.eventWaiters.delete(waiter)
        rejectEvent(new ToolError('timeout', 'Timed out waiting for browser event.'))
      }, timeoutMs)

      signal?.addEventListener('abort', onAbort, { once: true })
      this.eventWaiters.add(waiter)
    })
  }

  invalidatePage(page) {
    page.generation += 1
    page.uidMap = new Map()
  }

  send(method, params = {}, sessionId = undefined, { timeoutMs = DEFAULT_CDP_TIMEOUT_MS, signal = null } = {}) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new ToolError('cdp_disconnected', 'CDP WebSocket is not open.'))
    }
    if (sessionId && method !== 'Page.handleJavaScriptDialog') {
      const targetId = this.sessionToTarget.get(sessionId)
      const page = targetId ? this.pages.get(targetId) : null
      if (page?.activeDialog) {
        return Promise.reject(new DialogOpenError(page.activeDialog))
      }
    }
    if (signal?.aborted) {
      return Promise.reject(new ToolError('aborted', 'Operation aborted.'))
    }

    const id = this.nextId++
    const payload = { id, method, params }
    if (sessionId) payload.sessionId = sessionId

    return new Promise((resolveCmd, rejectCmd) => {
      const onAbort = () => {
        const entry = this.pending.get(id)
        if (!entry) return
        clearTimeout(entry.timer)
        this.pending.delete(id)
        rejectCmd(new ToolError('aborted', `CDP ${method} aborted.`))
      }

      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort)
        this.pending.delete(id)
        rejectCmd(new ToolError('cdp_timeout', `CDP ${method} timed out after ${timeoutMs}ms.`))
      }, timeoutMs)

      signal?.addEventListener('abort', onAbort, { once: true })
      this.pending.set(id, {
        sessionId: sessionId || null,
        method,
        timer,
        resolve: val => {
          signal?.removeEventListener('abort', onAbort)
          resolveCmd(val)
        },
        reject: err => {
          signal?.removeEventListener('abort', onAbort)
          rejectCmd(err)
        },
      })

      try {
        this.ws.send(JSON.stringify(payload))
      } catch (err) {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        this.pending.delete(id)
        rejectCmd(new ToolError('cdp_send_failed', `Failed to send CDP command ${method}: ${err.message}`))
      }
    })
  }

  async resolvePage(pageId, ctx) {
    await this.ensureConnected(ctx)
    const id = pageId || this.activeTargetId
    if (!id || !this.pages.has(id)) {
      throw new ToolError(
        'no_such_page',
        pageId ? `Page "${pageId}" does not exist.` : 'No active browser page is available.',
        'Call browser_list_pages to see open pages or browser_new_page to open one.'
      )
    }
    const page = this.pages.get(id)
    if (page.readyPromise) await page.readyPromise
    return page
  }

  resolveUid(page, uid) {
    if (typeof uid !== 'string' || !/^\d+_\d+$/.test(uid)) {
      throw new ToolError(
        'no_such_uid',
        `Invalid element uid "${uid}".`,
        'Call browser_snapshot to obtain valid element uids.'
      )
    }
    const [genStr] = uid.split('_')
    const gen = Number(genStr)
    if (gen !== page.generation) {
      throw new ToolError(
        'stale_snapshot',
        `Element uid "${uid}" is from an older snapshot generation (${gen} != current ${page.generation}).`,
        'Call browser_snapshot to inspect the updated page before acting on elements.'
      )
    }
    const entry = page.uidMap.get(uid)
    if (!entry) {
      throw new ToolError(
        'no_such_uid',
        `Element uid "${uid}" was not found in the current snapshot.`,
        'Call browser_snapshot or browser_find to get valid uids.'
      )
    }
    return entry
  }

  async getPageMetadata(page, signal) {
    try {
      const res = await this.send('Runtime.evaluate', {
        expression: `(() => ({
          url: location.href,
          title: document.title || '',
          scrollX: window.scrollX || 0,
          scrollY: window.scrollY || 0,
          innerWidth: window.innerWidth || 0,
          innerHeight: window.innerHeight || 0,
          scrollWidth: document.documentElement?.scrollWidth || 0,
          scrollHeight: document.documentElement?.scrollHeight || 0
        }))()`,
        returnByValue: true,
      }, page.sessionId, { timeoutMs: 5000, signal })
      const val = res?.result?.value
      if (val && typeof val === 'object') {
        page.url = val.url || page.url
        page.title = val.title ?? page.title
        return val
      }
    } catch (err) {
      if (err instanceof DialogOpenError) throw err
    }
    return {
      url: page.url,
      title: page.title,
      scrollX: 0,
      scrollY: 0,
      innerWidth: this.options.viewport.width,
      innerHeight: this.options.viewport.height,
      scrollWidth: this.options.viewport.width,
      scrollHeight: this.options.viewport.height,
    }
  }

  async buildSnapshot(page, { filter = 'all', scope = 'full', startLine = 1, endLine = null, signal = null } = {}) {
    if (page.activeDialog) throw new DialogOpenError(page.activeDialog)
    const meta = await this.getPageMetadata(page, signal)

    // Fetch AXTree and DOMSnapshot in parallel
    const [axRes, domSnapRes] = await Promise.all([
      this.send('Accessibility.getFullAXTree', {}, page.sessionId, { signal }),
      this.send('DOMSnapshot.captureSnapshot', { computedStyles: [] }, page.sessionId, { signal }).catch(() => null),
    ])

    const domInfoByBackendId = extractDomSnapshotInfo(domSnapRes)
    const nodes = axRes?.nodes || []

    // Advance generation and reset uidMap for this fresh snapshot
    page.generation += 1
    const gen = page.generation
    page.uidMap = new Map()

    const byId = new Map()
    for (const node of nodes) {
      byId.set(node.nodeId, node)
    }

    const lines = []
    let counter = 0
    const visited = new Set()

    const isInViewport = bounds => {
      if (!bounds) return true
      const [bx, by, bw, bh] = bounds
      if (bw <= 0 && bh <= 0) return false
      // DOMSnapshot layout bounds are in document coordinates; compare against visible scroll rect
      const vx1 = meta.scrollX
      const vy1 = meta.scrollY
      const vx2 = vx1 + meta.innerWidth
      const vy2 = vy1 + meta.innerHeight
      return !(bx + bw < vx1 || bx > vx2 || by + bh < vy1 || by > vy2)
    }

    const visit = (node, depth, parentName, parentRole) => {
      if (!node || visited.has(node.nodeId)) return
      visited.add(node.nodeId)

      const role = String(node.role?.value || '').toLowerCase()
      const name = typeof node.name?.value === 'string' ? node.name.value.trim() : ''
      const value = node.value?.value !== undefined && node.value?.value !== null ? String(node.value.value) : null
      const backendNodeId = typeof node.backendDOMNodeId === 'number' ? node.backendDOMNodeId : null
      const domInfo = backendNodeId !== null ? domInfoByBackendId.get(backendNodeId) : null

      const ignored = Boolean(node.ignored)
      const isRoot = role === 'rootwebarea' || role === 'webarea'
      const isInteractive = INTERACTIVE_ROLES.has(role) || domInfo?.interactive === true
      const isStaticText = role === 'statictext' || role === 'inlinetextbox'

      let emit = !ignored && !isRoot
      if (emit && role === 'inlinetextbox') emit = false
      if (emit && role === 'statictext' && SKIP_TEXT_PARENT_ROLES.has(parentRole) && name === parentName) emit = false
      if (emit && role === 'generic' && !name && !value && !domInfo?.href) emit = false
      if (emit && role === 'none' && !name && !value) emit = false

      if (emit && filter === 'interactive' && !isInteractive) {
        emit = false
      }

      if (emit && scope === 'viewport' && domInfo?.bounds && !isInViewport(domInfo.bounds)) {
        emit = false
      }

      let nextDepth = depth
      if (emit) {
        const uid = `${gen}_${++counter}`
        const props = extractAxProps(node.properties)
        const href = domInfo?.href || props.url || null
        const attrs = []
        if (value !== null && value !== '' && value !== name) attrs.push(`value=${JSON.stringify(value)}`)
        if (href) attrs.push(`href=${JSON.stringify(href)}`)
        if (props.checked !== undefined) attrs.push(`checked=${props.checked}`)
        if (props.selected !== undefined) attrs.push(`selected=${props.selected}`)
        if (props.expanded !== undefined) attrs.push(`expanded=${props.expanded}`)
        if (props.disabled) attrs.push('disabled=true')
        if (props.required) attrs.push('required=true')
        if (domInfo?.inputType && role === 'textbox') attrs.push(`type=${JSON.stringify(domInfo.inputType)}`)

        const indent = '  '.repeat(Math.min(depth, 10))
        const namePart = name ? ` ${JSON.stringify(name)}` : ''
        const attrPart = attrs.length > 0 ? ' ' + attrs.join(' ') : ''
        const line = `${indent}[${uid}] ${role || 'element'}${namePart}${attrPart}`
        lines.push(line)

        page.uidMap.set(uid, {
          uid,
          backendNodeId,
          sessionId: page.sessionId,
          role: role || 'element',
          name,
          value,
          href,
          line: line.trim(),
          interactive: isInteractive,
        })
        nextDepth = depth + 1
      }

      if (Array.isArray(node.childIds)) {
        for (const childId of node.childIds) {
          const child = byId.get(childId)
          if (child) visit(child, nextDepth, name || parentName, role || parentRole)
        }
      }
    }

    if (nodes.length > 0) {
      visit(nodes[0], 0, '', '')
    }

    const snapshot_id = `snap_${gen}_${Date.now().toString(36)}`
    const snapshotRecord = {
      snapshot_id,
      generation: gen,
      page_id: page.targetId,
      url: meta.url,
      title: meta.title,
      filter,
      scope,
      lines,
    }
    page.snapshots.set(snapshot_id, snapshotRecord)
    if (page.snapshots.size > MAX_SNAPSHOT_CACHE) {
      const oldestKey = page.snapshots.keys().next().value
      page.snapshots.delete(oldestKey)
    }

    return formatSnapshotSlice(snapshotRecord, startLine, endLine)
  }

  async waitForNavigationSettle(page, waitUntil = 'load', timeoutMs = 10_000, signal = null) {
    const eventName = waitUntil === 'domcontentloaded' ? 'Page.domContentEventFired' : 'Page.loadEventFired'
    try {
      await Promise.race([
        this.waitForEvent(
          (method, _params, sid) => sid === page.sessionId && (method === eventName || method === 'Page.javascriptDialogOpening'),
          timeoutMs,
          signal
        ),
      ])
    } catch (err) {
      if (err?.code === 'aborted') throw err
      // Load event timeout is non-fatal for SPAs or already-settled pages
    }
  }

  async close() {
    if (this.closed) return
    this.closed = true
    this.connected = false

    const ws = this.ws
    this.ws = null

    if (this.ownedBrowser && ws && ws.readyState === WebSocket.OPEN) {
      try {
        await new Promise(resolveSend => {
          const id = this.nextId++
          const timer = setTimeout(resolveSend, 1200)
          const prev = this.pending
          prev.set(id, {
            sessionId: null,
            method: 'Browser.close',
            timer,
            resolve: () => { clearTimeout(timer); resolveSend() },
            reject: () => { clearTimeout(timer); resolveSend() },
          })
          try {
            ws.send(JSON.stringify({ id, method: 'Browser.close', params: {} }))
          } catch {
            clearTimeout(timer)
            prev.delete(id)
            resolveSend()
          }
        })
      } catch {}
    }

    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer)
      entry.reject(new ToolError('browser_closed', 'Browser manager was closed.'))
      this.pending.delete(id)
    }

    if (ws) {
      try { ws.close() } catch {}
    }

    if (this.ownedBrowser && this.child) {
      const child = this.child
      this.child = null
      if (child.exitCode === null && !child.killed) {
        await new Promise(resolveExit => {
          let done = false
          const finish = () => {
            if (done) return
            done = true
            clearTimeout(termTimer)
            clearTimeout(killTimer)
            resolveExit()
          }
          child.once('exit', finish)
          const termTimer = setTimeout(() => {
            try { child.kill('SIGTERM') } catch {}
          }, 300)
          const killTimer = setTimeout(() => {
            try { child.kill('SIGKILL') } catch {}
            finish()
          }, 2500)
        })
      }
    }

    if (this.ownedBrowser && this.userDataDir) {
      const dir = this.userDataDir
      this.userDataDir = null
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          rmSync(dir, { recursive: true, force: true })
          break
        } catch {
          await sleep(100).catch(() => {})
        }
      }
    }

    this._unregisterProcessCleanup()
    this.pages.clear()
    this.sessionToTarget.clear()
    this.activeTargetId = null
  }
}

function extractAxProps(properties) {
  const out = {}
  if (!Array.isArray(properties)) return out
  for (const prop of properties) {
    if (!prop?.name) continue
    const val = prop.value?.value
    if (prop.name === 'checked') out.checked = val === 'true' || val === true
    else if (prop.name === 'selected') out.selected = Boolean(val)
    else if (prop.name === 'expanded') out.expanded = Boolean(val)
    else if (prop.name === 'disabled') out.disabled = Boolean(val)
    else if (prop.name === 'required') out.required = Boolean(val)
    else if (prop.name === 'url' && typeof val === 'string') out.url = val
  }
  return out
}

function extractDomSnapshotInfo(domSnap) {
  const map = new Map()
  if (!domSnap || !Array.isArray(domSnap.documents) || !Array.isArray(domSnap.strings)) return map
  const strings = domSnap.strings
  const doc = domSnap.documents[0]
  if (!doc?.nodes) return map

  const backendIds = doc.nodes.backendNodeId || []
  const nodeNames = doc.nodes.nodeName || []
  const attrsList = doc.nodes.attributes || []

  const layoutIndexToBounds = new Map()
  const layoutNodes = doc.layout?.nodeIndex || []
  const layoutBounds = doc.layout?.bounds || []
  for (let i = 0; i < layoutNodes.length; i++) {
    layoutIndexToBounds.set(layoutNodes[i], layoutBounds[i])
  }

  for (let i = 0; i < backendIds.length; i++) {
    const backendId = backendIds[i]
    if (typeof backendId !== 'number' || backendId <= 0) continue
    const tag = String(strings[nodeNames[i]] || '').toLowerCase()
    const rawAttrs = attrsList[i] || []
    let href = null
    let inputType = null
    let interactive = tag === 'a' || tag === 'button' || tag === 'input' || tag === 'select' || tag === 'textarea'

    for (let j = 0; j + 1 < rawAttrs.length; j += 2) {
      const attrName = String(strings[rawAttrs[j]] || '').toLowerCase()
      const attrVal = String(strings[rawAttrs[j + 1]] || '')
      if (attrName === 'href' && attrVal) href = attrVal
      else if (attrName === 'type') inputType = attrVal.toLowerCase()
      else if (attrName === 'contenteditable' && attrVal !== 'false') interactive = true
      else if (attrName === 'tabindex' && attrVal !== '-1') interactive = true
    }

    map.set(backendId, {
      tag,
      href,
      inputType,
      interactive,
      bounds: layoutIndexToBounds.get(i) || null,
    })
  }
  return map
}

function formatSnapshotSlice(record, startLine = 1, endLine = null) {
  const total = record.lines.length
  const start = Math.max(1, Number.isInteger(startLine) ? startLine : 1)
  const defaultEnd = Math.min(total, start + 199)
  const end = endLine == null ? defaultEnd : Math.min(total, Math.max(start, endLine))
  const sliced = total === 0 ? [] : record.lines.slice(start - 1, end)
  return {
    ok: true,
    page_id: record.page_id,
    url: record.url,
    title: record.title,
    snapshot_id: record.snapshot_id,
    generation: record.generation,
    filter: record.filter,
    scope: record.scope,
    total_lines: total,
    start_line: total === 0 ? 0 : start,
    end_line: total === 0 ? 0 : end,
    truncated: end < total,
    tree: sliced.join('\n'),
  }
}

async function resolveElementCenter(mgr, page, backendNodeId, signal) {
  if (typeof backendNodeId !== 'number') {
    throw new ToolError('element_not_addressable', 'Target element does not have a DOM backendNodeId.')
  }
  await mgr.send('DOM.scrollIntoViewIfNeeded', { backendNodeId }, page.sessionId, { signal }).catch(() => {})

  let quad = null
  try {
    const { quads } = await mgr.send('DOM.getContentQuads', { backendNodeId }, page.sessionId, { signal })
    if (Array.isArray(quads) && quads.length > 0 && quads[0].length >= 8) {
      quad = quads[0]
    }
  } catch (err) {
    if (err instanceof DialogOpenError) throw err
  }

  if (!quad) {
    const { model } = await mgr.send('DOM.getBoxModel', { backendNodeId }, page.sessionId, { signal })
    const border = model?.content || model?.border
    if (Array.isArray(border) && border.length >= 8) {
      quad = border
    }
  }

  if (!quad) {
    throw new ToolError(
      'element_not_visible',
      'Element has no visible layout box to click.',
      'Scroll the page or verify the element is visible.'
    )
  }

  const cx = Math.round((quad[0] + quad[2] + quad[4] + quad[6]) / 4)
  const cy = Math.round((quad[1] + quad[3] + quad[5] + quad[7]) / 4)
  return { x: cx, y: cy }
}

async function fillSingleElement(mgr, page, entry, value, signal) {
  if (typeof entry.backendNodeId !== 'number') {
    throw new ToolError('element_not_addressable', `Element ${entry.uid} has no DOM backendNodeId.`)
  }
  const { object } = await mgr.send('DOM.resolveNode', { backendNodeId: entry.backendNodeId }, page.sessionId, { signal })
  if (!object?.objectId) {
    throw new ToolError('stale_snapshot', `Element ${entry.uid} is no longer attached to the DOM.`, 'Call browser_snapshot again.')
  }

  const res = await mgr.send('Runtime.callFunctionOn', {
    objectId: object.objectId,
    arguments: [{ value }],
    returnByValue: true,
    functionDeclaration: `function(val) {
      const el = this;
      if (!el || el.nodeType !== 1) return { ok: false, error: 'Target is not a DOM Element' };
      el.scrollIntoView({ block: 'center', inline: 'center' });
      try { el.focus(); } catch {}
      const tag = (el.tagName || '').toLowerCase();

      if (tag === 'select') {
        const strVal = String(val);
        let matched = false;
        for (let i = 0; i < el.options.length; i++) {
          const opt = el.options[i];
          if (opt.value === strVal || (opt.textContent || '').trim() === strVal) {
            el.selectedIndex = i;
            matched = true;
            break;
          }
        }
        if (!matched) el.value = strVal;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true, tag, value: el.value };
      }

      if (tag === 'input' && (el.type === 'checkbox' || el.type === 'radio')) {
        const nextChecked = typeof val === 'boolean' ? val : String(val).toLowerCase() !== 'false' && val !== '' && val !== '0';
        const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'checked');
        const prev = el.checked;
        if (desc && typeof desc.set === 'function') desc.set.call(el, nextChecked);
        else el.checked = nextChecked;
        if (el._valueTracker) el._valueTracker.setValue(String(prev));
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true, tag, type: el.type, checked: el.checked };
      }

      if (tag === 'input' || tag === 'textarea') {
        const strVal = String(val);
        const proto = tag === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const desc = Object.getOwnPropertyDescriptor(proto, 'value');
        const prev = el.value;
        if (desc && typeof desc.set === 'function') desc.set.call(el, strVal);
        else el.value = strVal;
        if (el._valueTracker) el._valueTracker.setValue(prev);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true, tag, value: el.value };
      }

      if (el.isContentEditable) {
        const strVal = String(val);
        el.textContent = strVal;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true, tag, contentEditable: true, value: el.textContent };
      }

      return { ok: false, error: 'Element <' + tag + '> is not fillable (expected input, textarea, select, or contenteditable)' };
    }`,
  }, page.sessionId, { signal })

  const out = res?.result?.value
  if (!out || out.ok !== true) {
    throw new ToolError('fill_failed', out?.error || `Failed to fill element ${entry.uid}.`)
  }
  return out
}

// --- Tool Factory ---

function defineTool(def) {
  const { execute, ...meta } = def
  return {
    ...meta,
    async execute(args = {}, ctx = {}) {
      try {
        validateToolArguments(meta.parameters, args ?? {})
        return await execute(args ?? {}, ctx ?? {})
      } catch (err) {
        if (err instanceof ToolError) {
          return errResult(err.code, err.message, err.hint, err.extra)
        }
        if (err?.message?.startsWith('Invalid tool arguments:')) {
          return errResult('invalid_arguments', err.message, 'Check the tool schema and provide valid arguments.')
        }
        return errResult('browser_error', err?.message || String(err))
      }
    },
  }
}

export function createBrowserTools({
  cdpUrl = null,
  headless = true,
  allowScript = false,
  allowLoopback = true,
  allowRemoteCdp = false,
  blockedHosts = [],
  executablePath = null,
  viewport = { width: 1280, height: 800 },
} = {}) {
  const options = {
    cdpUrl,
    headless: Boolean(headless),
    allowScript: Boolean(allowScript),
    allowLoopback: Boolean(allowLoopback),
    allowRemoteCdp: Boolean(allowRemoteCdp),
    blockedHosts: Array.isArray(blockedHosts) ? [...blockedHosts] : [],
    executablePath,
    viewport: {
      width: Number.isInteger(viewport?.width) && viewport.width > 0 ? viewport.width : 1280,
      height: Number.isInteger(viewport?.height) && viewport.height > 0 ? viewport.height : 800,
    },
  }

  const mgr = new BrowserSessionManager(options)
  const navOpts = ctx => ({
    allowLoopback: options.allowLoopback,
    blockedHosts: options.blockedHosts,
    policy: ctx?.policy,
  })

  const tools = [
    defineTool({
      name: 'browser_list_pages',
      category: 'browser',
      description: 'List all open browser pages/tabs with their page_id, URL, title, and active status.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      readOnly: true,
      destructive: false,
      gate: 'browser_read',
      describeCall: () => 'List open browser pages',
      async execute(_args, ctx) {
        await mgr.ensureConnected(ctx)
        const pages = []
        for (const page of mgr.pages.values()) {
          pages.push({
            page_id: page.targetId,
            url: page.url,
            title: page.title,
            active: page.targetId === mgr.activeTargetId,
            has_dialog: Boolean(page.activeDialog),
          })
        }
        return okJson({ ok: true, active_page_id: mgr.activeTargetId, pages })
      },
    }),

    defineTool({
      name: 'browser_new_page',
      category: 'browser',
      description: 'Open a new browser tab/page, optionally navigating to a URL, and select it as active.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'Optional http(s) URL to open (defaults to about:blank).' },
          include_snapshot: { type: 'boolean', description: 'Include a fresh accessibility snapshot.' },
        },
        additionalProperties: false,
      },
      readOnly: false,
      destructive: false,
      gate: 'browser_act',
      describeCall: args => `Open new browser page${args?.url ? ': ' + args.url : ''}`,
      async execute(args, ctx) {
        const targetUrl = args.url
          ? checkNavigationUrl(args.url, navOpts(ctx))
          : 'about:blank'
        await mgr.ensureConnected(ctx)
        const { targetId } = await mgr.send('Target.createTarget', { url: targetUrl }, undefined, { signal: ctx.signal })
        const page = await mgr._waitForPageAttached(targetId, 8000)
        mgr.activeTargetId = page.targetId
        if (targetUrl !== 'about:blank') {
          await mgr.waitForNavigationSettle(page, 'load', 8000, ctx.signal)
        }
        const meta = await mgr.getPageMetadata(page, ctx.signal)
        const payload = { ok: true, page_id: page.targetId, url: meta.url, title: meta.title }
        if (args.include_snapshot && !page.activeDialog) {
          payload.snapshot = await mgr.buildSnapshot(page, { signal: ctx.signal })
        } else if (page.activeDialog) {
          payload.dialog_open = true
          payload.dialog = page.activeDialog
        }
        return okJson(payload)
      },
    }),

    defineTool({
      name: 'browser_select_page',
      category: 'browser',
      description: 'Switch the active browser tab/page by page_id.',
      parameters: {
        type: 'object',
        properties: {
          page_id: { type: 'string', minLength: 1 },
        },
        required: ['page_id'],
        additionalProperties: false,
      },
      readOnly: false,
      destructive: false,
      gate: 'browser_act',
      describeCall: args => `Select browser page ${args?.page_id || ''}`,
      async execute(args, ctx) {
        const page = await mgr.resolvePage(args.page_id, ctx)
        await mgr.send('Target.activateTarget', { targetId: page.targetId }, undefined, { signal: ctx.signal })
        mgr.activeTargetId = page.targetId
        return okJson({
          ok: true,
          page_id: page.targetId,
          url: page.url,
          title: page.title,
          has_dialog: Boolean(page.activeDialog),
        })
      },
    }),

    defineTool({
      name: 'browser_close_page',
      category: 'browser',
      description: 'Close a browser tab/page by page_id (defaults to the currently active page).',
      parameters: {
        type: 'object',
        properties: {
          page_id: { type: 'string', minLength: 1 },
        },
        additionalProperties: false,
      },
      readOnly: false,
      destructive: false,
      gate: 'browser_act',
      describeCall: args => `Close browser page ${args?.page_id || '(active)'}`,
      async execute(args, ctx) {
        const page = await mgr.resolvePage(args.page_id, ctx)
        const targetId = page.targetId
        await mgr.send('Target.closeTarget', { targetId }, undefined, { signal: ctx.signal })
        mgr.pages.delete(targetId)
        mgr.sessionToTarget.delete(page.sessionId)
        if (mgr.activeTargetId === targetId) {
          mgr.activeTargetId = mgr.pages.keys().next().value || null
        }
        return okJson({ ok: true, closed_page_id: targetId, active_page_id: mgr.activeTargetId })
      },
    }),

    defineTool({
      name: 'browser_navigate',
      category: 'browser',
      description: 'Navigate the active (or specified) page to a URL, back, forward, or reload.',
      parameters: {
        type: 'object',
        properties: {
          type: { type: 'string', enum: ['url', 'back', 'forward', 'reload'] },
          url: { type: 'string' },
          page_id: { type: 'string' },
          include_snapshot: { type: 'boolean' },
        },
        additionalProperties: false,
      },
      readOnly: false,
      destructive: false,
      gate: 'browser_act',
      describeCall: args => `Navigate browser (${args?.type || 'url'}${args?.url ? ': ' + args.url : ''})`,
      async execute(args, ctx) {
        const navType = args.type || 'url'
        let safeUrl = null
        if (navType === 'url') {
          if (!args.url) {
            throw new ToolError('invalid_arguments', 'url is required when type is "url".')
          }
          // Enforce URL safety BEFORE launching Chrome!
          safeUrl = checkNavigationUrl(args.url, navOpts(ctx))
        }

        const page = await mgr.resolvePage(args.page_id, ctx)
        if (page.activeDialog) throw new DialogOpenError(page.activeDialog)

        mgr.activeCtx = ctx
        const loadWait = mgr.waitForNavigationSettle(page, 'load', 10_000, ctx.signal)
        // Prevent unhandledRejection if the CDP send() below fails or aborts before `await loadWait`.
        loadWait.catch(() => {})
        if (navType === 'url') {
          const navRes = await mgr.send('Page.navigate', { url: safeUrl }, page.sessionId, { signal: ctx.signal })
          if (navRes.errorText) {
            throw new ToolError('navigation_failed', `Navigation failed: ${navRes.errorText}`)
          }
          await loadWait
        } else if (navType === 'reload') {
          await mgr.send('Page.reload', {}, page.sessionId, { signal: ctx.signal })
          await loadWait
        } else if (navType === 'back' || navType === 'forward') {
          const hist = await mgr.send('Page.getNavigationHistory', {}, page.sessionId, { signal: ctx.signal })
          const delta = navType === 'back' ? -1 : 1
          const nextIdx = hist.currentIndex + delta
          const entry = hist.entries?.[nextIdx]
          if (!entry) {
            throw new ToolError('no_history_entry', `Cannot navigate ${navType}: no history entry available.`)
          }
          await mgr.send('Page.navigateToHistoryEntry', { entryId: entry.id }, page.sessionId, { signal: ctx.signal })
          await loadWait
        }

        mgr.invalidatePage(page)
        if (page.activeDialog) {
          return okJson({
            ok: true,
            page_id: page.targetId,
            url: page.url,
            dialog_open: true,
            dialog: page.activeDialog,
            hint: 'A JavaScript dialog opened during navigation; call browser_handle_dialog.',
          })
        }

        const meta = await mgr.getPageMetadata(page, ctx.signal)
        const payload = { ok: true, page_id: page.targetId, url: meta.url, title: meta.title }
        if (args.include_snapshot) {
          payload.snapshot = await mgr.buildSnapshot(page, { signal: ctx.signal })
        }
        return okJson(payload)
      },
    }),

    defineTool({
      name: 'browser_snapshot',
      category: 'browser',
      description: 'Capture a structured accessibility/DOM snapshot with generation-tagged element uids, or paginate a cached snapshot_id.',
      parameters: {
        type: 'object',
        properties: {
          page_id: { type: 'string' },
          filter: { type: 'string', enum: ['all', 'interactive'] },
          scope: { type: 'string', enum: ['viewport', 'full'] },
          snapshot_id: { type: 'string' },
          start_line: { type: 'integer', minimum: 1 },
          end_line: { type: 'integer', minimum: 1 },
        },
        additionalProperties: false,
      },
      readOnly: true,
      destructive: false,
      gate: 'browser_read',
      describeCall: args => `Snapshot browser page (${args?.filter || 'all'}/${args?.scope || 'full'})`,
      async execute(args, ctx) {
        const page = await mgr.resolvePage(args.page_id, ctx)
        if (page.activeDialog) throw new DialogOpenError(page.activeDialog)

        if (args.snapshot_id) {
          const cached = page.snapshots.get(args.snapshot_id)
          if (!cached) {
            throw new ToolError(
              'stale_snapshot',
              `Cached snapshot "${args.snapshot_id}" was not found.`,
              'Call browser_snapshot without snapshot_id to capture a fresh snapshot.'
            )
          }
          return okJson(formatSnapshotSlice(cached, args.start_line ?? 1, args.end_line ?? null))
        }

        const result = await mgr.buildSnapshot(page, {
          filter: args.filter || 'all',
          scope: args.scope || 'full',
          startLine: args.start_line ?? 1,
          endLine: args.end_line ?? null,
          signal: ctx.signal,
        })
        return okJson(result)
      },
    }),

    defineTool({
      name: 'browser_find',
      category: 'browser',
      description: 'Find elements on the page by text, ARIA role, CSS selector, or ReDoS-safe regex pattern.',
      parameters: {
        type: 'object',
        properties: {
          by: { type: 'string', enum: ['text', 'role', 'selector', 'pattern'] },
          query: { type: 'string', minLength: 1 },
          limit: { type: 'integer', minimum: 1, maximum: 100 },
          page_id: { type: 'string' },
        },
        required: ['by', 'query'],
        additionalProperties: false,
      },
      readOnly: true,
      destructive: false,
      gate: 'browser_read',
      describeCall: args => `Find browser elements by ${args?.by}: ${args?.query}`,
      async execute(args, ctx) {
        const limit = args.limit ?? 20
        let compiledPattern = null
        if (args.by === 'pattern') {
          try {
            compiledPattern = validateSafePattern(args.query)
          } catch (err) {
            throw new ToolError('invalid_pattern', err.message, 'Use a simple pattern (<=200 chars, no quantified groups, lookarounds, {n,m}, or backreferences).')
          }
        }

        const page = await mgr.resolvePage(args.page_id, ctx)
        if (page.activeDialog) throw new DialogOpenError(page.activeDialog)

        if (page.uidMap.size === 0) {
          await mgr.buildSnapshot(page, { signal: ctx.signal })
        }

        const matches = []
        if (args.by === 'selector') {
          const { root } = await mgr.send('DOM.getDocument', { depth: 0 }, page.sessionId, { signal: ctx.signal })
          const { nodeIds = [] } = await mgr.send('DOM.querySelectorAll', {
            nodeId: root.nodeId,
            selector: args.query,
          }, page.sessionId, { signal: ctx.signal })

          const byBackend = new Map()
          for (const entry of page.uidMap.values()) {
            if (entry.backendNodeId != null) byBackend.set(entry.backendNodeId, entry)
          }

          for (const nodeId of nodeIds.slice(0, limit)) {
            const { node } = await mgr.send('DOM.describeNode', { nodeId }, page.sessionId, { signal: ctx.signal })
            const snapEntry = byBackend.get(node.backendNodeId)
            if (snapEntry) {
              matches.push({
                uid: snapEntry.uid,
                role: snapEntry.role,
                name: snapEntry.name,
                line: snapEntry.line,
              })
            } else {
              matches.push({
                uid: null,
                tag: String(node.localName || node.nodeName || '').toLowerCase(),
                backend_node_id: node.backendNodeId,
              })
            }
          }
        } else {
          const needle = args.query.toLowerCase()
          for (const entry of page.uidMap.values()) {
            let hit = false
            if (args.by === 'text') {
              hit = entry.name.toLowerCase().includes(needle)
                || (entry.value && entry.value.toLowerCase().includes(needle))
                || entry.line.toLowerCase().includes(needle)
            } else if (args.by === 'role') {
              hit = entry.role.toLowerCase() === needle || entry.role.toLowerCase().includes(needle)
            } else if (args.by === 'pattern') {
              hit = compiledPattern.test(entry.name) || compiledPattern.test(entry.line)
            }
            if (hit) {
              matches.push({
                uid: entry.uid,
                role: entry.role,
                name: entry.name,
                ...(entry.value ? { value: entry.value } : {}),
                ...(entry.href ? { href: entry.href } : {}),
                line: entry.line,
              })
              if (matches.length >= limit) break
            }
          }
        }

        return okJson({
          ok: true,
          page_id: page.targetId,
          generation: page.generation,
          by: args.by,
          query: args.query,
          count: matches.length,
          matches,
        })
      },
    }),

    defineTool({
      name: 'browser_click',
      category: 'browser',
      description: 'Scroll an element into view and perform a trusted mouse click (or double-click) by snapshot uid.',
      parameters: {
        type: 'object',
        properties: {
          uid: { type: 'string', minLength: 1 },
          double_click: { type: 'boolean' },
          button: { type: 'string', enum: ['left', 'right', 'middle'] },
          page_id: { type: 'string' },
          include_snapshot: { type: 'boolean' },
        },
        required: ['uid'],
        additionalProperties: false,
      },
      readOnly: false,
      destructive: false,
      gate: 'browser_act',
      describeCall: args => `${args?.double_click ? 'Double-click' : 'Click'} element ${args?.uid || ''}`,
      async execute(args, ctx) {
        const page = await mgr.resolvePage(args.page_id, ctx)
        if (page.activeDialog) throw new DialogOpenError(page.activeDialog)

        const entry = mgr.resolveUid(page, args.uid)
        const point = await resolveElementCenter(mgr, page, entry.backendNodeId, ctx.signal)
        const button = args.button || 'left'
        const buttonsMask = button === 'right' ? 2 : button === 'middle' ? 4 : 1
        const clickCount = args.double_click ? 2 : 1

        let openedDialog = null
        try {
          await mgr.send('Input.dispatchMouseEvent', {
            type: 'mouseMoved',
            x: point.x,
            y: point.y,
            button: 'none',
            buttons: 0,
          }, page.sessionId, { signal: ctx.signal })

          for (let c = 1; c <= clickCount; c++) {
            await mgr.send('Input.dispatchMouseEvent', {
              type: 'mousePressed',
              x: point.x,
              y: point.y,
              button,
              buttons: buttonsMask,
              clickCount: c,
            }, page.sessionId, { signal: ctx.signal })

            await mgr.send('Input.dispatchMouseEvent', {
              type: 'mouseReleased',
              x: point.x,
              y: point.y,
              button,
              buttons: 0,
              clickCount: c,
            }, page.sessionId, { signal: ctx.signal })
          }
        } catch (err) {
          if (err instanceof DialogOpenError) {
            openedDialog = err.dialog
          } else {
            throw err
          }
        }

        // Allow microtasks / click handlers / navigation / dialogs a brief settle window
        await sleep(60, ctx.signal).catch(() => {})
        mgr.invalidatePage(page)

        const dialog = openedDialog || page.activeDialog
        if (dialog) {
          return okJson({
            ok: true,
            page_id: page.targetId,
            clicked: args.uid,
            point,
            dialog_open: true,
            dialog,
            hint: 'Clicking this element opened a JavaScript dialog; call browser_handle_dialog to respond.',
          })
        }

        const payload = {
          ok: true,
          page_id: page.targetId,
          clicked: args.uid,
          point,
          double_click: Boolean(args.double_click),
        }
        if (args.include_snapshot) {
          payload.snapshot = await mgr.buildSnapshot(page, { signal: ctx.signal })
        }
        return okJson(payload)
      },
    }),

    defineTool({
      name: 'browser_fill',
      category: 'browser',
      description: 'Fill an input, textarea, select, checkbox, radio, or contenteditable element by snapshot uid.',
      parameters: {
        type: 'object',
        properties: {
          uid: { type: 'string', minLength: 1 },
          value: { type: ['string', 'boolean', 'number'] },
          page_id: { type: 'string' },
          include_snapshot: { type: 'boolean' },
        },
        required: ['uid', 'value'],
        additionalProperties: false,
      },
      readOnly: false,
      destructive: false,
      gate: 'browser_act',
      describeCall: args => `Fill element ${args?.uid || ''}`,
      async execute(args, ctx) {
        const page = await mgr.resolvePage(args.page_id, ctx)
        if (page.activeDialog) throw new DialogOpenError(page.activeDialog)

        const entry = mgr.resolveUid(page, args.uid)
        const filled = await fillSingleElement(mgr, page, entry, args.value, ctx.signal)
        mgr.invalidatePage(page)

        const payload = { ok: true, page_id: page.targetId, uid: args.uid, result: filled }
        if (args.include_snapshot && !page.activeDialog) {
          payload.snapshot = await mgr.buildSnapshot(page, { signal: ctx.signal })
        }
        return okJson(payload)
      },
    }),

    defineTool({
      name: 'browser_fill_form',
      category: 'browser',
      description: 'Batch-fill multiple form fields using uids from the same snapshot before invalidating once.',
      parameters: {
        type: 'object',
        properties: {
          fields: {
            type: 'array',
            minItems: 1,
            maxItems: 50,
            items: {
              type: 'object',
              properties: {
                uid: { type: 'string', minLength: 1 },
                value: { type: ['string', 'boolean', 'number'] },
              },
              required: ['uid', 'value'],
              additionalProperties: false,
            },
          },
          page_id: { type: 'string' },
          include_snapshot: { type: 'boolean' },
        },
        required: ['fields'],
        additionalProperties: false,
      },
      readOnly: false,
      destructive: false,
      gate: 'browser_act',
      describeCall: args => `Fill ${args?.fields?.length || 0} form fields`,
      async execute(args, ctx) {
        const page = await mgr.resolvePage(args.page_id, ctx)
        if (page.activeDialog) throw new DialogOpenError(page.activeDialog)

        // Resolve and validate ALL uids from the same snapshot generation up front
        const resolved = args.fields.map(field => ({
          entry: mgr.resolveUid(page, field.uid),
          value: field.value,
        }))

        const results = []
        for (const item of resolved) {
          const out = await fillSingleElement(mgr, page, item.entry, item.value, ctx.signal)
          results.push({ uid: item.entry.uid, ...out })
        }

        mgr.invalidatePage(page)

        const payload = { ok: true, page_id: page.targetId, filled: results }
        if (args.include_snapshot && !page.activeDialog) {
          payload.snapshot = await mgr.buildSnapshot(page, { signal: ctx.signal })
        }
        return okJson(payload)
      },
    }),

    defineTool({
      name: 'browser_scroll',
      category: 'browser',
      description: 'Scroll an element into view by uid, or scroll the page in a direction by page, half, or end.',
      parameters: {
        type: 'object',
        properties: {
          uid: { type: 'string', minLength: 1 },
          direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
          amount: { type: 'string', enum: ['page', 'half', 'end'] },
          page_id: { type: 'string' },
          include_snapshot: { type: 'boolean' },
        },
        additionalProperties: false,
      },
      readOnly: false,
      destructive: false,
      gate: 'browser_act',
      describeCall: args => args?.uid ? `Scroll element ${args.uid} into view` : `Scroll page ${args?.direction || 'down'}`,
      async execute(args, ctx) {
        if (!args.uid && !args.direction) {
          throw new ToolError('invalid_arguments', 'Provide either uid or direction to browser_scroll.')
        }
        const page = await mgr.resolvePage(args.page_id, ctx)
        if (page.activeDialog) throw new DialogOpenError(page.activeDialog)

        if (args.uid) {
          const entry = mgr.resolveUid(page, args.uid)
          await mgr.send('DOM.scrollIntoViewIfNeeded', { backendNodeId: entry.backendNodeId }, page.sessionId, { signal: ctx.signal })
        } else {
          const direction = args.direction
          const amount = args.amount || 'page'
          await mgr.send('Runtime.evaluate', {
            expression: `((dir, amt) => {
              const h = window.innerHeight || 800;
              const w = window.innerWidth || 1280;
              const docH = document.documentElement?.scrollHeight || document.body?.scrollHeight || h;
              const docW = document.documentElement?.scrollWidth || document.body?.scrollWidth || w;
              if (amt === 'end') {
                if (dir === 'down') window.scrollTo(window.scrollX, docH);
                else if (dir === 'up') window.scrollTo(window.scrollX, 0);
                else if (dir === 'right') window.scrollTo(docW, window.scrollY);
                else if (dir === 'left') window.scrollTo(0, window.scrollY);
                return;
              }
              const factor = amt === 'half' ? 0.5 : 0.9;
              const dy = dir === 'down' ? Math.round(h * factor) : dir === 'up' ? -Math.round(h * factor) : 0;
              const dx = dir === 'right' ? Math.round(w * factor) : dir === 'left' ? -Math.round(w * factor) : 0;
              window.scrollBy(dx, dy);
            })(${JSON.stringify(direction)}, ${JSON.stringify(amount)})`,
            returnByValue: true,
          }, page.sessionId, { signal: ctx.signal })
        }

        mgr.invalidatePage(page)
        const meta = await mgr.getPageMetadata(page, ctx.signal)
        const payload = {
          ok: true,
          page_id: page.targetId,
          scrollX: meta.scrollX,
          scrollY: meta.scrollY,
        }
        if (args.include_snapshot) {
          payload.snapshot = await mgr.buildSnapshot(page, { signal: ctx.signal })
        }
        return okJson(payload)
      },
    }),

    defineTool({
      name: 'browser_wait_for',
      category: 'browser',
      description: 'Wait up to 12000ms for specified text to appear on the page.',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', minLength: 1 },
          timeout_ms: { type: 'integer', minimum: 50, maximum: 60000 },
          page_id: { type: 'string' },
        },
        required: ['text'],
        additionalProperties: false,
      },
      readOnly: true,
      destructive: false,
      gate: 'browser_read',
      describeCall: args => `Wait for text ${JSON.stringify(args?.text || '')}`,
      async execute(args, ctx) {
        const page = await mgr.resolvePage(args.page_id, ctx)
        const capMs = Math.min(args.timeout_ms ?? 5000, MAX_WAIT_MS)
        const started = Date.now()
        const deadline = started + capMs

        while (true) {
          if (page.activeDialog) throw new DialogOpenError(page.activeDialog)
          const res = await mgr.send('Runtime.evaluate', {
            expression: `((needle) => {
              const text = (document.body && document.body.innerText) || document.documentElement?.textContent || '';
              return text.includes(needle);
            })(${JSON.stringify(args.text)})`,
            returnByValue: true,
          }, page.sessionId, { timeoutMs: 3000, signal: ctx.signal })

          if (res?.result?.value === true) {
            return okJson({
              ok: true,
              page_id: page.targetId,
              text: args.text,
              found: true,
              elapsed_ms: Date.now() - started,
            })
          }

          if (Date.now() >= deadline) {
            throw new ToolError(
              'timeout',
              `Timed out after ${capMs}ms waiting for text ${JSON.stringify(args.text)}.`,
              'Inspect the current page with browser_snapshot or increase timeout_ms (up to 12000ms).'
            )
          }
          await sleep(100, ctx.signal)
        }
      },
    }),

    defineTool({
      name: 'browser_handle_dialog',
      category: 'browser',
      description: 'Accept or dismiss an open JavaScript alert, confirm, or prompt dialog.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['accept', 'dismiss'] },
          prompt_text: { type: 'string' },
          page_id: { type: 'string' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      readOnly: false,
      destructive: false,
      gate: 'browser_act',
      describeCall: args => `${args?.action === 'accept' ? 'Accept' : 'Dismiss'} browser dialog`,
      async execute(args, ctx) {
        const page = await mgr.resolvePage(args.page_id, ctx)
        const priorDialog = page.activeDialog
        const params = { accept: args.action === 'accept' }
        if (args.prompt_text !== undefined) params.promptText = args.prompt_text

        try {
          await mgr.send('Page.handleJavaScriptDialog', params, page.sessionId, { signal: ctx.signal })
        } catch (err) {
          if (!priorDialog) {
            throw new ToolError('no_dialog_open', 'No JavaScript dialog is currently open on this page.')
          }
          throw err
        }

        page.activeDialog = null
        mgr.invalidatePage(page)
        return okJson({
          ok: true,
          page_id: page.targetId,
          action: args.action,
          handled_dialog: priorDialog,
        })
      },
    }),

    defineTool({
      name: 'browser_screenshot',
      category: 'browser',
      description: 'Capture a PNG screenshot of the browser page and return it as an image block plus page metadata.',
      parameters: {
        type: 'object',
        properties: {
          full_page: { type: 'boolean' },
          save_path: { type: 'string' },
          page_id: { type: 'string' },
        },
        additionalProperties: false,
      },
      readOnly: true,
      destructive: false,
      gate: 'browser_read',
      describeCall: args => `Capture browser screenshot${args?.full_page ? ' (full page)' : ''}`,
      async execute(args, ctx) {
        let resolvedPath = null
        if (args.save_path) {
          resolvedPath = resolveSavePath(args.save_path, ctx)
          if (typeof ctx?.policy?.authorize === 'function') {
            await ctx.policy.authorize({
              tool: 'browser_screenshot',
              category: 'browser',
              gate: 'fs_write',
              readOnly: false,
              destructive: true,
              summary: `Save browser screenshot to ${args.save_path}`,
              details: { save_path: args.save_path },
            }, { signal: ctx?.signal })
          }
        }
        const page = await mgr.resolvePage(args.page_id, ctx)
        if (page.activeDialog) throw new DialogOpenError(page.activeDialog)

        const meta = await mgr.getPageMetadata(page, ctx.signal)
        const captureParams = { format: 'png', fromSurface: true }
        if (args.full_page) captureParams.captureBeyondViewport = true

        const { data } = await mgr.send('Page.captureScreenshot', captureParams, page.sessionId, { signal: ctx.signal })
        const buffer = Buffer.from(data, 'base64')

        if (resolvedPath) {
          await mkdir(dirname(resolvedPath), { recursive: true })
          await writeFile(resolvedPath, buffer)
        }

        return okJson(
          {
            ok: true,
            page_id: page.targetId,
            url: meta.url,
            title: meta.title,
            bytes: buffer.length,
            ...(resolvedPath ? { save_path: resolvedPath } : {}),
          },
          [
            {
              type: 'image',
              mimeType: 'image/png',
              data: buffer,
              ...(resolvedPath ? { path: resolvedPath } : {}),
              label: meta.title || meta.url || 'Browser screenshot',
            },
          ]
        )
      },
    }),

    defineTool({
      name: 'browser_evaluate_script',
      category: 'browser',
      description: 'Evaluate JavaScript in the active page context (disabled unless allowScript: true).',
      parameters: {
        type: 'object',
        properties: {
          expression: { type: 'string', minLength: 1 },
          await_promise: { type: 'boolean' },
          page_id: { type: 'string' },
        },
        required: ['expression'],
        additionalProperties: false,
      },
      readOnly: false,
      destructive: true,
      gate: 'browser_script',
      describeCall: () => 'Evaluate JavaScript in browser page',
      async execute(args, ctx) {
        if (!options.allowScript) {
          throw new ToolError(
            'script_disabled',
            'browser_evaluate_script is disabled by default for security.',
            'Enable allowScript: true in createBrowserTools() if arbitrary page JavaScript evaluation is required.'
          )
        }
        const page = await mgr.resolvePage(args.page_id, ctx)
        if (page.activeDialog) throw new DialogOpenError(page.activeDialog)

        const res = await mgr.send('Runtime.evaluate', {
          expression: args.expression,
          returnByValue: true,
          awaitPromise: Boolean(args.await_promise),
        }, page.sessionId, { signal: ctx.signal })

        if (res.exceptionDetails) {
          throw new ToolError(
            'script_exception',
            res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'JavaScript evaluation threw an exception.'
          )
        }
        return okJson({
          ok: true,
          page_id: page.targetId,
          value: res?.result?.value ?? null,
        })
      },
    }),
  ]

  function probe() {
    const binaryPath = options.executablePath || findChromeBinary()
    return {
      available: Boolean(options.cdpUrl || binaryPath),
      mode: options.cdpUrl ? 'cdp_attach' : 'managed_launch',
      binaryPath: binaryPath || null,
      cdpUrl: options.cdpUrl || null,
      headless: options.headless,
      allowScript: options.allowScript,
      allowLoopback: options.allowLoopback,
      running: mgr.connected,
      toolCount: tools.length,
    }
  }

  async function close() {
    await mgr.close()
  }

  return { tools, probe, close }
}
