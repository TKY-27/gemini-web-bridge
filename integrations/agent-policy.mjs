import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { isAbsolute, normalize, relative, resolve, sep } from 'node:path'
import { createSandboxController, SANDBOX_MODES, SANDBOX_NETWORK_MODES } from './agent-sandbox.mjs'

export { SANDBOX_MODES, SANDBOX_NETWORK_MODES }
export const POLICY_MODES = ['read-only', 'interactive', 'workspace-write', 'full-auto']

const BLOCKED_ENV_PATTERNS = [
  /^DYLD_/i,
  /^LD_/i,
  /^GEMINI_WEB_/i,
  /^GWB_/i,
  /^NODE_OPTIONS$/i,
  /^NODE_REPL_EXTERNAL_MODULE$/i,
  /^PYTHONPATH$/i,
  /^PYTHONSTARTUP$/i,
  /^PYTHONHOME$/i,
  /^BASH_ENV$/i,
  /^ENV$/i,
  /^CDPATH$/i,
  /^IFS$/i,
  /^PERL5OPT$/i,
  /^PERL5LIB$/i,
  /^RUBYOPT$/i,
  /^JAVA_TOOL_OPTIONS$/i,
  /^OPENAI_API_KEY$/i,
  /^AIDER_OPENAI_API_KEY$/i,
]

const ALLOWED_ENV_EXACT = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'TERM', 'COLORTERM',
  'TMPDIR', 'TEMP', 'TMP',
  'SystemRoot', 'windir', 'COMSPEC', 'PATHEXT', 'OS', 'PROCESSOR_ARCHITECTURE',
  'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA',
  'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'CommonProgramFiles',
  'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'DBUS_SESSION_BUS_ADDRESS',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'BLENDER_PATH',
])

const METADATA_HOSTS = new Set([
  '169.254.169.254',
  '169.254.170.2',
  '100.100.100.200',
  'metadata.google.internal',
  'metadata.goog',
  '[fd00:ec2::254]',
])

const WORKSPACE_WRITE_AUTO_GATES = new Set([
  'fs_read',
  'fs_write',
  'blender_read',
  'blender_edit',
  'blender_render',
])

// Explicit opt-in gates remain gated even in full-auto unless included in allowedGates.
const HIGH_RISK_GATES = new Set([
  'browser_script',
  'computer_applescript',
])

export class PermissionDeniedError extends Error {
  constructor(message, code = 'PERMISSION_DENIED') {
    super(message)
    this.name = 'PermissionDeniedError'
    this.code = code
  }
}

export function isBlockedEnvKey(key) {
  return typeof key !== 'string' || !key || BLOCKED_ENV_PATTERNS.some(pattern => pattern.test(key))
}

export function sanitizeChildEnv(baseEnv = process.env, overrides = {}, workspaceRoot) {
  const clean = {}
  for (const [key, value] of Object.entries(baseEnv ?? {})) {
    if (typeof value !== 'string' || isBlockedEnvKey(key)) continue
    if (ALLOWED_ENV_EXACT.has(key) || key.startsWith('LC_') || key.startsWith('XDG_')) {
      clean[key] = value
    }
  }
  if (workspaceRoot) clean.GEMINI_WORKSPACE_DIR = workspaceRoot
  for (const [key, value] of Object.entries(overrides ?? {})) {
    if (value == null) continue
    if (isBlockedEnvKey(key)) {
      throw new PermissionDeniedError(`Blocked unsafe environment variable override: ${key}`, 'UNSAFE_ENV')
    }
    if (typeof value !== 'string' || value.includes('\0')) {
      throw new PermissionDeniedError(`Invalid environment variable value for: ${key}`, 'UNSAFE_ENV')
    }
    clean[key] = value
  }
  return clean
}

function isLoopbackHost(hostname) {
  const lower = hostname.toLowerCase()
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '[::1]' || lower === '::1' ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(lower)
}

function isInsideRoot(candidate, root) {
  const rel = relative(root, candidate)
  return rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel))
}

function resolveWithExistingAncestor(targetPath) {
  const normalized = normalize(targetPath)
  const trailing = []
  let cursor = normalized
  while (!existsSync(cursor)) {
    const parent = resolve(cursor, '..')
    if (parent === cursor) break
    const segment = relative(parent, cursor)
    if (!segment || segment === '..' || segment.includes(sep)) {
      throw new PermissionDeniedError('Invalid path traversal segment', 'PATH_OUTSIDE_WORKSPACE')
    }
    trailing.unshift(segment)
    cursor = parent
  }
  const realBase = realpathSync(cursor)
  return trailing.length ? resolve(realBase, ...trailing) : realBase
}

export function createPolicy({
  root = process.cwd(),
  extraRoots = [],
  mode = 'interactive',
  approve = null,
  allowedGates = [],
  blockedHosts = [],
  allowLoopback = true,
  sandbox = 'off',
  sandboxNetwork = 'allow',
  platform = process.platform,
  baseEnv = process.env,
  limits = {},
} = {}) {
  if (!POLICY_MODES.includes(mode)) {
    throw new Error(`Invalid policy mode ${JSON.stringify(mode)}. Expected one of: ${POLICY_MODES.join(', ')}`)
  }
  const primaryRoot = realpathSync(resolve(root))
  if (!lstatSync(primaryRoot).isDirectory()) {
    throw new Error('Policy root must be an existing directory: ' + primaryRoot)
  }
  const roots = [primaryRoot]
  for (const extra of extraRoots) {
    const resolved = realpathSync(resolve(extra))
    if (!lstatSync(resolved).isDirectory()) throw new Error('Extra root must be a directory: ' + resolved)
    if (!roots.includes(resolved)) roots.push(resolved)
  }

  const sandboxCtrl = createSandboxController({
    mode: sandbox,
    networkMode: sandboxNetwork,
    roots,
    platform,
    env: baseEnv,
    onUnavailableError: message => new PermissionDeniedError(message, 'SANDBOX_UNAVAILABLE'),
  })

  const gateAllowlist = new Set(allowedGates)
  const hostBlocklist = blockedHosts.map(h => String(h).trim().toLowerCase().replace(/^\.+/, '')).filter(Boolean)
  const sessionApproved = new Set()

  function expandVariables(raw) {
    return raw
      .replace(/^\$GEMINI_WORKSPACE_DIR(?=[/\\]|$)/, primaryRoot)
      .replace(/^\$\{GEMINI_WORKSPACE_DIR\}(?=[/\\]|$)/, primaryRoot)
  }

  function resolvePath(inputPath, { write = false, mustExist = false, requireRegularFile = false } = {}) {
    if (typeof inputPath !== 'string' || !inputPath.trim() || inputPath.includes('\0')) {
      throw new PermissionDeniedError('Expected a non-empty valid file path', 'INVALID_PATH')
    }
    if (write && mode === 'read-only') {
      throw new PermissionDeniedError('Write operations are forbidden in read-only policy mode', 'READ_ONLY_POLICY')
    }
    const expanded = expandVariables(inputPath.trim())
    const absolute = isAbsolute(expanded) ? resolve(expanded) : resolve(primaryRoot, expanded)
    const existed = existsSync(absolute)
    if (mustExist && !existed) {
      throw new PermissionDeniedError(`Path does not exist: ${inputPath}`, 'PATH_NOT_FOUND')
    }
    if (requireRegularFile) {
      const info = lstatSync(absolute, { throwIfNoEntry: false })
      if (!info || !info.isFile()) {
        throw new PermissionDeniedError(`Expected a regular file (symlinks and directories rejected): ${inputPath}`, 'NOT_REGULAR_FILE')
      }
    }
    const canonical = resolveWithExistingAncestor(absolute)
    if (!roots.some(allowed => isInsideRoot(canonical, allowed))) {
      throw new PermissionDeniedError(`Path escapes allowed workspace roots: ${inputPath}`, 'PATH_OUTSIDE_WORKSPACE')
    }
    return canonical
  }

  function checkUrl(rawUrl, { allowLoopback: loopOverride, requireHttps = false } = {}) {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
      throw new PermissionDeniedError('Expected a non-empty URL', 'INVALID_URL')
    }
    let parsed
    try {
      parsed = new URL(rawUrl)
    } catch {
      throw new PermissionDeniedError(`Malformed URL: ${rawUrl}`, 'INVALID_URL')
    }
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      throw new PermissionDeniedError(`Blocked URL scheme ${parsed.protocol} (only http: and https: are allowed)`, 'BLOCKED_URL_SCHEME')
    }
    if (parsed.username || parsed.password) {
      throw new PermissionDeniedError('URLs with embedded credentials are not allowed', 'BLOCKED_URL_CREDENTIALS')
    }
    const host = parsed.hostname.toLowerCase()
    if (METADATA_HOSTS.has(host) || host.startsWith('169.254.')) {
      throw new PermissionDeniedError(`Blocked cloud metadata or link-local endpoint: ${host}`, 'BLOCKED_HOST')
    }
    const loopback = isLoopbackHost(host)
    if (loopback && !(allowLoopback && (loopOverride ?? true))) {
      throw new PermissionDeniedError(`Loopback URL access is disabled by policy: ${host}`, 'BLOCKED_LOOPBACK')
    }
    if (requireHttps && !loopback && parsed.protocol !== 'https:') {
      throw new PermissionDeniedError(`Non-loopback endpoint requires HTTPS: ${parsed.origin}`, 'HTTPS_REQUIRED')
    }
    for (const blocked of hostBlocklist) {
      if (host === blocked || host.endsWith('.' + blocked)) {
        throw new PermissionDeniedError(`Host ${host} is blocked by policy`, 'BLOCKED_HOST')
      }
    }
    return parsed.href
  }

  function childEnv(overrides = {}) {
    return sanitizeChildEnv(baseEnv, overrides, primaryRoot)
  }

  async function authorize(action, { signal } = {}) {
    signal?.throwIfAborted()
    if (!action || typeof action !== 'object' || typeof action.tool !== 'string' || !action.tool) {
      throw new PermissionDeniedError('Invalid authorization request', 'INVALID_ACTION')
    }
    const normalized = {
      tool: action.tool,
      category: action.category ?? 'general',
      gate: action.gate ?? 'default',
      readOnly: action.readOnly === true,
      destructive: action.destructive === true,
      summary: typeof action.summary === 'string' ? action.summary : action.tool,
      details: action.details ?? null,
    }
    const sessionKey = `${normalized.tool}:${normalized.gate}`

    if (mode === 'read-only') {
      if (normalized.readOnly && !HIGH_RISK_GATES.has(normalized.gate)) return normalized
      throw new PermissionDeniedError(`Tool "${normalized.tool}" is blocked in read-only mode`, 'READ_ONLY_POLICY')
    }

    if (gateAllowlist.has(normalized.gate) || gateAllowlist.has(normalized.tool)) {
      return normalized
    }

    if (normalized.readOnly && !HIGH_RISK_GATES.has(normalized.gate)) {
      return normalized
    }

    if (mode === 'full-auto') {
      if (!HIGH_RISK_GATES.has(normalized.gate) || gateAllowlist.has('*')) {
        return normalized
      }
    }

    if (mode === 'workspace-write' && WORKSPACE_WRITE_AUTO_GATES.has(normalized.gate)) {
      return normalized
    }

    if (sessionApproved.has(sessionKey)) {
      return normalized
    }

    if (typeof approve !== 'function') {
      throw new PermissionDeniedError(
        `Approval required for "${normalized.tool}" (gate: ${normalized.gate}), but no interactive approval handler is available`,
        'APPROVAL_REQUIRED',
      )
    }

    let decision
    try {
      const approvalPromise = Promise.resolve(approve(normalized, { signal }))
      if (signal) {
        let onAbort
        const abortPromise = new Promise((_, reject) => {
          onAbort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
          signal.addEventListener('abort', onAbort, { once: true })
        })
        try {
          decision = await Promise.race([approvalPromise, abortPromise])
        } finally {
          signal.removeEventListener('abort', onAbort)
        }
      } else {
        decision = await approvalPromise
      }
    } catch (error) {
      if (signal?.aborted) throw error
      throw new PermissionDeniedError(`Approval check failed for "${normalized.tool}": ${error.message}`, 'APPROVAL_FAILED')
    }

    signal?.throwIfAborted()
    if (decision === 'always' || decision?.approved === true && decision?.remember === true) {
      sessionApproved.add(sessionKey)
      return normalized
    }
    if (decision === true || decision === 'once' || decision === 'y' || decision?.approved === true) {
      return normalized
    }
    throw new PermissionDeniedError(`User denied execution of "${normalized.tool}"`, 'USER_DENIED')
  }

  return {
    mode,
    sandbox: sandboxCtrl.mode,
    sandboxNetwork: sandboxCtrl.networkMode,
    sandboxCapabilities: sandboxCtrl.capabilities,
    get scratchDir() {
      return sandboxCtrl.scratchDir
    },
    root: primaryRoot,
    roots: [...roots],
    limits: {
      maxTextBytes: 256 * 1024,
      maxImageBytes: 4 * 1024 * 1024,
      maxFileBytes: 8 * 1024 * 1024,
      ...limits,
    },
    resolvePath,
    checkUrl,
    childEnv,
    wrapCommand: sandboxCtrl.wrapCommand,
    authorize,
    close: sandboxCtrl.close,
  }
}
