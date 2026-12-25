import { spawnSync } from 'node:child_process'
import { accessSync, constants, existsSync, lstatSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path'

export const SANDBOX_MODES = ['off', 'auto', 'strict']
export const SANDBOX_NETWORK_MODES = ['allow', 'loopback', 'deny']

const SEATBELT_BIN = '/usr/bin/sandbox-exec'

function isExecutableFile(candidate) {
  try {
    if (!existsSync(candidate) || !statSync(candidate).isFile()) return false
    accessSync(candidate, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function findExecutableInPath(name, env = process.env, platform = process.platform) {
  const pathSep = platform === 'win32' ? ';' : delimiter
  const rawPath = env?.PATH ?? env?.Path ?? ''
  const exts = platform === 'win32'
    ? (env?.PATHEXT ?? '.EXE;.COM').split(';').filter(Boolean)
    : ['']
  for (const dir of rawPath.split(pathSep)) {
    if (!dir) continue
    for (const ext of exts) {
      const full = join(dir, ext && !name.toLowerCase().endsWith(ext.toLowerCase()) ? name + ext : name)
      if (isExecutableFile(full)) return full
    }
  }
  return null
}

function isInsideOrEqual(candidate, base) {
  const rel = relative(base, candidate)
  return rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel))
}

function escapeSbplString(value) {
  if (typeof value !== 'string' || /[\0\r\n]/.test(value)) {
    throw new Error(`Invalid path for Seatbelt sandbox profile: ${JSON.stringify(value)}`)
  }
  return '"' + value.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'
}

const bwrapUsabilityCache = new Map()

function canRunBubblewrap(bwrapPath) {
  if (bwrapUsabilityCache.has(bwrapPath)) return bwrapUsabilityCache.get(bwrapPath)
  if (process.platform !== 'linux') return true
  try {
    const probe = spawnSync(bwrapPath, ['--ro-bind', '/', '/', '/bin/true'], {
      stdio: 'ignore',
      timeout: 2000,
    })
    const usable = probe.status === 0
    bwrapUsabilityCache.set(bwrapPath, usable)
    return usable
  } catch {
    bwrapUsabilityCache.set(bwrapPath, false)
    return false
  }
}

export function probeSandboxCapabilities({
  platform = process.platform,
  env = process.env,
} = {}) {
  if (platform === 'darwin') {
    const ok = isExecutableFile(SEATBELT_BIN)
    return {
      available: ok,
      backend: ok ? 'seatbelt' : 'none',
      binaryPath: ok ? SEATBELT_BIN : null,
      networkIsolation: ok,
    }
  }
  if (platform === 'linux') {
    const bwrap = findExecutableInPath('bwrap', env, 'linux')
    const usable = Boolean(bwrap) && canRunBubblewrap(bwrap)
    return {
      available: usable,
      backend: usable ? 'bubblewrap' : 'none',
      binaryPath: usable ? bwrap : null,
      networkIsolation: usable,
      ...(bwrap && !usable ? { reason: 'user_namespaces_restricted' } : {}),
    }
  }
  return {
    available: false,
    backend: 'none',
    binaryPath: null,
    networkIsolation: false,
  }
}

function protectedHostSecretDirs(writableRoots, home = homedir()) {
  if (!home) return []
  const candidates = [
    join(home, '.gemini-web2api'),
    join(home, '.gemini-web-bridge'),
    join(home, '.ssh'),
    join(home, '.aws'),
    join(home, '.gnupg'),
  ]
  const out = []
  for (const dir of candidates) {
    try {
      const info = lstatSync(dir, { throwIfNoEntry: false })
      if (!info) continue
      const real = realpathSync(dir)
      // Do not deny reads if the user explicitly pointed a workspace root inside this path.
      if (writableRoots.some(root => isInsideOrEqual(root, real) || isInsideOrEqual(real, root))) continue
      if (!out.includes(real)) out.push(real)
    } catch {
      // Ignore unreadable paths.
    }
  }
  return out
}

export function buildSeatbeltProfile({
  writableRoots = [],
  readOnlyDenyDirs = [],
  networkMode = 'allow',
} = {}) {
  const canonicalWrites = [...new Set(writableRoots.filter(Boolean))]
  const writeRules = [
    '(literal "/dev/null")',
    '(literal "/dev/zero")',
    '(literal "/dev/tty")',
    '(literal "/dev/dtracehelper")',
    '(literal "/dev/urandom")',
    '(literal "/dev/random")',
    ...canonicalWrites.map(dir => `(subpath ${escapeSbplString(dir)})`),
  ]

  const lines = [
    '(version 1)',
    '(allow default)',
    '(deny file-write* (subpath "/"))',
    `(allow file-write* ${writeRules.join(' ')})`,
  ]

  const secretDirs = [...new Set(readOnlyDenyDirs.filter(Boolean))]
  if (secretDirs.length) {
    const readDenyRules = secretDirs.map(dir => `(subpath ${escapeSbplString(dir)})`).join(' ')
    lines.push(`(deny file-read* ${readDenyRules})`)
  }

  if (networkMode === 'deny') {
    lines.push('(deny network-outbound (remote ip "*:*"))')
  } else if (networkMode === 'loopback') {
    lines.push('(deny network-outbound (remote ip "*:*"))')
    lines.push('(allow network-outbound (remote ip "localhost:*"))')
  }

  return lines.join('\n')
}

export function buildBubblewrapArgs({
  command,
  args = [],
  writableRoots = [],
  scratchDir = null,
  readOnlyDenyDirs = [],
  networkMode = 'allow',
  cwd = null,
} = {}) {
  const bwrapArgs = [
    '--ro-bind', '/', '/',
    '--dev', '/dev',
    '--proc', '/proc',
    '--tmpfs', '/tmp',
    '--die-with-parent',
  ]
  if (networkMode === 'deny') {
    bwrapArgs.push('--unshare-net')
  }
  for (const secretDir of readOnlyDenyDirs) {
    bwrapArgs.push('--tmpfs', secretDir)
  }
  const bound = new Set()
  for (const dir of [...writableRoots, ...(scratchDir ? [scratchDir] : [])]) {
    if (!dir || bound.has(dir)) continue
    bound.add(dir)
    bwrapArgs.push('--bind', dir, dir)
  }
  if (cwd) {
    bwrapArgs.push('--chdir', cwd)
  }
  bwrapArgs.push('--', command, ...args)
  return bwrapArgs
}

export function createSandboxController({
  mode = 'off',
  networkMode = 'allow',
  roots = [],
  platform = process.platform,
  env = process.env,
  onUnavailableError = msg => new Error(msg),
} = {}) {
  if (!SANDBOX_MODES.includes(mode)) {
    throw new Error(`Invalid sandbox mode ${JSON.stringify(mode)}. Expected one of: ${SANDBOX_MODES.join(', ')}`)
  }
  if (!SANDBOX_NETWORK_MODES.includes(networkMode)) {
    throw new Error(`Invalid sandbox network mode ${JSON.stringify(networkMode)}. Expected one of: ${SANDBOX_NETWORK_MODES.join(', ')}`)
  }

  const caps = probeSandboxCapabilities({ platform, env })
  const canonicalRoots = [...new Set(roots.map(r => realpathSync(resolve(r))))]
  let scratchDir = null
  let exitHandler = null

  function ensureScratchDir() {
    if (scratchDir && existsSync(scratchDir)) return scratchDir
    const created = mkdtempSync(join(tmpdir(), 'gwb-sbx-'))
    scratchDir = realpathSync(created)
    if (!exitHandler) {
      exitHandler = () => {
        if (scratchDir) {
          try { rmSync(scratchDir, { recursive: true, force: true }) } catch {}
        }
      }
      process.once('exit', exitHandler)
    }
    return scratchDir
  }

  function close() {
    if (exitHandler) {
      process.off('exit', exitHandler)
      exitHandler = null
    }
    if (scratchDir) {
      const target = scratchDir
      scratchDir = null
      try { rmSync(target, { recursive: true, force: true }) } catch {}
    }
  }

  function normalizeShellInvocation(command, args = [], shell = false, childEnv = env) {
    if (!shell) return { command, args }
    const line = args.length ? [command, ...args].join(' ') : command
    if (platform === 'win32') {
      const comspec = childEnv?.COMSPEC || 'cmd.exe'
      return { command: comspec, args: ['/d', '/s', '/c', line] }
    }
    return { command: '/bin/sh', args: ['-c', line] }
  }

  function wrapCommand(command, args = [], {
    cwd = canonicalRoots[0] ?? process.cwd(),
    env: childEnv = {},
    shell = false,
    readOnly = false,
    networkMode: netOverride,
  } = {}) {
    if (mode === 'off') {
      return { command, args, env: childEnv, shell, sandboxed: false, backend: 'none' }
    }
    if (!caps.available) {
      if (mode === 'strict') {
        throw onUnavailableError(
          `OS-level sandbox is required by --sandbox strict, but no kernel sandbox backend was detected on ${platform}`,
        )
      }
      return { command, args, env: childEnv, shell, sandboxed: false, backend: 'none' }
    }

    const tmp = ensureScratchDir()
    const writableRoots = readOnly ? [tmp] : [...canonicalRoots, tmp]
    const secretDirs = protectedHostSecretDirs(canonicalRoots)
    const effectiveNet = netOverride ?? networkMode
    const normalized = normalizeShellInvocation(command, args, shell, childEnv)
    const nextEnv = {
      ...childEnv,
      TMPDIR: tmp,
      TMP: tmp,
      TEMP: tmp,
    }

    if (caps.backend === 'seatbelt') {
      const profile = buildSeatbeltProfile({
        writableRoots,
        readOnlyDenyDirs: secretDirs,
        networkMode: effectiveNet,
      })
      return {
        command: caps.binaryPath,
        args: ['-p', profile, normalized.command, ...normalized.args],
        env: nextEnv,
        shell: false,
        sandboxed: true,
        backend: 'seatbelt',
      }
    }

    if (caps.backend === 'bubblewrap') {
      const bwrapArgs = buildBubblewrapArgs({
        command: normalized.command,
        args: normalized.args,
        writableRoots: readOnly ? [] : canonicalRoots,
        scratchDir: tmp,
        readOnlyDenyDirs: secretDirs,
        networkMode: effectiveNet,
        cwd,
      })
      return {
        command: caps.binaryPath,
        args: bwrapArgs,
        env: nextEnv,
        shell: false,
        sandboxed: true,
        backend: 'bubblewrap',
      }
    }

    return { command, args, env: childEnv, shell, sandboxed: false, backend: 'none' }
  }

  return {
    mode,
    networkMode,
    capabilities: caps,
    get scratchDir() {
      return ensureScratchDir()
    },
    wrapCommand,
    close,
  }
}
