// Cross-platform Desktop GUI & Accessibility Computer Use tool suite.
// Uses only Node.js built-ins and ./schema.mjs, with clean OS driver dependency injection.

import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { validateToolArguments } from './schema.mjs'

const MAX_WAIT_SECONDS = 30
const MACOS_DOWNSCALE_MAX_DIM = 1568

// --- Shared Result & Error Helpers ---

function okJson(value, extraContent = []) {
  return {
    isError: false,
    content: [{ type: 'json', value }, ...extraContent],
  }
}

function errResult(error_code, error, hint, extra = {}) {
  return {
    isError: true,
    content: [
      {
        type: 'json',
        value: {
          ok: false,
          error_code,
          error: String(error),
          ...(hint ? { hint } : {}),
          ...extra,
        },
      },
    ],
  }
}

class ComputerError extends Error {
  constructor(code, message, hint = '', extra = {}) {
    super(message)
    this.code = code
    this.hint = hint
    this.extra = extra
  }
}

// --- Policy & Execution Helpers ---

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

function resolveSavePath(savePath, ctx) {
  if (typeof savePath !== 'string' || !savePath.trim() || savePath.includes('\0')) {
    throw new ComputerError('invalid_path', 'Invalid save_path value.', 'Provide a valid file path without null bytes.')
  }
  if (typeof ctx?.policy?.resolvePath === 'function') {
    try {
      const resolved = ctx.policy.resolvePath(savePath, { write: true })
      if (typeof resolved === 'string') return resolved
      if (resolved && typeof resolved.path === 'string') return resolved.path
      throw new Error('Policy rejected save_path')
    } catch (err) {
      throw new ComputerError('path_blocked', err.message || 'save_path blocked by policy.')
    }
  }
  return resolve(savePath)
}

function execBinary(command, args, { env, input, timeoutMs = 15_000, signal, encoding = 'utf8' } = {}) {
  return new Promise((resolveExec, rejectExec) => {
    const child = execFile(
      command,
      args,
      {
        env,
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        signal,
        encoding,
      },
      (err, stdout, stderr) => {
        if (err) {
          const detail = (stderr || err.message || '').toString().trim()
          rejectExec(new ComputerError('command_failed', `${command} failed: ${detail}`, '', { exitCode: err.code }))
          return
        }
        resolveExec({ stdout, stderr })
      }
    )
    if (input !== undefined && child.stdin) {
      child.stdin.end(input)
    }
  })
}

function sleep(ms, signal) {
  return new Promise((resolveWait, rejectWait) => {
    if (signal?.aborted) {
      rejectWait(new ComputerError('aborted', 'Wait aborted.'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolveWait()
    }, ms)
    function onAbort() {
      clearTimeout(timer)
      rejectWait(new ComputerError('aborted', 'Wait aborted.'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function whichBinary(name, env = process.env, platform = process.platform) {
  const isFile = p => {
    try {
      return existsSync(p) && statSync(p).isFile()
    } catch {
      return false
    }
  }
  if (name.includes('/') || name.includes('\\')) {
    return isFile(name) ? name : null
  }
  const sep = platform === 'win32' ? ';' : ':'
  const pathVal = env?.PATH || env?.Path || ''
  const dirs = pathVal.split(sep).filter(Boolean)
  const exts = platform === 'win32'
    ? (env?.PATHEXT || '.EXE;.CMD;.BAT').split(';').filter(Boolean)
    : ['']
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, ext && !name.toLowerCase().endsWith(ext.toLowerCase()) ? name + ext : name)
      if (isFile(candidate)) return candidate
    }
  }
  return null
}

// --- Exported Pure Helpers ---

/**
 * Map normalized 0..999 coordinates to logical display bounds { x, y, width, height }.
 * Supports Retina logical coordinates and negative multi-monitor origin offsets.
 */
export function mapNormalizedPoint(x, y, bounds) {
  if (typeof x !== 'number' || !Number.isFinite(x) || typeof y !== 'number' || !Number.isFinite(y)) {
    throw new RangeError('Normalized coordinates x and y must be finite numbers in 0..999')
  }
  if (x < 0 || x > 999 || y < 0 || y > 999) {
    throw new RangeError(`Normalized coordinates (${x}, ${y}) are out of range 0..999`)
  }
  if (!bounds || typeof bounds !== 'object') {
    throw new RangeError('Display bounds must be an object with width and height')
  }
  const originX = bounds.x === undefined ? 0 : bounds.x
  const originY = bounds.y === undefined ? 0 : bounds.y
  const width = bounds.width
  const height = bounds.height

  if (
    typeof originX !== 'number' || !Number.isFinite(originX) ||
    typeof originY !== 'number' || !Number.isFinite(originY) ||
    typeof width !== 'number' || !Number.isFinite(width) || width <= 0 ||
    typeof height !== 'number' || !Number.isFinite(height) || height <= 0
  ) {
    throw new RangeError('Display bounds must contain finite origin (x, y) and positive width, height')
  }

  const px = originX + Math.round((x / 999) * (width - 1))
  const py = originY + Math.round((y / 999) * (height - 1))
  return {
    x: Math.min(originX + width - 1, Math.max(originX, px)),
    y: Math.min(originY + height - 1, Math.max(originY, py)),
  }
}

// KeySym Lookup Tables
const SPECIAL_KEYS = {
  return: { canonical: 'Return', darwin: { keyCode: 36 }, win32: { vk: 0x0d }, linux: { keysym: 'Return', linuxKeyCode: 28 } },
  enter: { alias: 'return' },
  kp_enter: { alias: 'return' },
  backspace: { canonical: 'BackSpace', darwin: { keyCode: 51 }, win32: { vk: 0x08 }, linux: { keysym: 'BackSpace', linuxKeyCode: 14 } },
  delete: { canonical: 'Delete', darwin: { keyCode: 117 }, win32: { vk: 0x2e }, linux: { keysym: 'Delete', linuxKeyCode: 111 } },
  del: { alias: 'delete' },
  escape: { canonical: 'Escape', darwin: { keyCode: 53 }, win32: { vk: 0x1b }, linux: { keysym: 'Escape', linuxKeyCode: 1 } },
  esc: { alias: 'escape' },
  tab: { canonical: 'Tab', darwin: { keyCode: 48 }, win32: { vk: 0x09 }, linux: { keysym: 'Tab', linuxKeyCode: 15 } },
  space: { canonical: 'space', darwin: { keyCode: 49, char: ' ' }, win32: { vk: 0x20, char: ' ' }, linux: { keysym: 'space', linuxKeyCode: 57 } },

  // Modifiers
  control_l: { canonical: 'Control_L', isModifier: true, darwin: { keyCode: 59, modifierFlag: 'control' }, win32: { vk: 0xa2 }, linux: { keysym: 'Control_L', linuxKeyCode: 29 } },
  control_r: { canonical: 'Control_R', isModifier: true, darwin: { keyCode: 62, modifierFlag: 'control' }, win32: { vk: 0xa3 }, linux: { keysym: 'Control_R', linuxKeyCode: 97 } },
  ctrl: { alias: 'control_l' },
  control: { alias: 'control_l' },

  alt_l: { canonical: 'Alt_L', isModifier: true, darwin: { keyCode: 58, modifierFlag: 'alternate' }, win32: { vk: 0xa4 }, linux: { keysym: 'Alt_L', linuxKeyCode: 56 } },
  alt_r: { canonical: 'Alt_R', isModifier: true, darwin: { keyCode: 61, modifierFlag: 'alternate' }, win32: { vk: 0xa5 }, linux: { keysym: 'Alt_R', linuxKeyCode: 100 } },
  alt: { alias: 'alt_l' },
  option: { alias: 'alt_l' },

  shift_l: { canonical: 'Shift_L', isModifier: true, darwin: { keyCode: 56, modifierFlag: 'shift' }, win32: { vk: 0xa0 }, linux: { keysym: 'Shift_L', linuxKeyCode: 42 } },
  shift_r: { canonical: 'Shift_R', isModifier: true, darwin: { keyCode: 60, modifierFlag: 'shift' }, win32: { vk: 0xa1 }, linux: { keysym: 'Shift_R', linuxKeyCode: 54 } },
  shift: { alias: 'shift_l' },

  super_l: { canonical: 'Super_L', isModifier: true, darwin: { keyCode: 55, modifierFlag: 'command' }, win32: { vk: 0x5b }, linux: { keysym: 'Super_L', linuxKeyCode: 125 } },
  super_r: { canonical: 'Super_R', isModifier: true, darwin: { keyCode: 54, modifierFlag: 'command' }, win32: { vk: 0x5c }, linux: { keysym: 'Super_R', linuxKeyCode: 126 } },
  super: { alias: 'super_l' },
  command: { alias: 'super_l' },
  cmd: { alias: 'super_l' },
  meta: { alias: 'super_l' },
  meta_l: { alias: 'super_l' },
  meta_r: { alias: 'super_r' },
  win: { alias: 'super_l' },

  // Navigation
  left: { canonical: 'Left', darwin: { keyCode: 123 }, win32: { vk: 0x25 }, linux: { keysym: 'Left', linuxKeyCode: 105 } },
  arrowleft: { alias: 'left' },
  right: { canonical: 'Right', darwin: { keyCode: 124 }, win32: { vk: 0x27 }, linux: { keysym: 'Right', linuxKeyCode: 106 } },
  arrowright: { alias: 'right' },
  down: { canonical: 'Down', darwin: { keyCode: 125 }, win32: { vk: 0x28 }, linux: { keysym: 'Down', linuxKeyCode: 108 } },
  arrowdown: { alias: 'down' },
  up: { canonical: 'Up', darwin: { keyCode: 126 }, win32: { vk: 0x26 }, linux: { keysym: 'Up', linuxKeyCode: 103 } },
  arrowup: { alias: 'up' },
  home: { canonical: 'Home', darwin: { keyCode: 115 }, win32: { vk: 0x24 }, linux: { keysym: 'Home', linuxKeyCode: 102 } },
  end: { canonical: 'End', darwin: { keyCode: 119 }, win32: { vk: 0x23 }, linux: { keysym: 'End', linuxKeyCode: 107 } },
  page_up: { canonical: 'Page_Up', darwin: { keyCode: 116 }, win32: { vk: 0x21 }, linux: { keysym: 'Page_Up', linuxKeyCode: 104 } },
  pageup: { alias: 'page_up' },
  page_down: { canonical: 'Page_Down', darwin: { keyCode: 121 }, win32: { vk: 0x22 }, linux: { keysym: 'Page_Down', linuxKeyCode: 109 } },
  pagedown: { alias: 'page_down' },
  insert: { canonical: 'Insert', darwin: { keyCode: 114 }, win32: { vk: 0x2d }, linux: { keysym: 'Insert', linuxKeyCode: 110 } },

  // Function keys F1-F12
  f1: { canonical: 'F1', darwin: { keyCode: 122 }, win32: { vk: 0x70 }, linux: { keysym: 'F1', linuxKeyCode: 59 } },
  f2: { canonical: 'F2', darwin: { keyCode: 120 }, win32: { vk: 0x71 }, linux: { keysym: 'F2', linuxKeyCode: 60 } },
  f3: { canonical: 'F3', darwin: { keyCode: 99 }, win32: { vk: 0x72 }, linux: { keysym: 'F3', linuxKeyCode: 61 } },
  f4: { canonical: 'F4', darwin: { keyCode: 118 }, win32: { vk: 0x73 }, linux: { keysym: 'F4', linuxKeyCode: 62 } },
  f5: { canonical: 'F5', darwin: { keyCode: 96 }, win32: { vk: 0x74 }, linux: { keysym: 'F5', linuxKeyCode: 63 } },
  f6: { canonical: 'F6', darwin: { keyCode: 97 }, win32: { vk: 0x75 }, linux: { keysym: 'F6', linuxKeyCode: 64 } },
  f7: { canonical: 'F7', darwin: { keyCode: 98 }, win32: { vk: 0x76 }, linux: { keysym: 'F7', linuxKeyCode: 65 } },
  f8: { canonical: 'F8', darwin: { keyCode: 100 }, win32: { vk: 0x77 }, linux: { keysym: 'F8', linuxKeyCode: 66 } },
  f9: { canonical: 'F9', darwin: { keyCode: 101 }, win32: { vk: 0x78 }, linux: { keysym: 'F9', linuxKeyCode: 67 } },
  f10: { canonical: 'F10', darwin: { keyCode: 109 }, win32: { vk: 0x79 }, linux: { keysym: 'F10', linuxKeyCode: 68 } },
  f11: { canonical: 'F11', darwin: { keyCode: 103 }, win32: { vk: 0x7a }, linux: { keysym: 'F11', linuxKeyCode: 87 } },
  f12: { canonical: 'F12', darwin: { keyCode: 111 }, win32: { vk: 0x7b }, linux: { keysym: 'F12', linuxKeyCode: 88 } },
}

// macOS US ANSI keycodes for single ASCII characters
const DARWIN_CHAR_KEYCODES = {
  ' ': 49, a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9, b: 11, q: 12, w: 13,
  e: 14, r: 15, y: 16, t: 17, 1: 18, 2: 19, 3: 20, 4: 21, 6: 22, 5: 23, '=': 24,
  9: 25, 7: 26, '-': 27, 8: 28, 0: 29, ']': 30, o: 31, u: 32, '[': 33, i: 34,
  p: 35, l: 37, j: 38, "'": 39, k: 40, ';': 41, '\\': 42, ',': 43, '/': 44, n: 45,
  m: 46, '.': 47, '`': 50,
}

const DARWIN_SHIFTED_SYMBOLS = {
  '~': 50, '!': 18, '@': 19, '#': 20, '$': 21, '%': 23, '^': 22, '&': 26, '*': 28,
  '(': 25, ')': 29, '_': 27, '+': 24, '{': 33, '}': 30, '|': 42, ':': 41, '"': 39,
  '<': 43, '>': 47, '?': 44,
}

const WIN32_SYMBOL_VKS = {
  ';': 0xba, '=': 0xbb, ',': 0xbc, '-': 0xbd, '.': 0xbe, '/': 0xbf, '`': 0xc0,
  '[': 0xdb, '\\': 0xdc, ']': 0xdd, "'": 0xde,
}

const LINUX_CHAR_KEYCODES = {
  1: 2, 2: 3, 3: 4, 4: 5, 5: 6, 6: 7, 7: 8, 8: 9, 9: 10, 0: 11, '-': 12, '=': 13,
  q: 16, w: 17, e: 18, r: 19, t: 20, y: 21, u: 22, i: 23, o: 24, p: 25, '[': 26, ']': 27,
  a: 30, s: 31, d: 32, f: 33, g: 34, h: 35, j: 36, k: 37, l: 38, ';': 39, "'": 40, '`': 41,
  '\\': 43, z: 44, x: 45, c: 46, v: 47, b: 48, n: 49, m: 50, ',': 51, '.': 52, '/': 53,
}

const LINUX_SYMBOL_KEYSYMS = {
  '-': 'minus', '=': 'equal', '[': 'bracketleft', ']': 'bracketright', '\\': 'backslash',
  ';': 'semicolon', "'": 'apostrophe', ',': 'comma', '.': 'period', '/': 'slash', '`': 'grave',
}

/**
 * Resolve a case-insensitive X KeySym or single ASCII character into an OS-specific key descriptor.
 */
export function resolveKeySym(key, platform = process.platform) {
  if (typeof key !== 'string' || !key.trim()) {
    throw new Error('Key must be a non-empty string')
  }
  const normalizedPlatform = platform === 'darwin' || platform === 'win32' ? platform : 'linux'
  const raw = key.trim()
  const lowered = raw.toLowerCase()

  let entry = SPECIAL_KEYS[lowered]
  if (entry?.alias) entry = SPECIAL_KEYS[entry.alias]
  if (entry) {
    return {
      canonical: entry.canonical,
      isModifier: Boolean(entry.isModifier),
      platform: normalizedPlatform,
      ...entry[normalizedPlatform],
    }
  }

  // Single printable ASCII character
  if (raw.length === 1) {
    const ch = raw
    const lowerCh = ch.toLowerCase()
    const isUpper = ch >= 'A' && ch <= 'Z'
    if (Object.hasOwn(DARWIN_CHAR_KEYCODES, lowerCh)) {
      if (normalizedPlatform === 'darwin') {
        return {
          canonical: ch,
          isModifier: false,
          platform: 'darwin',
          keyCode: DARWIN_CHAR_KEYCODES[lowerCh],
          char: ch,
          ...(isUpper ? { shift: true } : {}),
        }
      }
      if (normalizedPlatform === 'win32') {
        let vk
        if (lowerCh >= 'a' && lowerCh <= 'z') vk = lowerCh.toUpperCase().charCodeAt(0)
        else if (lowerCh >= '0' && lowerCh <= '9') vk = lowerCh.charCodeAt(0)
        else vk = WIN32_SYMBOL_VKS[lowerCh]
        return {
          canonical: ch,
          isModifier: false,
          platform: 'win32',
          vk,
          char: ch,
          ...(isUpper ? { shift: true } : {}),
        }
      }
      return {
        canonical: ch,
        isModifier: false,
        platform: 'linux',
        keysym: LINUX_SYMBOL_KEYSYMS[lowerCh] || ch,
        linuxKeyCode: LINUX_CHAR_KEYCODES[lowerCh],
        char: ch,
        ...(isUpper ? { shift: true } : {}),
      }
    }
  }

  throw new Error(`Unsupported or unknown key name: "${key}"`)
}

/**
 * Non-destructive capability probe across macOS, Windows, and Linux.
 * Never triggers macOS TCC permission popups (uses CGPreflightScreenCaptureAccess & AXIsProcessTrusted).
 */
export async function probeComputerCapabilities({
  platform = process.platform,
  env = process.env,
  runProbe = null,
  fast = false,
} = {}) {
  if (platform === 'darwin') {
    const tools = {
      screencapture: existsSync('/usr/sbin/screencapture'),
      osascript: existsSync('/usr/bin/osascript'),
      sips: existsSync('/usr/bin/sips'),
      pbcopy: existsSync('/usr/bin/pbcopy'),
      pbpaste: existsSync('/usr/bin/pbpaste'),
      open: existsSync('/usr/bin/open'),
    }

    if (fast) {
      return {
        platform: 'darwin',
        fast: true,
        available: tools.screencapture && tools.osascript,
        tools,
        permissions: null,
        missingPermissions: [],
      }
    }

    let permissions = { screenRecording: false, accessibility: false }
    let probeError = null
    const jxaPreflight = [
      'ObjC.import("CoreGraphics");',
      'ObjC.import("ApplicationServices");',
      'JSON.stringify({',
      '  screenRecording: Boolean($.CGPreflightScreenCaptureAccess()),',
      '  accessibility: Boolean($.AXIsProcessTrusted())',
      '});',
    ].join('\n')

    try {
      let rawOut
      if (typeof runProbe === 'function') {
        rawOut = await runProbe('/usr/bin/osascript', ['-l', 'JavaScript', '-e', jxaPreflight])
      } else {
        const res = await execBinary('/usr/bin/osascript', ['-l', 'JavaScript', '-e', jxaPreflight], {
          env: sanitizeChildEnv({}, env),
          timeoutMs: 5000,
        })
        rawOut = res.stdout
      }
      const parsed = typeof rawOut === 'string' ? JSON.parse(rawOut.trim()) : rawOut
      permissions = {
        screenRecording: Boolean(parsed?.screenRecording),
        accessibility: Boolean(parsed?.accessibility),
      }
    } catch (err) {
      probeError = err.message || String(err)
    }

    const missingPermissions = []
    if (!permissions.screenRecording) missingPermissions.push('screen_recording')
    if (!permissions.accessibility) missingPermissions.push('accessibility')

    return {
      platform: 'darwin',
      fast: false,
      available: tools.screencapture && tools.osascript && missingPermissions.length === 0,
      tools,
      permissions,
      missingPermissions,
      ...(probeError ? { probeError } : {}),
    }
  }

  if (platform === 'win32') {
    const powershell = whichBinary('powershell.exe', env, 'win32') || whichBinary('pwsh.exe', env, 'win32')
    return {
      platform: 'win32',
      fast: Boolean(fast),
      available: Boolean(powershell),
      tools: { powershell: Boolean(powershell), powershellPath: powershell },
    }
  }

  // Linux (Wayland vs X11 auto-detection)
  const isWayland = Boolean(env?.WAYLAND_DISPLAY || env?.XDG_SESSION_TYPE === 'wayland')
  const isX11 = !isWayland && Boolean(env?.DISPLAY)
  const sessionType = isWayland ? 'wayland' : isX11 ? 'x11' : 'headless'

  const tools = {
    grim: Boolean(whichBinary('grim', env, 'linux')),
    ydotool: Boolean(whichBinary('ydotool', env, 'linux')),
    wtype: Boolean(whichBinary('wtype', env, 'linux')),
    wlCopy: Boolean(whichBinary('wl-copy', env, 'linux')),
    wlPaste: Boolean(whichBinary('wl-paste', env, 'linux')),
    scrot: Boolean(whichBinary('scrot', env, 'linux')),
    gnomeScreenshot: Boolean(whichBinary('gnome-screenshot', env, 'linux')),
    import: Boolean(whichBinary('import', env, 'linux')),
    xdotool: Boolean(whichBinary('xdotool', env, 'linux')),
    xclip: Boolean(whichBinary('xclip', env, 'linux')),
    xsel: Boolean(whichBinary('xsel', env, 'linux')),
    xrandr: Boolean(whichBinary('xrandr', env, 'linux')),
    xdpyinfo: Boolean(whichBinary('xdpyinfo', env, 'linux')),
    gtkLaunch: Boolean(whichBinary('gtk-launch', env, 'linux')),
    xdgOpen: Boolean(whichBinary('xdg-open', env, 'linux')),
  }

  const canScreenshot = isWayland ? tools.grim : (tools.scrot || tools.gnomeScreenshot || tools.import)
  const canInput = isWayland ? (tools.ydotool || tools.wtype) : tools.xdotool

  return {
    platform: 'linux',
    sessionType,
    fast: Boolean(fast),
    available: sessionType !== 'headless' && (canScreenshot || canInput),
    tools,
  }
}

// --- OS Drivers ---

function createMacOSDriver() {
  async function runJxa(script, payload, ctx, timeoutMs = 15_000) {
    const args = ['-l', 'JavaScript', '-e', script, JSON.stringify(payload ?? {})]
    const { stdout } = await execBinary('/usr/bin/osascript', args, {
      env: getChildEnv(ctx),
      timeoutMs,
      signal: ctx?.signal,
    })
    return stdout.trim()
  }

  async function requireScreenRecording(ctx) {
    const out = await runJxa(
      'function run() { ObjC.import("CoreGraphics"); return JSON.stringify({ ok: Boolean($.CGPreflightScreenCaptureAccess()) }); }',
      {},
      ctx,
      5000
    )
    const parsed = JSON.parse(out || '{}')
    if (!parsed.ok) {
      throw new ComputerError(
        'tcc_screen_recording_denied',
        'macOS Screen Recording permission is not granted for this process.',
        'Grant Screen Recording permission in System Settings > Privacy & Security > Screen Recording and restart the host app.'
      )
    }
  }

  async function requireAccessibility(ctx) {
    const out = await runJxa(
      'function run() { ObjC.import("ApplicationServices"); return JSON.stringify({ ok: Boolean($.AXIsProcessTrusted()) }); }',
      {},
      ctx,
      5000
    )
    const parsed = JSON.parse(out || '{}')
    if (!parsed.ok) {
      throw new ComputerError(
        'tcc_accessibility_denied',
        'macOS Accessibility permission is not granted for this process.',
        'Grant Accessibility permission in System Settings > Privacy & Security > Accessibility and restart the host app.'
      )
    }
  }

  async function getScreenBounds(ctx) {
    const out = await runJxa(
      `function run() {
        ObjC.import("CoreGraphics");
        const b = $.CGDisplayBounds($.CGMainDisplayID());
        return JSON.stringify({ x: b.origin.x, y: b.origin.y, width: b.size.width, height: b.size.height });
      }`,
      {},
      ctx,
      5000
    )
    return JSON.parse(out)
  }

  async function clipboardGet(ctx) {
    const { stdout } = await execBinary('/usr/bin/pbpaste', [], {
      env: getChildEnv(ctx),
      signal: ctx?.signal,
      timeoutMs: 5000,
    })
    return stdout
  }

  async function clipboardSet(text, ctx) {
    await execBinary('/usr/bin/pbcopy', [], {
      env: getChildEnv(ctx),
      input: String(text),
      signal: ctx?.signal,
      timeoutMs: 5000,
    })
  }

  async function postKeyCombo(keyDescs, ctx) {
    await requireAccessibility(ctx)
    const script = `function run(argv) {
      ObjC.import("CoreGraphics");
      const args = JSON.parse(argv[0]);
      const flagMap = {
        command: $.kCGEventFlagMaskCommand,
        control: $.kCGEventFlagMaskControl,
        alternate: $.kCGEventFlagMaskAlternate,
        shift: $.kCGEventFlagMaskShift,
      };
      let flags = 0;
      const nonMods = [];
      const mods = [];
      for (const k of args.keys) {
        if (k.modifierFlag && flagMap[k.modifierFlag]) {
          flags |= flagMap[k.modifierFlag];
          mods.push(k);
        } else {
          if (k.shift) flags |= $.kCGEventFlagMaskShift;
          nonMods.push(k);
        }
      }
      const targets = nonMods.length > 0 ? nonMods : mods;
      for (const k of targets) {
        const down = $.CGEventCreateKeyboardEvent(null, k.keyCode, true);
        if (flags) $.CGEventSetFlags(down, flags);
        $.CGEventPost($.kCGHIDEventTap, down);
        delay(0.015);
        const up = $.CGEventCreateKeyboardEvent(null, k.keyCode, false);
        if (flags) $.CGEventSetFlags(up, flags);
        $.CGEventPost($.kCGHIDEventTap, up);
      }
      return "ok";
    }`
    await runJxa(script, { keys: keyDescs }, ctx)
  }

  return {
    platform: 'darwin',
    getScreenBounds,

    async takeScreenshot(ctx) {
      await requireScreenRecording(ctx)
      const bounds = await getScreenBounds(ctx)
      const tempDir = mkdtempSync(join(tmpdir(), 'gwb-cap-'))
      const filePath = join(tempDir, 'screen.png')
      try {
        await execBinary('/usr/sbin/screencapture', ['-x', '-m', '-t', 'png', filePath], {
          env: getChildEnv(ctx),
          signal: ctx?.signal,
          timeoutMs: 10_000,
        })
        // Best-effort downscale for token-efficient multimodal transport without altering logical bounds
        if (existsSync('/usr/bin/sips')) {
          await execBinary('/usr/bin/sips', ['-Z', String(MACOS_DOWNSCALE_MAX_DIM), filePath], {
            env: getChildEnv(ctx),
            signal: ctx?.signal,
            timeoutMs: 10_000,
          }).catch(() => {})
        }
        const data = await readFile(filePath)
        return { data, mimeType: 'image/png', bounds }
      } finally {
        try { rmSync(tempDir, { recursive: true, force: true }) } catch {}
      }
    },

    async readScreen({ appName = null, maxElements = 150 } = {}, ctx) {
      await requireAccessibility(ctx)
      const script = `function run(argv) {
        const args = JSON.parse(argv[0]);
        const se = Application("System Events");
        let proc = null;
        if (args.appName) {
          const matches = se.applicationProcesses.whose({ name: args.appName })();
          proc = matches.length > 0 ? matches[0] : null;
        } else {
          const front = se.applicationProcesses.whose({ frontmost: true })();
          proc = front.length > 0 ? front[0] : null;
        }
        if (!proc) return JSON.stringify({ appName: args.appName || "", windowTitle: "", elements: [], text: "" });
        const appTitle = proc.name();
        const wins = proc.windows();
        const winTitle = wins.length > 0 ? (wins[0].title() || wins[0].name() || "") : "";
        const elements = [];
        const lines = [];
        const limit = args.maxElements || 150;

        function walk(el, depth) {
          if (elements.length >= limit || depth > 5) return;
          let role = "", name = "", desc = "", val = "";
          try { role = String(el.role() || ""); } catch {}
          try { name = String(el.name() || el.title() || ""); } catch {}
          try { desc = String(el.description() || ""); } catch {}
          try {
            const rawVal = el.value();
            if (rawVal !== null && rawVal !== undefined && typeof rawVal !== "object") val = String(rawVal);
          } catch {}
          if (role || name || val) {
            elements.push({ depth, role, name, description: desc, value: val });
            const indent = "  ".repeat(depth);
            const parts = [role || "AXElement"];
            if (name) parts.push(JSON.stringify(name));
            if (val && val !== name) parts.push("value=" + JSON.stringify(val.slice(0, 120)));
            lines.push(indent + parts.join(" "));
          }
          let children = [];
          try { children = el.uiElements(); } catch {}
          for (let i = 0; i < children.length && elements.length < limit; i++) {
            walk(children[i], depth + 1);
          }
        }
        if (wins.length > 0) walk(wins[0], 0);
        return JSON.stringify({ appName: appTitle, windowTitle: winTitle, elements, text: lines.join("\\n") });
      }`
      const out = await runJxa(script, { appName, maxElements }, ctx, 15_000)
      return JSON.parse(out || '{}')
    },

    async openApp(appName, ctx) {
      if (typeof appName !== 'string' || !appName.trim() || appName.trim().startsWith('-')) {
        throw new ComputerError('invalid_arguments', 'Invalid app_name.', 'Provide an application name or bundle identifier.')
      }
      const trimmed = appName.trim()
      const isBundleId = /^[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+){2,}$/.test(trimmed)
      await execBinary('/usr/bin/open', [isBundleId ? '-b' : '-a', trimmed], {
        env: getChildEnv(ctx),
        signal: ctx?.signal,
        timeoutMs: 10_000,
      })
      return { opened: trimmed, by: isBundleId ? 'bundle_id' : 'app_name' }
    },

    async click(point, { button = 'left', clicks = 1 } = {}, ctx) {
      await requireAccessibility(ctx)
      const script = `function run(argv) {
        ObjC.import("CoreGraphics");
        const args = JSON.parse(argv[0]);
        const pt = $.CGPointMake(args.x, args.y);
        const downType = args.button === "right" ? $.kCGEventRightMouseDown : args.button === "middle" ? $.kCGEventOtherMouseDown : $.kCGEventLeftMouseDown;
        const upType = args.button === "right" ? $.kCGEventRightMouseUp : args.button === "middle" ? $.kCGEventOtherMouseUp : $.kCGEventLeftMouseUp;
        const cgBtn = args.button === "right" ? $.kCGMouseButtonRight : args.button === "middle" ? $.kCGMouseButtonCenter : $.kCGMouseButtonLeft;

        const move = $.CGEventCreateMouseEvent(null, $.kCGEventMouseMoved, pt, cgBtn);
        $.CGEventPost($.kCGHIDEventTap, move);
        delay(0.02);

        for (let c = 1; c <= args.clicks; c++) {
          const down = $.CGEventCreateMouseEvent(null, downType, pt, cgBtn);
          $.CGEventSetIntegerValueField(down, $.kCGMouseEventClickState, c);
          $.CGEventPost($.kCGHIDEventTap, down);
          delay(0.015);
          const up = $.CGEventCreateMouseEvent(null, upType, pt, cgBtn);
          $.CGEventSetIntegerValueField(up, $.kCGMouseEventClickState, c);
          $.CGEventPost($.kCGHIDEventTap, up);
          if (c < args.clicks) delay(0.03);
        }
        return "ok";
      }`
      await runJxa(script, { x: point.x, y: point.y, button, clicks }, ctx)
    },

    async move(point, ctx) {
      await requireAccessibility(ctx)
      const script = `function run(argv) {
        ObjC.import("CoreGraphics");
        const args = JSON.parse(argv[0]);
        const pt = $.CGPointMake(args.x, args.y);
        const move = $.CGEventCreateMouseEvent(null, $.kCGEventMouseMoved, pt, $.kCGMouseButtonLeft);
        $.CGEventPost($.kCGHIDEventTap, move);
        return "ok";
      }`
      await runJxa(script, { x: point.x, y: point.y }, ctx)
    },

    async drag(start, end, ctx) {
      await requireAccessibility(ctx)
      const script = `function run(argv) {
        ObjC.import("CoreGraphics");
        const args = JSON.parse(argv[0]);
        const steps = 10;
        const startPt = $.CGPointMake(args.start.x, args.start.y);
        const endPt = $.CGPointMake(args.end.x, args.end.y);

        $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, $.kCGEventMouseMoved, startPt, $.kCGMouseButtonLeft));
        delay(0.02);
        $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseDown, startPt, $.kCGMouseButtonLeft));
        delay(0.02);

        for (let i = 1; i <= steps; i++) {
          const t = i / steps;
          const x = args.start.x + (args.end.x - args.start.x) * t;
          const y = args.start.y + (args.end.y - args.start.y) * t;
          $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseDragged, $.CGPointMake(x, y), $.kCGMouseButtonLeft));
          delay(0.015);
        }

        $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseUp, endPt, $.kCGMouseButtonLeft));
        return "ok";
      }`
      await runJxa(script, { start, end }, ctx)
    },

    async scroll(point, { direction = 'down', clicks = 3 } = {}, ctx) {
      await requireAccessibility(ctx)
      const script = `function run(argv) {
        ObjC.import("CoreGraphics");
        const args = JSON.parse(argv[0]);
        const pt = $.CGPointMake(args.x, args.y);
        $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, $.kCGEventMouseMoved, pt, $.kCGMouseButtonLeft));
        delay(0.015);
        const dy = args.direction === "up" ? args.clicks : args.direction === "down" ? -args.clicks : 0;
        const dx = args.direction === "left" ? args.clicks : args.direction === "right" ? -args.clicks : 0;
        const ev = $.CGEventCreateScrollWheelEvent(null, $.kCGScrollEventUnitLine, 2, dy, dx);
        $.CGEventPost($.kCGHIDEventTap, ev);
        return "ok";
      }`
      await runJxa(script, { x: point.x, y: point.y, direction, clicks }, ctx)
    },

    async typeText(text, { pressEnter = false } = {}, ctx) {
      await requireAccessibility(ctx)
      const keystrokes = []
      let needsClipboardFallback = false
      for (const ch of text) {
        if (ch >= 'A' && ch <= 'Z') {
          keystrokes.push({ keyCode: DARWIN_CHAR_KEYCODES[ch.toLowerCase()], shift: true })
        } else if (Object.hasOwn(DARWIN_CHAR_KEYCODES, ch)) {
          keystrokes.push({ keyCode: DARWIN_CHAR_KEYCODES[ch], shift: false })
        } else if (Object.hasOwn(DARWIN_SHIFTED_SYMBOLS, ch)) {
          keystrokes.push({ keyCode: DARWIN_SHIFTED_SYMBOLS[ch], shift: true })
        } else {
          needsClipboardFallback = true
          break
        }
      }

      if (needsClipboardFallback) {
        // Clipboard-paste fallback for non-ASCII / Unicode / multiline text, restoring prior clipboard
        const previous = await clipboardGet(ctx).catch(() => null)
        try {
          await clipboardSet(text, ctx)
          await postKeyCombo([resolveKeySym('Command', 'darwin'), resolveKeySym('v', 'darwin')], ctx)
          await sleep(80, ctx?.signal)
        } finally {
          if (previous !== null) {
            await clipboardSet(previous, ctx).catch(() => {})
          }
        }
      } else if (keystrokes.length > 0) {
        const script = `function run(argv) {
          ObjC.import("CoreGraphics");
          const args = JSON.parse(argv[0]);
          for (const k of args.keystrokes) {
            const down = $.CGEventCreateKeyboardEvent(null, k.keyCode, true);
            if (k.shift) $.CGEventSetFlags(down, $.kCGEventFlagMaskShift);
            $.CGEventPost($.kCGHIDEventTap, down);
            const up = $.CGEventCreateKeyboardEvent(null, k.keyCode, false);
            if (k.shift) $.CGEventSetFlags(up, $.kCGEventFlagMaskShift);
            $.CGEventPost($.kCGHIDEventTap, up);
            delay(0.008);
          }
          return "ok";
        }`
        await runJxa(script, { keystrokes }, ctx)
      }
      if (pressEnter) {
        await postKeyCombo([resolveKeySym('Return', 'darwin')], ctx)
      }
    },

    async pressKey(keyDesc, ctx) {
      await postKeyCombo([keyDesc], ctx)
    },

    async hotkey(keyDescs, ctx) {
      await postKeyCombo(keyDescs, ctx)
    },

    clipboardGet,
    clipboardSet,

    async runAppleScript(script, ctx) {
      const { stdout } = await execBinary('/usr/bin/osascript', ['-'], {
        env: getChildEnv(ctx),
        input: String(script),
        signal: ctx?.signal,
        timeoutMs: 20_000,
      })
      return { output: stdout.trim() }
    },
  }
}

function createWindowsDriver() {
  const DPI_PREAMBLE = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class GwbWin32 {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public InputUnion u; }
  [StructLayout(LayoutKind.Explicit)] public struct InputUnion {
    [FieldOffset(0)] public MOUSEINPUT mi;
    [FieldOffset(0)] public KEYBDINPUT ki;
  }
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT {
    public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo;
  }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT {
    public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo;
  }
  [DllImport("user32.dll", SetLastError=true)] public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int nIndex);
}
"@
try { [GwbWin32]::SetProcessDpiAwarenessContext([IntPtr](-4)) | Out-Null } catch { [GwbWin32]::SetProcessDPIAware() | Out-Null }
$stdinText = [Console]::In.ReadToEnd()
$payload = if ($stdinText) { $stdinText | ConvertFrom-Json } else { $null }
`

  async function runPs(body, payload, ctx, timeoutMs = 15_000) {
    const env = getChildEnv(ctx)
    const psExe = whichBinary('powershell.exe', env, 'win32') || 'powershell.exe'
    const fullScript = DPI_PREAMBLE + '\n' + body
    const encodedScript = Buffer.from(fullScript, 'utf16le').toString('base64')
    const { stdout } = await execBinary(
      psExe,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodedScript],
      {
        env,
        input: JSON.stringify(payload ?? {}),
        signal: ctx?.signal,
        timeoutMs,
      }
    )
    return stdout.trim()
  }

  async function getScreenBounds(ctx) {
    const out = await runPs(`
Add-Type -AssemblyName System.Windows.Forms
$b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
@{ x = $b.X; y = $b.Y; width = $b.Width; height = $b.Height } | ConvertTo-Json -Compress
`, {}, ctx)
    return JSON.parse(out)
  }

  return {
    platform: 'win32',
    getScreenBounds,

    async takeScreenshot(ctx) {
      const bounds = await getScreenBounds(ctx)
      const tempDir = mkdtempSync(join(tmpdir(), 'gwb-cap-'))
      const filePath = join(tempDir, 'screen.png')
      try {
        await runPs(`
Add-Type -AssemblyName System.Drawing
$bmp = New-Object System.Drawing.Bitmap($payload.width, $payload.height)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($payload.x, $payload.y, 0, 0, $bmp.Size)
$bmp.Save($payload.filePath, [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $bmp.Dispose()
`, { ...bounds, filePath }, ctx)
        const data = await readFile(filePath)
        return { data, mimeType: 'image/png', bounds }
      } finally {
        try { rmSync(tempDir, { recursive: true, force: true }) } catch {}
      }
    },

    async readScreen({ maxElements = 150 } = {}, ctx) {
      const out = await runPs(`
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$root = [System.Windows.Automation.AutomationElement]::FocusedElement
$walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
while ($root -ne $null -and $root.Current.ControlType -ne [System.Windows.Automation.ControlType]::Window) {
  $p = $walker.GetParent($root)
  if ($p -eq $null -or $p -eq [System.Windows.Automation.AutomationElement]::RootElement) { break }
  $root = $p
}
$elements = New-Object System.Collections.ArrayList
$lines = New-Object System.Collections.ArrayList
function Walk($el, $depth) {
  if ($el -eq $null -or $elements.Count -ge $payload.maxElements -or $depth -gt 5) { return }
  $role = $el.Current.ControlType.ProgrammaticName
  $name = $el.Current.Name
  [void]$elements.Add(@{ depth = $depth; role = $role; name = $name })
  [void]$lines.Add(("  " * $depth) + $role + $(if ($name) { " " + ($name | ConvertTo-Json -Compress) } else { "" }))
  $child = $walker.GetFirstChild($el)
  while ($child -ne $null -and $elements.Count -lt $payload.maxElements) {
    Walk $child ($depth + 1)
    $child = $walker.GetNextSibling($child)
  }
}
Walk $root 0
@{ appName = ""; windowTitle = $(if ($root) { $root.Current.Name } else { "" }); elements = $elements; text = ($lines -join "\`n") } | ConvertTo-Json -Depth 4 -Compress
`, { maxElements }, ctx)
      return JSON.parse(out || '{}')
    },

    async openApp(appName, ctx) {
      await runPs('Start-Process -FilePath $payload.appName', { appName }, ctx)
      return { opened: appName }
    },

    async click(point, { button = 'left', clicks = 1 } = {}, ctx) {
      await runPs(`
$w = [Math]::Max(1, [GwbWin32]::GetSystemMetrics(0) - 1)
$h = [Math]::Max(1, [GwbWin32]::GetSystemMetrics(1) - 1)
$ax = [int][Math]::Round(($payload.x * 65535.0) / $w)
$ay = [int][Math]::Round(($payload.y * 65535.0) / $h)
$downFlag = if ($payload.button -eq "right") { 0x0008 } elseif ($payload.button -eq "middle") { 0x0020 } else { 0x0002 }
$upFlag = if ($payload.button -eq "right") { 0x0010 } elseif ($payload.button -eq "middle") { 0x0040 } else { 0x0004 }
$move = New-Object GwbWin32+INPUT; $move.type = 0; $move.u.mi.dx = $ax; $move.u.mi.dy = $ay; $move.u.mi.dwFlags = 0x8001
[GwbWin32]::SendInput(1, @($move), [Runtime.InteropServices.Marshal]::SizeOf([type][GwbWin32+INPUT])) | Out-Null
for ($i = 0; $i -lt $payload.clicks; $i++) {
  $d = New-Object GwbWin32+INPUT; $d.type = 0; $d.u.mi.dwFlags = $downFlag
  $u = New-Object GwbWin32+INPUT; $u.type = 0; $u.u.mi.dwFlags = $upFlag
  [GwbWin32]::SendInput(2, @($d, $u), [Runtime.InteropServices.Marshal]::SizeOf([type][GwbWin32+INPUT])) | Out-Null
  Start-Sleep -Milliseconds 25
}
`, { x: point.x, y: point.y, button, clicks }, ctx)
    },

    async move(point, ctx) {
      await runPs(`
$w = [Math]::Max(1, [GwbWin32]::GetSystemMetrics(0) - 1)
$h = [Math]::Max(1, [GwbWin32]::GetSystemMetrics(1) - 1)
$ax = [int][Math]::Round(($payload.x * 65535.0) / $w)
$ay = [int][Math]::Round(($payload.y * 65535.0) / $h)
$move = New-Object GwbWin32+INPUT; $move.type = 0; $move.u.mi.dx = $ax; $move.u.mi.dy = $ay; $move.u.mi.dwFlags = 0x8001
[GwbWin32]::SendInput(1, @($move), [Runtime.InteropServices.Marshal]::SizeOf([type][GwbWin32+INPUT])) | Out-Null
`, { x: point.x, y: point.y }, ctx)
    },

    async drag(start, end, ctx) {
      await runPs(`
$w = [Math]::Max(1, [GwbWin32]::GetSystemMetrics(0) - 1)
$h = [Math]::Max(1, [GwbWin32]::GetSystemMetrics(1) - 1)
$sz = [Runtime.InteropServices.Marshal]::SizeOf([type][GwbWin32+INPUT])
function AbsPt($px, $py) { return @([int][Math]::Round(($px * 65535.0) / $w), [int][Math]::Round(($py * 65535.0) / $h)) }
$sp = AbsPt $payload.start.x $payload.start.y
$m0 = New-Object GwbWin32+INPUT; $m0.type = 0; $m0.u.mi.dx = $sp[0]; $m0.u.mi.dy = $sp[1]; $m0.u.mi.dwFlags = 0x8001
$dn = New-Object GwbWin32+INPUT; $dn.type = 0; $dn.u.mi.dwFlags = 0x0002
[GwbWin32]::SendInput(2, @($m0, $dn), $sz) | Out-Null
for ($i = 1; $i -le 10; $i++) {
  $t = $i / 10.0
  $pt = AbsPt ($payload.start.x + ($payload.end.x - $payload.start.x) * $t) ($payload.start.y + ($payload.end.y - $payload.start.y) * $t)
  $mv = New-Object GwbWin32+INPUT; $mv.type = 0; $mv.u.mi.dx = $pt[0]; $mv.u.mi.dy = $pt[1]; $mv.u.mi.dwFlags = 0x8001
  [GwbWin32]::SendInput(1, @($mv), $sz) | Out-Null
  Start-Sleep -Milliseconds 15
}
$up = New-Object GwbWin32+INPUT; $up.type = 0; $up.u.mi.dwFlags = 0x0004
[GwbWin32]::SendInput(1, @($up), $sz) | Out-Null
`, { start, end }, ctx)
    },

    async scroll(point, { direction = 'down', clicks = 3 } = {}, ctx) {
      await runPs(`
$w = [Math]::Max(1, [GwbWin32]::GetSystemMetrics(0) - 1)
$h = [Math]::Max(1, [GwbWin32]::GetSystemMetrics(1) - 1)
$sz = [Runtime.InteropServices.Marshal]::SizeOf([type][GwbWin32+INPUT])
$mv = New-Object GwbWin32+INPUT; $mv.type = 0; $mv.u.mi.dx = [int][Math]::Round(($payload.x * 65535.0) / $w); $mv.u.mi.dy = [int][Math]::Round(($payload.y * 65535.0) / $h); $mv.u.mi.dwFlags = 0x8001
$wh = New-Object GwbWin32+INPUT; $wh.type = 0
$delta = [int](120 * $payload.clicks)
if ($payload.direction -eq "up") { $wh.u.mi.dwFlags = 0x0800; $wh.u.mi.mouseData = [uint32]$delta }
elseif ($payload.direction -eq "down") { $wh.u.mi.dwFlags = 0x0800; $wh.u.mi.mouseData = [uint32][BitConverter]::ToUInt32([BitConverter]::GetBytes(-$delta), 0) }
elseif ($payload.direction -eq "right") { $wh.u.mi.dwFlags = 0x1000; $wh.u.mi.mouseData = [uint32]$delta }
else { $wh.u.mi.dwFlags = 0x1000; $wh.u.mi.mouseData = [uint32][BitConverter]::ToUInt32([BitConverter]::GetBytes(-$delta), 0) }
[GwbWin32]::SendInput(2, @($mv, $wh), $sz) | Out-Null
`, { x: point.x, y: point.y, direction, clicks }, ctx)
    },

    async typeText(text, { pressEnter = false } = {}, ctx) {
      await runPs(`
$sz = [Runtime.InteropServices.Marshal]::SizeOf([type][GwbWin32+INPUT])
foreach ($ch in $payload.text.ToCharArray()) {
  $d = New-Object GwbWin32+INPUT; $d.type = 1; $d.u.ki.wScan = [uint16]$ch; $d.u.ki.dwFlags = 0x0004
  $u = New-Object GwbWin32+INPUT; $u.type = 1; $u.u.ki.wScan = [uint16]$ch; $u.u.ki.dwFlags = 0x0006
  [GwbWin32]::SendInput(2, @($d, $u), $sz) | Out-Null
}
if ($payload.pressEnter) {
  $d = New-Object GwbWin32+INPUT; $d.type = 1; $d.u.ki.wVk = 0x0D; $d.u.ki.dwFlags = 0
  $u = New-Object GwbWin32+INPUT; $u.type = 1; $u.u.ki.wVk = 0x0D; $u.u.ki.dwFlags = 2
  [GwbWin32]::SendInput(2, @($d, $u), $sz) | Out-Null
}
`, { text, pressEnter }, ctx)
    },

    async pressKey(keyDesc, ctx) {
      await runPs(`
$sz = [Runtime.InteropServices.Marshal]::SizeOf([type][GwbWin32+INPUT])
$d = New-Object GwbWin32+INPUT; $d.type = 1; $d.u.ki.wVk = [uint16]$payload.vk; $d.u.ki.dwFlags = 0
$u = New-Object GwbWin32+INPUT; $u.type = 1; $u.u.ki.wVk = [uint16]$payload.vk; $u.u.ki.dwFlags = 2
[GwbWin32]::SendInput(2, @($d, $u), $sz) | Out-Null
`, { vk: keyDesc.vk }, ctx)
    },

    async hotkey(keyDescs, ctx) {
      await runPs(`
$sz = [Runtime.InteropServices.Marshal]::SizeOf([type][GwbWin32+INPUT])
$inputs = New-Object System.Collections.ArrayList
foreach ($vk in $payload.vks) {
  $d = New-Object GwbWin32+INPUT; $d.type = 1; $d.u.ki.wVk = [uint16]$vk; $d.u.ki.dwFlags = 0
  [void]$inputs.Add($d)
}
for ($i = $payload.vks.Count - 1; $i -ge 0; $i--) {
  $u = New-Object GwbWin32+INPUT; $u.type = 1; $u.u.ki.wVk = [uint16]$payload.vks[$i]; $u.u.ki.dwFlags = 2
  [void]$inputs.Add($u)
}
[GwbWin32]::SendInput($inputs.Count, $inputs.ToArray([type][GwbWin32+INPUT]), $sz) | Out-Null
`, { vks: keyDescs.map(k => k.vk) }, ctx)
    },

    async clipboardGet(ctx) {
      return await runPs('Get-Clipboard -Raw', {}, ctx)
    },

    async clipboardSet(text, ctx) {
      await runPs('Set-Clipboard -Value $payload.text', { text }, ctx)
    },
  }
}

function createLinuxDriver() {
  const isWayland = env => Boolean(env?.WAYLAND_DISPLAY || env?.XDG_SESSION_TYPE === 'wayland')

  async function getScreenBounds(ctx) {
    const env = getChildEnv(ctx)
    if (whichBinary('xrandr', env, 'linux')) {
      try {
        const { stdout } = await execBinary('xrandr', ['--current'], { env, signal: ctx?.signal, timeoutMs: 5000 })
        const primary = /connected primary (\d+)x(\d+)\+(-?\d+)\+(-?\d+)/.exec(stdout)
          || /connected (\d+)x(\d+)\+(-?\d+)\+(-?\d+)/.exec(stdout)
        if (primary) {
          return {
            width: Number(primary[1]),
            height: Number(primary[2]),
            x: Number(primary[3]),
            y: Number(primary[4]),
          }
        }
      } catch {}
    }
    if (whichBinary('xdpyinfo', env, 'linux')) {
      try {
        const { stdout } = await execBinary('xdpyinfo', [], { env, signal: ctx?.signal, timeoutMs: 5000 })
        const match = /dimensions:\s+(\d+)x(\d+)\s+pixels/.exec(stdout)
        if (match) return { x: 0, y: 0, width: Number(match[1]), height: Number(match[2]) }
      } catch {}
    }
    return { x: 0, y: 0, width: 1920, height: 1080 }
  }

  return {
    platform: 'linux',
    getScreenBounds,

    async takeScreenshot(ctx) {
      const env = getChildEnv(ctx)
      const bounds = await getScreenBounds(ctx)
      const tempDir = mkdtempSync(join(tmpdir(), 'gwb-cap-'))
      const filePath = join(tempDir, 'screen.png')
      try {
        if (isWayland(env)) {
          if (!whichBinary('grim', env, 'linux')) {
            throw new ComputerError('missing_dependency', 'Wayland screenshot tool "grim" is not installed.')
          }
          await execBinary('grim', [filePath], { env, signal: ctx?.signal })
        } else if (whichBinary('scrot', env, 'linux')) {
          await execBinary('scrot', [filePath], { env, signal: ctx?.signal })
        } else if (whichBinary('gnome-screenshot', env, 'linux')) {
          await execBinary('gnome-screenshot', ['-f', filePath], { env, signal: ctx?.signal })
        } else if (whichBinary('import', env, 'linux')) {
          await execBinary('import', ['-window', 'root', filePath], { env, signal: ctx?.signal })
        } else {
          throw new ComputerError('missing_dependency', 'No Linux screenshot tool found (expected grim, scrot, gnome-screenshot, or import).')
        }
        const data = await readFile(filePath)
        return { data, mimeType: 'image/png', bounds }
      } finally {
        try { rmSync(tempDir, { recursive: true, force: true }) } catch {}
      }
    },

    async readScreen(_opts, ctx) {
      const env = getChildEnv(ctx)
      if (!isWayland(env) && whichBinary('xdotool', env, 'linux')) {
        const { stdout: title } = await execBinary('xdotool', ['getactivewindow', 'getwindowname'], {
          env,
          signal: ctx?.signal,
        }).catch(() => ({ stdout: '' }))
        return { appName: '', windowTitle: title.trim(), elements: [], text: title.trim() }
      }
      return { appName: '', windowTitle: '', elements: [], text: '' }
    },

    async openApp(appName, ctx) {
      const env = getChildEnv(ctx)
      if (appName.endsWith('.desktop') && whichBinary('gtk-launch', env, 'linux')) {
        await execBinary('gtk-launch', [appName], { env, signal: ctx?.signal })
      } else if (whichBinary('xdg-open', env, 'linux')) {
        await execBinary('xdg-open', [appName], { env, signal: ctx?.signal })
      } else {
        throw new ComputerError('missing_dependency', 'Neither gtk-launch nor xdg-open is available.')
      }
      return { opened: appName }
    },

    async click(point, { button = 'left', clicks = 1 } = {}, ctx) {
      const env = getChildEnv(ctx)
      if (isWayland(env)) {
        if (!whichBinary('ydotool', env, 'linux')) {
          throw new ComputerError('missing_dependency', 'Wayland input requires "ydotool".')
        }
        const btnCode = button === 'right' ? '0xC1' : button === 'middle' ? '0xC2' : '0xC0'
        await execBinary('ydotool', ['mousemove', '--absolute', '-x', String(point.x), '-y', String(point.y)], { env, signal: ctx?.signal })
        await execBinary('ydotool', ['click', '--repeat', String(clicks), btnCode], { env, signal: ctx?.signal })
        return
      }
      const btnNum = button === 'right' ? '3' : button === 'middle' ? '2' : '1'
      await execBinary('xdotool', ['mousemove', '--sync', String(point.x), String(point.y), 'click', '--repeat', String(clicks), btnNum], { env, signal: ctx?.signal })
    },

    async move(point, ctx) {
      const env = getChildEnv(ctx)
      if (isWayland(env)) {
        await execBinary('ydotool', ['mousemove', '--absolute', '-x', String(point.x), '-y', String(point.y)], { env, signal: ctx?.signal })
      } else {
        await execBinary('xdotool', ['mousemove', '--sync', String(point.x), String(point.y)], { env, signal: ctx?.signal })
      }
    },

    async drag(start, end, ctx) {
      const env = getChildEnv(ctx)
      if (isWayland(env)) {
        await execBinary('ydotool', ['mousemove', '--absolute', '-x', String(start.x), '-y', String(start.y)], { env, signal: ctx?.signal })
        await execBinary('ydotool', ['click', '0x40'], { env, signal: ctx?.signal })
        await execBinary('ydotool', ['mousemove', '--absolute', '-x', String(end.x), '-y', String(end.y)], { env, signal: ctx?.signal })
        await execBinary('ydotool', ['click', '0x80'], { env, signal: ctx?.signal })
      } else {
        await execBinary('xdotool', [
          'mousemove', '--sync', String(start.x), String(start.y),
          'mousedown', '1',
          'mousemove', '--sync', String(end.x), String(end.y),
          'mouseup', '1',
        ], { env, signal: ctx?.signal })
      }
    },

    async scroll(point, { direction = 'down', clicks = 3 } = {}, ctx) {
      const env = getChildEnv(ctx)
      const x11Btn = direction === 'up' ? '4' : direction === 'down' ? '5' : direction === 'left' ? '6' : '7'
      if (isWayland(env)) {
        await execBinary('ydotool', ['mousemove', '--absolute', '-x', String(point.x), '-y', String(point.y)], { env, signal: ctx?.signal })
        const dy = direction === 'up' ? String(clicks) : direction === 'down' ? String(-clicks) : '0'
        const dx = direction === 'right' ? String(clicks) : direction === 'left' ? String(-clicks) : '0'
        await execBinary('ydotool', ['mousemove', '--wheel', '-x', dx, '-y', dy], { env, signal: ctx?.signal })
      } else {
        await execBinary('xdotool', ['mousemove', '--sync', String(point.x), String(point.y), 'click', '--repeat', String(clicks), x11Btn], { env, signal: ctx?.signal })
      }
    },

    async typeText(text, { pressEnter = false } = {}, ctx) {
      const env = getChildEnv(ctx)
      if (isWayland(env)) {
        if (whichBinary('wtype', env, 'linux')) {
          await execBinary('wtype', ['--', text], { env, signal: ctx?.signal })
          if (pressEnter) await execBinary('wtype', ['-k', 'Return'], { env, signal: ctx?.signal })
        } else {
          await execBinary('ydotool', ['type', '--', text], { env, signal: ctx?.signal })
          if (pressEnter) await execBinary('ydotool', ['key', '28:1', '28:0'], { env, signal: ctx?.signal })
        }
      } else {
        await execBinary('xdotool', ['type', '--clearmodifiers', '--', text], { env, signal: ctx?.signal })
        if (pressEnter) await execBinary('xdotool', ['key', '--clearmodifiers', 'Return'], { env, signal: ctx?.signal })
      }
    },

    async pressKey(keyDesc, ctx) {
      const env = getChildEnv(ctx)
      if (isWayland(env)) {
        if (whichBinary('wtype', env, 'linux')) {
          await execBinary('wtype', ['-k', keyDesc.keysym], { env, signal: ctx?.signal })
        } else if (keyDesc.linuxKeyCode !== undefined) {
          await execBinary('ydotool', ['key', `${keyDesc.linuxKeyCode}:1`, `${keyDesc.linuxKeyCode}:0`], { env, signal: ctx?.signal })
        }
      } else {
        await execBinary('xdotool', ['key', '--clearmodifiers', keyDesc.keysym], { env, signal: ctx?.signal })
      }
    },

    async hotkey(keyDescs, ctx) {
      const env = getChildEnv(ctx)
      if (isWayland(env)) {
        const seq = [
          ...keyDescs.map(k => `${k.linuxKeyCode}:1`),
          ...[...keyDescs].reverse().map(k => `${k.linuxKeyCode}:0`),
        ]
        await execBinary('ydotool', ['key', ...seq], { env, signal: ctx?.signal })
      } else {
        await execBinary('xdotool', ['key', '--clearmodifiers', keyDescs.map(k => k.keysym).join('+')], { env, signal: ctx?.signal })
      }
    },

    async clipboardGet(ctx) {
      const env = getChildEnv(ctx)
      if (isWayland(env)) {
        const { stdout } = await execBinary('wl-paste', ['--no-newline'], { env, signal: ctx?.signal })
        return stdout
      }
      if (whichBinary('xclip', env, 'linux')) {
        const { stdout } = await execBinary('xclip', ['-selection', 'clipboard', '-o'], { env, signal: ctx?.signal })
        return stdout
      }
      const { stdout } = await execBinary('xsel', ['--clipboard', '--output'], { env, signal: ctx?.signal })
      return stdout
    },

    async clipboardSet(text, ctx) {
      const env = getChildEnv(ctx)
      if (isWayland(env)) {
        await execBinary('wl-copy', [], { env, input: String(text), signal: ctx?.signal })
        return
      }
      if (whichBinary('xclip', env, 'linux')) {
        await execBinary('xclip', ['-selection', 'clipboard', '-i'], { env, input: String(text), signal: ctx?.signal })
        return
      }
      await execBinary('xsel', ['--clipboard', '--input'], { env, input: String(text), signal: ctx?.signal })
    },
  }
}

function createDefaultDriver(platform) {
  if (platform === 'darwin') return createMacOSDriver()
  if (platform === 'win32') return createWindowsDriver()
  return createLinuxDriver()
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
        if (err instanceof ComputerError) {
          return errResult(err.code, err.message, err.hint, err.extra)
        }
        if (err instanceof RangeError) {
          return errResult('invalid_coordinates', err.message, 'Use normalized integer coordinates between 0 and 999.')
        }
        if (err?.message?.startsWith('Invalid tool arguments:')) {
          return errResult('invalid_arguments', err.message, 'Check the tool schema and provide valid arguments.')
        }
        return errResult(err?.code || 'computer_error', err?.message || String(err), err?.hint || '')
      }
    },
  }
}

export function createComputerTools({
  allowAppleScript = false,
  onTakeControl = null,
  driver = null,
  platform = process.platform,
} = {}) {
  const activePlatform = driver?.platform || platform
  const drv = driver || createDefaultDriver(activePlatform)

  const tools = [
    defineTool({
      name: 'computer_take_screenshot',
      category: 'computer',
      description: 'Capture a PNG screenshot of the primary display and return it along with logical screen bounds.',
      parameters: {
        type: 'object',
        properties: {
          save_path: { type: 'string' },
        },
        additionalProperties: false,
      },
      readOnly: true,
      destructive: false,
      gate: 'computer_read',
      describeCall: args => `Capture desktop screenshot${args?.save_path ? ' -> ' + args.save_path : ''}`,
      async execute(args, ctx) {
        let resolvedPath = null
        if (args.save_path) {
          resolvedPath = resolveSavePath(args.save_path, ctx)
          if (typeof ctx?.policy?.authorize === 'function') {
            await ctx.policy.authorize({
              tool: 'computer_take_screenshot',
              category: 'computer',
              gate: 'fs_write',
              readOnly: false,
              destructive: true,
              summary: `Save desktop screenshot to ${args.save_path}`,
              details: { save_path: args.save_path },
            }, { signal: ctx?.signal })
          }
        }
        const shot = await drv.takeScreenshot(ctx)
        const buffer = Buffer.isBuffer(shot.data) ? shot.data : Buffer.from(shot.data)
        const mimeType = shot.mimeType || 'image/png'

        if (resolvedPath) {
          await mkdir(dirname(resolvedPath), { recursive: true })
          await writeFile(resolvedPath, buffer)
        }

        return okJson(
          {
            ok: true,
            platform: activePlatform,
            bounds: shot.bounds,
            bytes: buffer.length,
            ...(resolvedPath ? { save_path: resolvedPath } : {}),
          },
          [
            {
              type: 'image',
              mimeType,
              data: buffer,
              ...(resolvedPath ? { path: resolvedPath } : {}),
              label: `Desktop screenshot (${shot.bounds?.width || '?'}x${shot.bounds?.height || '?'})`,
            },
          ]
        )
      },
    }),

    defineTool({
      name: 'computer_read_screen',
      category: 'computer',
      description: 'Read the active or target application accessibility UI element tree.',
      parameters: {
        type: 'object',
        properties: {
          app_name: { type: 'string' },
          max_elements: { type: 'integer', minimum: 1, maximum: 500 },
        },
        additionalProperties: false,
      },
      readOnly: true,
      destructive: false,
      gate: 'computer_read',
      describeCall: args => `Read accessibility tree${args?.app_name ? ' for ' + args.app_name : ''}`,
      async execute(args, ctx) {
        const screen = await drv.readScreen({
          appName: args.app_name || null,
          maxElements: args.max_elements ?? 150,
        }, ctx)
        return okJson({
          ok: true,
          platform: activePlatform,
          app_name: screen.appName || '',
          window_title: screen.windowTitle || '',
          element_count: Array.isArray(screen.elements) ? screen.elements.length : 0,
          text: screen.text || '',
        })
      },
    }),

    defineTool({
      name: 'computer_open_app',
      category: 'computer',
      description: 'Launch or focus a desktop application by name (or macOS bundle identifier).',
      parameters: {
        type: 'object',
        properties: {
          app_name: { type: 'string', minLength: 1 },
        },
        required: ['app_name'],
        additionalProperties: false,
      },
      readOnly: false,
      destructive: false,
      gate: 'computer_act',
      describeCall: args => `Open application ${args?.app_name || ''}`,
      async execute(args, ctx) {
        const res = await drv.openApp(args.app_name, ctx)
        return okJson({ ok: true, platform: activePlatform, ...res })
      },
    }),

    defineTool({
      name: 'computer_click',
      category: 'computer',
      description: 'Click at normalized 0..999 screen coordinates with left, right, or middle button (1, 2, or 3 clicks).',
      parameters: {
        type: 'object',
        properties: {
          x: { type: 'number', minimum: 0, maximum: 999 },
          y: { type: 'number', minimum: 0, maximum: 999 },
          button: { type: 'string', enum: ['left', 'right', 'middle'] },
          clicks: { type: 'integer', enum: [1, 2, 3] },
        },
        required: ['x', 'y'],
        additionalProperties: false,
      },
      readOnly: false,
      destructive: false,
      gate: 'computer_act',
      describeCall: args => `Click (${args?.x}, ${args?.y}) [${args?.button || 'left'} x${args?.clicks || 1}]`,
      async execute(args, ctx) {
        const bounds = await drv.getScreenBounds(ctx)
        const point = mapNormalizedPoint(args.x, args.y, bounds)
        const button = args.button || 'left'
        const clicks = args.clicks || 1
        await drv.click(point, { button, clicks }, ctx)
        return okJson({
          ok: true,
          platform: activePlatform,
          normalized: { x: args.x, y: args.y },
          point,
          bounds,
          button,
          clicks,
        })
      },
    }),

    defineTool({
      name: 'computer_move',
      category: 'computer',
      description: 'Move the mouse cursor to normalized 0..999 screen coordinates.',
      parameters: {
        type: 'object',
        properties: {
          x: { type: 'number', minimum: 0, maximum: 999 },
          y: { type: 'number', minimum: 0, maximum: 999 },
        },
        required: ['x', 'y'],
        additionalProperties: false,
      },
      readOnly: false,
      destructive: false,
      gate: 'computer_act',
      describeCall: args => `Move cursor to (${args?.x}, ${args?.y})`,
      async execute(args, ctx) {
        const bounds = await drv.getScreenBounds(ctx)
        const point = mapNormalizedPoint(args.x, args.y, bounds)
        await drv.move(point, ctx)
        return okJson({
          ok: true,
          platform: activePlatform,
          normalized: { x: args.x, y: args.y },
          point,
          bounds,
        })
      },
    }),

    defineTool({
      name: 'computer_drag',
      category: 'computer',
      description: 'Drag the mouse from (start_x, start_y) to (end_x, end_y) in normalized 0..999 coordinates.',
      parameters: {
        type: 'object',
        properties: {
          start_x: { type: 'number', minimum: 0, maximum: 999 },
          start_y: { type: 'number', minimum: 0, maximum: 999 },
          end_x: { type: 'number', minimum: 0, maximum: 999 },
          end_y: { type: 'number', minimum: 0, maximum: 999 },
        },
        required: ['start_x', 'start_y', 'end_x', 'end_y'],
        additionalProperties: false,
      },
      readOnly: false,
      destructive: false,
      gate: 'computer_act',
      describeCall: args => `Drag (${args?.start_x}, ${args?.start_y}) -> (${args?.end_x}, ${args?.end_y})`,
      async execute(args, ctx) {
        const bounds = await drv.getScreenBounds(ctx)
        const start = mapNormalizedPoint(args.start_x, args.start_y, bounds)
        const end = mapNormalizedPoint(args.end_x, args.end_y, bounds)
        await drv.drag(start, end, ctx)
        return okJson({
          ok: true,
          platform: activePlatform,
          start,
          end,
          bounds,
        })
      },
    }),

    defineTool({
      name: 'computer_scroll',
      category: 'computer',
      description: 'Scroll at normalized 0..999 screen coordinates in the specified direction.',
      parameters: {
        type: 'object',
        properties: {
          x: { type: 'number', minimum: 0, maximum: 999 },
          y: { type: 'number', minimum: 0, maximum: 999 },
          direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
          clicks: { type: 'integer', minimum: 1, maximum: 50 },
        },
        required: ['x', 'y', 'direction'],
        additionalProperties: false,
      },
      readOnly: false,
      destructive: false,
      gate: 'computer_act',
      describeCall: args => `Scroll ${args?.direction || 'down'} at (${args?.x}, ${args?.y})`,
      async execute(args, ctx) {
        const bounds = await drv.getScreenBounds(ctx)
        const point = mapNormalizedPoint(args.x, args.y, bounds)
        const clicks = args.clicks ?? 3
        await drv.scroll(point, { direction: args.direction, clicks }, ctx)
        return okJson({
          ok: true,
          platform: activePlatform,
          point,
          direction: args.direction,
          clicks,
        })
      },
    }),

    defineTool({
      name: 'computer_type',
      category: 'computer',
      description: 'Type text into the focused window (supports Unicode/non-ASCII text), optionally pressing Enter.',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          press_enter: { type: 'boolean' },
        },
        required: ['text'],
        additionalProperties: false,
      },
      readOnly: false,
      destructive: false,
      gate: 'computer_act',
      describeCall: args => `Type text (${args?.text?.length || 0} chars)`,
      async execute(args, ctx) {
        const pressEnter = Boolean(args.press_enter)
        await drv.typeText(args.text, { pressEnter }, ctx)
        return okJson({
          ok: true,
          platform: activePlatform,
          length: args.text.length,
          non_ascii: /[^\x20-\x7e]/.test(args.text),
          press_enter: pressEnter,
        })
      },
    }),

    defineTool({
      name: 'computer_press_key',
      category: 'computer',
      description: 'Press a single key specified as an X KeySym (e.g. Return, BackSpace, Escape, Tab, F5, a).',
      parameters: {
        type: 'object',
        properties: {
          key: { type: 'string', minLength: 1 },
        },
        required: ['key'],
        additionalProperties: false,
      },
      readOnly: false,
      destructive: false,
      gate: 'computer_act',
      describeCall: args => `Press key ${args?.key || ''}`,
      async execute(args, ctx) {
        let keyDesc
        try {
          keyDesc = resolveKeySym(args.key, activePlatform)
        } catch (err) {
          throw new ComputerError('invalid_key', err.message, 'Use a valid X KeySym such as Return, Tab, Escape, Up, F1, or a single ASCII character.')
        }
        await drv.pressKey(keyDesc, ctx)
        return okJson({ ok: true, platform: activePlatform, key: keyDesc })
      },
    }),

    defineTool({
      name: 'computer_hotkey',
      category: 'computer',
      description: 'Press a simultaneous key combination (e.g. ["Command", "c"] or ["Ctrl", "Shift", "t"]).',
      parameters: {
        type: 'object',
        properties: {
          keys: {
            type: 'array',
            minItems: 1,
            maxItems: 6,
            items: { type: 'string', minLength: 1 },
          },
        },
        required: ['keys'],
        additionalProperties: false,
      },
      readOnly: false,
      destructive: false,
      gate: 'computer_act',
      describeCall: args => `Press hotkey ${(args?.keys || []).join('+')}`,
      async execute(args, ctx) {
        let keyDescs
        try {
          keyDescs = args.keys.map(k => resolveKeySym(k, activePlatform))
        } catch (err) {
          throw new ComputerError('invalid_key', err.message, 'Use valid X KeySym names in keys array.')
        }
        await drv.hotkey(keyDescs, ctx)
        return okJson({
          ok: true,
          platform: activePlatform,
          keys: keyDescs.map(k => k.canonical),
          descriptors: keyDescs,
        })
      },
    }),

    defineTool({
      name: 'computer_wait',
      category: 'computer',
      description: 'Wait for a specified number of seconds (capped at 30 seconds).',
      parameters: {
        type: 'object',
        properties: {
          seconds: { type: 'number', minimum: 0 },
        },
        required: ['seconds'],
        additionalProperties: false,
      },
      readOnly: true,
      destructive: false,
      gate: 'computer_read',
      describeCall: args => `Wait ${Math.min(args?.seconds ?? 0, MAX_WAIT_SECONDS)}s`,
      async execute(args, ctx) {
        const clamped = Math.min(Math.max(0, args.seconds), MAX_WAIT_SECONDS)
        if (clamped > 0) {
          await sleep(Math.round(clamped * 1000), ctx?.signal)
        }
        return okJson({
          ok: true,
          waited_seconds: clamped,
          capped: args.seconds > MAX_WAIT_SECONDS,
        })
      },
    }),

    defineTool({
      name: 'computer_clipboard',
      category: 'computer',
      description: 'Get or set the desktop clipboard text.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['get', 'set'] },
          text: { type: 'string' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      readOnly: false,
      destructive: false,
      gate: 'computer_act',
      describeCall: args => `Clipboard ${args?.action || ''}`,
      async execute(args, ctx) {
        if (args.action === 'get') {
          const text = await drv.clipboardGet(ctx)
          return okJson({ ok: true, action: 'get', text: String(text ?? '') })
        }
        if (typeof args.text !== 'string') {
          throw new ComputerError('invalid_arguments', 'text is required when action is "set".')
        }
        await drv.clipboardSet(args.text, ctx)
        return okJson({ ok: true, action: 'set', length: args.text.length })
      },
    }),

    defineTool({
      name: 'computer_applescript',
      category: 'computer',
      description: 'Execute an AppleScript snippet on macOS (disabled unless allowAppleScript: true).',
      parameters: {
        type: 'object',
        properties: {
          script: { type: 'string', minLength: 1 },
        },
        required: ['script'],
        additionalProperties: false,
      },
      readOnly: false,
      destructive: true,
      gate: 'computer_applescript',
      describeCall: () => 'Execute AppleScript',
      async execute(args, ctx) {
        if (!allowAppleScript) {
          throw new ComputerError(
            'applescript_disabled',
            'computer_applescript is disabled by default for security.',
            'Enable allowAppleScript: true in createComputerTools() to permit AppleScript execution.'
          )
        }
        if (activePlatform !== 'darwin') {
          throw new ComputerError(
            'unsupported_platform',
            `computer_applescript is only supported on macOS (current platform: ${activePlatform}).`
          )
        }
        if (typeof drv.runAppleScript !== 'function') {
          throw new ComputerError('unsupported_driver', 'Active computer driver does not support AppleScript execution.')
        }
        const res = await drv.runAppleScript(args.script, ctx)
        return okJson({ ok: true, platform: activePlatform, output: res?.output ?? '' })
      },
    }),

    defineTool({
      name: 'computer_request_user',
      category: 'computer',
      description: 'Pause automation and hand control to the user for sign-in, password entry, 2FA, CAPTCHA, payment/legal confirmation, or other sensitive actions.',
      parameters: {
        type: 'object',
        properties: {
          kind: {
            type: 'string',
            enum: ['sign_in', 'password_field', 'two_factor', 'captcha', 'payment_or_legal', 'other'],
          },
          message: { type: 'string', minLength: 1 },
        },
        required: ['kind', 'message'],
        additionalProperties: false,
      },
      readOnly: false,
      destructive: false,
      gate: 'computer_handoff',
      describeCall: args => `Request user takeover (${args?.kind || 'other'})`,
      async execute(args, ctx) {
        if (typeof onTakeControl === 'function') {
          const handoff = await onTakeControl({
            kind: args.kind,
            message: args.message,
            callId: ctx?.callId ?? null,
          })
          return okJson({
            ok: true,
            status: handoff?.status || 'RESUMED',
            action_required: args.kind,
            message: args.message,
            handoff: handoff ?? null,
          })
        }
        return okJson({
          ok: true,
          status: 'PAUSED',
          action_required: args.kind,
          message: args.message,
          hint: 'Human action is required before automation can continue. Do not attempt to bypass authentication or CAPTCHAs.',
        })
      },
    }),
  ]

  async function probe(opts = {}) {
    const base = await probeComputerCapabilities({
      platform: activePlatform,
      ...opts,
    })
    return {
      ...base,
      allowAppleScript: Boolean(allowAppleScript),
      toolCount: tools.length,
    }
  }

  return { tools, probe }
}
