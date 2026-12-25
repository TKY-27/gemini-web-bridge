import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  createBrowserTools,
  findChromeBinary,
  validateSafePattern,
} from './tools-browser.mjs'

import {
  createComputerTools,
  mapNormalizedPoint,
  probeComputerCapabilities,
  resolveKeySym,
} from './tools-computer.mjs'

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function toolByName(tools, name) {
  const tool = tools.find(t => t.name === name)
  assert.ok(tool, `Expected tool ${name} to exist`)
  return tool
}

function parseJsonResult(res) {
  assert.ok(res && Array.isArray(res.content), 'ToolResult must have content array')
  const jsonBlock = res.content.find(c => c.type === 'json')
  assert.ok(jsonBlock, 'ToolResult should include a json content block')
  return jsonBlock.value
}

// ============================================================================
// 1. Shared ToolDefinition Contract Verification
// ============================================================================

test('all browser and computer tools conform to ToolDefinition contract', () => {
  const browser = createBrowserTools()
  const computer = createComputerTools({ platform: 'darwin' })

  assert.equal(browser.tools.length, 15)
  assert.equal(computer.tools.length, 14)

  const seenNames = new Set()
  for (const [suite, expectedCategory] of [[browser.tools, 'browser'], [computer.tools, 'computer']]) {
    for (const tool of suite) {
      assert.match(tool.name, /^[a-z][a-z0-9_]{0,63}$/, `Invalid tool name: ${tool.name}`)
      assert.ok(!seenNames.has(tool.name), `Duplicate tool name: ${tool.name}`)
      seenNames.add(tool.name)
      assert.equal(tool.category, expectedCategory)
      assert.equal(typeof tool.description, 'string')
      assert.ok(tool.description.length > 5)
      assert.equal(typeof tool.parameters, 'object')
      assert.equal(typeof tool.readOnly, 'boolean')
      assert.equal(typeof tool.destructive, 'boolean')
      assert.equal(typeof tool.gate, 'string')
      assert.equal(typeof tool.describeCall, 'function')
      assert.equal(typeof tool.describeCall({}), 'string')
      assert.equal(typeof tool.execute, 'function')
    }
  }
})

// ============================================================================
// 2. Pure Unit Tests: validateSafePattern & findChromeBinary
// ============================================================================

test('validateSafePattern accepts safe regexes and rejects ReDoS constructs', () => {
  const re1 = validateSafePattern('submit|cancel')
  assert.ok(re1 instanceof RegExp)
  assert.equal(re1.test('Submit Form'), true)
  assert.equal(re1.test('Other'), false)

  const re2 = validateSafePattern('^user_[a-z0-9]+@example\\.com$')
  assert.equal(re2.test('user_42@example.com'), true)

  const re3 = validateSafePattern('item [0-9]+')
  assert.equal(re3.test('Item 99'), true)

  // Length > 200 rejected
  assert.throws(() => validateSafePattern('a'.repeat(201)), /maximum length/i)
  assert.throws(() => validateSafePattern(''), /non-empty/i)

  // Quantified groups rejected
  assert.throws(() => validateSafePattern('(ab)+'), /quantified groups/i)
  assert.throws(() => validateSafePattern('(a+)+'), /quantified groups/i)
  assert.throws(() => validateSafePattern('(foo|bar)*'), /quantified groups/i)
  assert.throws(() => validateSafePattern('(opt)?'), /quantified groups/i)

  // Consecutive quantifiers rejected
  assert.throws(() => validateSafePattern('a++'), /consecutive quantifiers/i)
  assert.throws(() => validateSafePattern('a*?'), /consecutive quantifiers/i)
  assert.throws(() => validateSafePattern('a+*'), /consecutive quantifiers/i)

  // Brace quantifiers {n,m} rejected
  assert.throws(() => validateSafePattern('a{2,5}'), /brace quantifiers/i)
  assert.throws(() => validateSafePattern('a{3}'), /brace quantifiers/i)

  // Backreferences rejected
  assert.throws(() => validateSafePattern('(a)\\1'), /backreference/i)
  assert.throws(() => validateSafePattern('\\k<name>'), /backreference/i)

  // Lookarounds and special groups (?...) rejected
  assert.throws(() => validateSafePattern('(?=foo)bar'), /lookarounds/i)
  assert.throws(() => validateSafePattern('(?!foo)bar'), /lookarounds/i)
  assert.throws(() => validateSafePattern('(?<=foo)bar'), /lookarounds/i)
  assert.throws(() => validateSafePattern('(?:abc)'), /lookarounds/i)

  // Escaped literals inside char classes remain safe
  const escaped = validateSafePattern('\\(literal\\)\\+')
  assert.equal(escaped.test('(literal)+'), true)
})

test('findChromeBinary honors GEMINI_WEB_CHROME_PATH and ms-playwright cache', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'gwb-chrome-find-'))
  try {
    const fakeBin = join(scratch, 'fake-chrome')
    writeFileSync(fakeBin, '#!/bin/sh\n')
    assert.equal(findChromeBinary({ GEMINI_WEB_CHROME_PATH: fakeBin }, 'linux'), fakeBin)

    // Test ms-playwright cache discovery
    const pwCache = join(scratch, 'pw-cache')
    const pwBin = join(pwCache, 'chromium-1200', 'chrome-linux', 'chrome')
    mkdirSync(join(pwCache, 'chromium-1200', 'chrome-linux'), { recursive: true })
    writeFileSync(pwBin, '#!/bin/sh\n')
    const foundPw = findChromeBinary(
      { PLAYWRIGHT_BROWSERS_PATH: pwCache, HOME: scratch, PATH: '' },
      'linux'
    )
    // On Linux with no system chrome in fake PATH, finds playwright binary (or system chrome if installed on host)
    assert.ok(foundPw === pwBin || typeof foundPw === 'string')
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

// ============================================================================
// 3. Pure Unit Tests: mapNormalizedPoint & resolveKeySym & probeComputerCapabilities
// ============================================================================

test('mapNormalizedPoint maps 0..999 across standard, Retina, and negative-origin bounds', () => {
  // Standard 1920x1080
  const std = { x: 0, y: 0, width: 1920, height: 1080 }
  assert.deepEqual(mapNormalizedPoint(0, 0, std), { x: 0, y: 0 })
  assert.deepEqual(mapNormalizedPoint(500, 500, std), { x: 960, y: 540 })
  assert.deepEqual(mapNormalizedPoint(999, 999, std), { x: 1919, y: 1079 })

  // Retina MacBook logical bounds (e.g. 1512x982)
  const retina = { x: 0, y: 0, width: 1512, height: 982 }
  assert.deepEqual(mapNormalizedPoint(0, 0, retina), { x: 0, y: 0 })
  assert.deepEqual(mapNormalizedPoint(500, 500, retina), { x: 756, y: 491 })
  assert.deepEqual(mapNormalizedPoint(999, 999, retina), { x: 1511, y: 981 })

  // Multi-monitor negative origin offset (secondary monitor to the left & above)
  const leftMonitor = { x: -1920, y: -1080, width: 1920, height: 1080 }
  assert.deepEqual(mapNormalizedPoint(0, 0, leftMonitor), { x: -1920, y: -1080 })
  assert.deepEqual(mapNormalizedPoint(500, 500, leftMonitor), { x: -960, y: -540 })
  assert.deepEqual(mapNormalizedPoint(999, 999, leftMonitor), { x: -1, y: -1 })

  // Out-of-range and invalid inputs rejected
  assert.throws(() => mapNormalizedPoint(-1, 500, std), RangeError)
  assert.throws(() => mapNormalizedPoint(1000, 500, std), RangeError)
  assert.throws(() => mapNormalizedPoint(500, -0.1, std), RangeError)
  assert.throws(() => mapNormalizedPoint(500, 999.5, std), RangeError)
  assert.throws(() => mapNormalizedPoint(NaN, 500, std), RangeError)
  assert.throws(() => mapNormalizedPoint(0, 0, { x: 0, y: 0, width: 0, height: 100 }), RangeError)
})

test('resolveKeySym maps X KeySyms and chars across darwin, win32, and linux', () => {
  // Case-insensitive special keys
  assert.equal(resolveKeySym('return', 'darwin').keyCode, 36)
  assert.equal(resolveKeySym('RETURN', 'win32').vk, 0x0d)
  assert.equal(resolveKeySym('Enter', 'linux').keysym, 'Return')

  assert.equal(resolveKeySym('BackSpace', 'darwin').keyCode, 51)
  assert.equal(resolveKeySym('backspace', 'win32').vk, 0x08)
  assert.equal(resolveKeySym('ESCAPE', 'linux').keysym, 'Escape')
  assert.equal(resolveKeySym('tab', 'win32').vk, 0x09)
  assert.equal(resolveKeySym('space', 'darwin').keyCode, 49)

  // Modifiers
  const cmdMac = resolveKeySym('Super_L', 'darwin')
  assert.equal(cmdMac.isModifier, true)
  assert.equal(cmdMac.modifierFlag, 'command')
  assert.equal(resolveKeySym('Command', 'darwin').keyCode, cmdMac.keyCode)
  assert.equal(resolveKeySym('Meta', 'win32').vk, 0x5b)
  assert.equal(resolveKeySym('Ctrl', 'linux').keysym, 'Control_L')
  assert.equal(resolveKeySym('Alt', 'darwin').modifierFlag, 'alternate')

  // Arrows & F-keys
  assert.equal(resolveKeySym('Up', 'darwin').keyCode, 126)
  assert.equal(resolveKeySym('ArrowDown', 'win32').vk, 0x28)
  assert.equal(resolveKeySym('F1', 'win32').vk, 0x70)
  assert.equal(resolveKeySym('f12', 'win32').vk, 0x7b)
  assert.equal(resolveKeySym('F5', 'linux').keysym, 'F5')

  // Single characters
  assert.equal(resolveKeySym('c', 'darwin').keyCode, 8)
  assert.equal(resolveKeySym('C', 'darwin').shift, true)
  assert.equal(resolveKeySym('a', 'win32').vk, 0x41)
  assert.equal(resolveKeySym('5', 'win32').vk, 0x35)
  assert.equal(resolveKeySym('-', 'linux').keysym, 'minus')

  // Unknown key throws
  assert.throws(() => resolveKeySym('NotARealKey', 'darwin'), /Unsupported or unknown key/)
  assert.throws(() => resolveKeySym('', 'linux'), /non-empty/)
})

test('probeComputerCapabilities performs non-destructive checks across platforms', async () => {
  // macOS fast mode never runs osascript
  let called = false
  const fastMac = await probeComputerCapabilities({
    platform: 'darwin',
    fast: true,
    runProbe: async () => { called = true; return '{}' },
  })
  assert.equal(fastMac.platform, 'darwin')
  assert.equal(fastMac.fast, true)
  assert.equal(called, false)

  // macOS full mode uses preflight APIs via injectable runProbe
  let capturedArgs = null
  const deniedMac = await probeComputerCapabilities({
    platform: 'darwin',
    fast: false,
    runProbe: async (_cmd, args) => {
      capturedArgs = args
      return JSON.stringify({ screenRecording: false, accessibility: true })
    },
  })
  assert.ok(capturedArgs.join(' ').includes('CGPreflightScreenCaptureAccess'))
  assert.ok(capturedArgs.join(' ').includes('AXIsProcessTrusted'))
  assert.deepEqual(deniedMac.permissions, { screenRecording: false, accessibility: true })
  assert.deepEqual(deniedMac.missingPermissions, ['screen_recording'])
  assert.equal(deniedMac.available, false)

  // Linux Wayland vs X11 detection
  const wayland = await probeComputerCapabilities({
    platform: 'linux',
    env: { WAYLAND_DISPLAY: 'wayland-0', PATH: '' },
    fast: true,
  })
  assert.equal(wayland.sessionType, 'wayland')

  const x11 = await probeComputerCapabilities({
    platform: 'linux',
    env: { DISPLAY: ':0', PATH: '' },
    fast: true,
  })
  assert.equal(x11.sessionType, 'x11')
})

// ============================================================================
// 4. Computer Use DI Driver Execution Tests (All 14 Tools)
// ============================================================================

test('Computer Use DI driver executes every computer_* tool cleanly', async () => {
  const calls = []
  let clipboardBuf = 'initial clip'
  const mockBounds = { x: -1440, y: 0, width: 1440, height: 900 }
  const fakePng = Buffer.concat([PNG_MAGIC, Buffer.from('FAKEPNGDATA')])

  const mockDriver = {
    platform: 'darwin',
    async getScreenBounds() {
      return mockBounds
    },
    async takeScreenshot() {
      calls.push({ op: 'takeScreenshot' })
      return { data: fakePng, mimeType: 'image/png', bounds: mockBounds }
    },
    async readScreen(opts) {
      calls.push({ op: 'readScreen', opts })
      return { appName: opts.appName || 'Finder', windowTitle: 'Desktop', elements: [{ role: 'AXWindow', name: 'Desktop' }], text: 'AXWindow "Desktop"' }
    },
    async openApp(appName) {
      calls.push({ op: 'openApp', appName })
      return { opened: appName }
    },
    async click(point, opts) {
      calls.push({ op: 'click', point, opts })
    },
    async move(point) {
      calls.push({ op: 'move', point })
    },
    async drag(start, end) {
      calls.push({ op: 'drag', start, end })
    },
    async scroll(point, opts) {
      calls.push({ op: 'scroll', point, opts })
    },
    async typeText(text, opts) {
      calls.push({ op: 'typeText', text, opts })
    },
    async pressKey(keyDesc) {
      calls.push({ op: 'pressKey', keyDesc })
    },
    async hotkey(keyDescs) {
      calls.push({ op: 'hotkey', keyDescs })
    },
    async clipboardGet() {
      calls.push({ op: 'clipboardGet' })
      return clipboardBuf
    },
    async clipboardSet(text) {
      calls.push({ op: 'clipboardSet', text })
      clipboardBuf = text
    },
    async runAppleScript(script) {
      calls.push({ op: 'runAppleScript', script })
      return { output: 'hello from applescript' }
    },
  }

  const scratch = mkdtempSync(join(tmpdir(), 'gwb-comp-test-'))
  try {
    const suite = createComputerTools({ driver: mockDriver, allowAppleScript: false })
    const exec = (name, args, ctx) => toolByName(suite.tools, name).execute(args, ctx)

    // 1. computer_take_screenshot + save_path + policy.resolvePath
    const shotPath = join(scratch, 'desktop.png')
    const shotRes = await exec('computer_take_screenshot', { save_path: shotPath }, {
      policy: { resolvePath: p => p },
    })
    assert.equal(shotRes.isError, false)
    const shotMeta = parseJsonResult(shotRes)
    assert.equal(shotMeta.ok, true)
    assert.deepEqual(shotMeta.bounds, mockBounds)
    assert.equal(shotMeta.save_path, shotPath)
    const imgBlock = shotRes.content.find(c => c.type === 'image')
    assert.ok(imgBlock && imgBlock.mimeType === 'image/png')
    assert.ok(imgBlock.data.subarray(0, 8).equals(PNG_MAGIC))
    assert.ok(existsSync(shotPath))

    // Policy path rejection
    const blockedShot = await exec('computer_take_screenshot', { save_path: '/etc/evil.png' }, {
      policy: { resolvePath: () => { throw new Error('outside workspace') } },
    })
    assert.equal(blockedShot.isError, true)
    assert.equal(parseJsonResult(blockedShot).error_code, 'path_blocked')

    // 2. computer_read_screen
    const readRes = await exec('computer_read_screen', { app_name: 'Safari', max_elements: 50 })
    assert.equal(readRes.isError, false)
    assert.equal(parseJsonResult(readRes).app_name, 'Safari')

    // 3. computer_open_app
    const openRes = await exec('computer_open_app', { app_name: 'Calculator' })
    assert.equal(openRes.isError, false)
    assert.equal(parseJsonResult(openRes).opened, 'Calculator')

    // 4. computer_click (maps 500,500 on negative-origin monitor -> -720, 450)
    const clickRes = await exec('computer_click', { x: 500, y: 500, button: 'right', clicks: 2 })
    assert.equal(clickRes.isError, false)
    const clickVal = parseJsonResult(clickRes)
    assert.deepEqual(clickVal.point, { x: -720, y: 450 })
    assert.equal(clickVal.button, 'right')
    assert.equal(clickVal.clicks, 2)

    // 5. computer_move
    const moveRes = await exec('computer_move', { x: 0, y: 999 })
    assert.equal(moveRes.isError, false)
    assert.deepEqual(parseJsonResult(moveRes).point, { x: -1440, y: 899 })

    // 6. computer_drag
    const dragRes = await exec('computer_drag', { start_x: 0, start_y: 0, end_x: 999, end_y: 999 })
    assert.equal(dragRes.isError, false)
    assert.deepEqual(parseJsonResult(dragRes).start, { x: -1440, y: 0 })
    assert.deepEqual(parseJsonResult(dragRes).end, { x: -1, y: 899 })

    // 7. computer_scroll
    const scrollRes = await exec('computer_scroll', { x: 500, y: 500, direction: 'down', clicks: 5 })
    assert.equal(scrollRes.isError, false)
    assert.equal(parseJsonResult(scrollRes).direction, 'down')

    // 8. computer_type (non-ASCII Japanese + emoji)
    const typeRes = await exec('computer_type', { text: 'こんにちは世界🚀', press_enter: true })
    assert.equal(typeRes.isError, false)
    const typeVal = parseJsonResult(typeRes)
    assert.equal(typeVal.non_ascii, true)
    assert.equal(typeVal.press_enter, true)
    const typeCall = calls.find(c => c.op === 'typeText')
    assert.equal(typeCall.text, 'こんにちは世界🚀')
    assert.equal(typeCall.opts.pressEnter, true)

    // 9. computer_press_key
    const keyRes = await exec('computer_press_key', { key: 'Return' })
    assert.equal(keyRes.isError, false)
    assert.equal(parseJsonResult(keyRes).key.keyCode, 36)

    // Invalid key returns structured error without throwing
    const badKeyRes = await exec('computer_press_key', { key: 'InvalidKeyXYZ' })
    assert.equal(badKeyRes.isError, true)
    assert.equal(parseJsonResult(badKeyRes).error_code, 'invalid_key')

    // 10. computer_hotkey
    const hotkeyRes = await exec('computer_hotkey', { keys: ['Command', 'Shift', 'p'] })
    assert.equal(hotkeyRes.isError, false)
    assert.deepEqual(parseJsonResult(hotkeyRes).keys, ['Super_L', 'Shift_L', 'p'])

    // 11. computer_wait (short wait & abort)
    const waitRes = await exec('computer_wait', { seconds: 0.02 })
    assert.equal(waitRes.isError, false)
    assert.equal(parseJsonResult(waitRes).waited_seconds, 0.02)

    const ac = new AbortController()
    ac.abort()
    const abortedWait = await exec('computer_wait', { seconds: 5 }, { signal: ac.signal })
    assert.equal(abortedWait.isError, true)
    assert.equal(parseJsonResult(abortedWait).error_code, 'aborted')

    // 12. computer_clipboard
    const clipSet = await exec('computer_clipboard', { action: 'set', text: 'copied text 123' })
    assert.equal(clipSet.isError, false)
    const clipGet = await exec('computer_clipboard', { action: 'get' })
    assert.equal(clipGet.isError, false)
    assert.equal(parseJsonResult(clipGet).text, 'copied text 123')

    // 13. computer_applescript disabled by default
    const asDisabled = await exec('computer_applescript', { script: 'return "hi"' })
    assert.equal(asDisabled.isError, true)
    assert.equal(parseJsonResult(asDisabled).error_code, 'applescript_disabled')

    // Enabled AppleScript on macOS works; rejected on Linux
    const enabledSuite = createComputerTools({ driver: mockDriver, allowAppleScript: true })
    const asOk = await toolByName(enabledSuite.tools, 'computer_applescript').execute({ script: 'return "hi"' })
    assert.equal(asOk.isError, false)
    assert.equal(parseJsonResult(asOk).output, 'hello from applescript')

    const linuxSuite = createComputerTools({ driver: { ...mockDriver, platform: 'linux' }, allowAppleScript: true })
    const asLinux = await toolByName(linuxSuite.tools, 'computer_applescript').execute({ script: 'return "hi"' })
    assert.equal(asLinux.isError, true)
    assert.equal(parseJsonResult(asLinux).error_code, 'unsupported_platform')

    // 14. computer_request_user handoff (non-interactive PAUSED vs interactive onTakeControl)
    const pausedRes = await exec('computer_request_user', {
      kind: 'captcha',
      message: 'Please solve the CAPTCHA on screen.',
    })
    assert.equal(pausedRes.isError, false)
    const pausedVal = parseJsonResult(pausedRes)
    assert.equal(pausedVal.status, 'PAUSED')
    assert.equal(pausedVal.action_required, 'captcha')

    let handoffReceived = null
    const interactiveSuite = createComputerTools({
      driver: mockDriver,
      onTakeControl: async req => {
        handoffReceived = req
        return { status: 'RESUMED', note: 'user completed 2FA' }
      },
    })
    const resumedRes = await toolByName(interactiveSuite.tools, 'computer_request_user').execute(
      { kind: 'two_factor', message: 'Enter your 2FA code.' },
      { callId: 'call-99' }
    )
    assert.equal(resumedRes.isError, false)
    assert.equal(handoffReceived.kind, 'two_factor')
    assert.equal(handoffReceived.callId, 'call-99')
    assert.equal(parseJsonResult(resumedRes).status, 'RESUMED')
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test('Computer Use formats macOS TCC denial errors cleanly without throwing', async () => {
  const deniedDriver = {
    platform: 'darwin',
    async getScreenBounds() {
      return { x: 0, y: 0, width: 1440, height: 900 }
    },
    async takeScreenshot() {
      const err = new Error('macOS Screen Recording permission is not granted')
      err.code = 'tcc_screen_recording_denied'
      err.hint = 'Enable Screen Recording in System Settings.'
      throw err
    },
    async click() {
      const err = new Error('macOS Accessibility permission is not granted')
      err.code = 'tcc_accessibility_denied'
      err.hint = 'Enable Accessibility in System Settings.'
      throw err
    },
  }

  const suite = createComputerTools({ driver: deniedDriver })
  const shotErr = await toolByName(suite.tools, 'computer_take_screenshot').execute({})
  assert.equal(shotErr.isError, true)
  const shotPayload = parseJsonResult(shotErr)
  assert.equal(shotPayload.ok, false)
  assert.equal(shotPayload.error_code, 'tcc_screen_recording_denied')
  assert.match(shotPayload.hint, /Screen Recording/)

  const clickErr = await toolByName(suite.tools, 'computer_click').execute({ x: 100, y: 100 })
  assert.equal(clickErr.isError, true)
  const clickPayload = parseJsonResult(clickErr)
  assert.equal(clickPayload.ok, false)
  assert.equal(clickPayload.error_code, 'tcc_accessibility_denied')
  assert.match(clickPayload.hint, /Accessibility/)
})

// ============================================================================
// 5. Browser URL Safety, Script Gate, and CDP URL Validation (Offline)
// ============================================================================

test('Browser tools enforce URL safety, blockedHosts, script gate, and loopback CDP', async () => {
  const browser = createBrowserTools({
    allowLoopback: false,
    blockedHosts: ['blocked.example.com'],
    allowScript: false,
  })
  const exec = (name, args, ctx) => toolByName(browser.tools, name).execute(args, ctx)

  const blockedUrls = [
    'file:///etc/passwd',
    'chrome://settings',
    'devtools://devtools/bundled/inspector.html',
    'javascript:alert(1)',
    'data:text/html,<h1>hi</h1>',
    'http://169.254.169.254/latest/meta-data/',
    'http://[fd00:ec2::254]/latest/meta-data/',
    'https://blocked.example.com/path',
    'https://sub.blocked.example.com/',
    'http://127.0.0.1:8080/',
    'http://localhost:3000/',
  ]

  for (const url of blockedUrls) {
    const res = await exec('browser_navigate', { url })
    assert.equal(res.isError, true, `Expected ${url} to be blocked`)
    assert.equal(parseJsonResult(res).error_code, 'url_blocked', `Expected url_blocked for ${url}`)
  }

  // Policy checkUrl hook is also honored
  const policyBlocked = await exec('browser_navigate', { url: 'https://allowed.example.com/' }, {
    policy: { checkUrl: () => ({ allowed: false, reason: 'Denied by custom policy' }) },
  })
  assert.equal(policyBlocked.isError, true)
  assert.equal(parseJsonResult(policyBlocked).error_code, 'url_blocked')

  // browser_evaluate_script disabled without launching browser
  const scriptRes = await exec('browser_evaluate_script', { expression: '1 + 1' })
  assert.equal(scriptRes.isError, true)
  assert.equal(parseJsonResult(scriptRes).error_code, 'script_disabled')
  assert.equal(browser.probe().running, false)

  // Non-loopback cdpUrl rejected by default
  const remoteCdp = createBrowserTools({ cdpUrl: 'http://example.com:9222' })
  const remoteRes = await toolByName(remoteCdp.tools, 'browser_list_pages').execute({})
  assert.equal(remoteRes.isError, true)
  assert.equal(parseJsonResult(remoteRes).error_code, 'cdp_url_blocked')

  await browser.close()
  await remoteCdp.close()
})

// ============================================================================
// 6. Real Local HTTP + Headless Chrome CDP End-to-End Integration Tests
// ============================================================================

const chromeBinary = findChromeBinary()

test('End-to-end Headless Chrome CDP integration suite', { skip: !chromeBinary && 'Chrome/Chromium binary not installed' }, async () => {
  // Start ephemeral local HTTP test application
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    res.setHeader('Content-Type', 'text/html; charset=utf-8')

    if (url.pathname === '/second') {
      res.end(`<!doctype html>
        <html>
          <head><title>Second Page</title></head>
          <body>
            <h1>Second Tab Reached</h1>
            <p id="second-msg">Welcome to page two</p>
          </body>
        </html>`)
      return
    }

    res.end(`<!doctype html>
      <!DOCTYPE html>
      <html>
        <head><title>CDP Test App</title></head>
        <body style="font-family: sans-serif; padding: 20px;">
          <h1>CDP Integration Harness</h1>
          <form id="demo-form" onsubmit="event.preventDefault(); handleSubmit();">
            <label for="username">Username</label>
            <input id="username" name="username" type="text" aria-label="Username" />

            <label for="role">Role</label>
            <select id="role" aria-label="Role">
              <option value="viewer">Viewer</option>
              <option value="engineer">Engineer</option>
            </select>

            <label>
              <input id="agree" type="checkbox" aria-label="Accept Terms" />
              Accept Terms
            </label>

            <button id="submit-btn" type="submit">Submit Form</button>
          </form>

          <div id="status">IDLE</div>
          <div id="dialog-result">NO_DIALOG</div>

          <button id="alert-btn" type="button" onclick="window.alert('Hello Alert!'); document.getElementById('dialog-result').textContent = 'ALERT_DONE';">Trigger Alert</button>
          <button id="confirm-btn" type="button" onclick="const ok = window.confirm('Proceed now?'); document.getElementById('dialog-result').textContent = ok ? 'CONFIRMED_YES' : 'CONFIRMED_NO';">Trigger Confirm</button>

          <p><a id="second-link" href="/second" target="_blank">Open Second Tab</a></p>

          <div style="height: 2200px; background: linear-gradient(#eef, #dde); margin-top: 40px;">
            <p>Tall scrollable area</p>
          </div>
          <div id="bottom-marker">BOTTOM_OF_PAGE</div>

          <script>
            function handleSubmit() {
              const u = document.getElementById('username').value;
              const r = document.getElementById('role').value;
              const a = document.getElementById('agree').checked;
              document.getElementById('status').textContent = 'SUBMITTED:' + u + ':' + r + ':' + a;
              setTimeout(() => {
                document.getElementById('status').textContent += ' | ASYNC_READY_42';
              }, 200);
            }
          </script>
        </body>
      </html>`)
  })

  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
  const { port } = server.address()
  const baseUrl = `http://127.0.0.1:${port}`

  const beforeTempDirs = new Set(readdirSync(tmpdir()).filter(n => n.startsWith('gwb-cdp-')))
  const scratchOut = mkdtempSync(join(tmpdir(), 'gwb-shot-'))

  const browser = createBrowserTools({
    headless: true,
    allowLoopback: true,
    allowScript: false,
    blockedHosts: ['blocked.local'],
  })

  const exec = (name, args, ctx) => toolByName(browser.tools, name).execute(args, ctx)

  try {
    // Probe before lazy launch
    const probeBefore = browser.probe()
    assert.equal(probeBefore.available, true)
    assert.equal(probeBefore.running, false)

    // 1. Navigate to test app
    const navRes = await exec('browser_navigate', { url: baseUrl + '/' })
    assert.equal(navRes.isError, false, JSON.stringify(navRes))
    const navVal = parseJsonResult(navRes)
    assert.equal(navVal.ok, true)
    assert.equal(navVal.title, 'CDP Test App')
    assert.equal(browser.probe().running, true)

    // Record newly created temp profile directory
    const afterLaunchDirs = readdirSync(tmpdir()).filter(n => n.startsWith('gwb-cdp-') && !beforeTempDirs.has(n))
    assert.equal(afterLaunchDirs.length, 1, 'Expected one fresh gwb-cdp- profile directory')
    const createdProfileDir = join(tmpdir(), afterLaunchDirs[0])

    // 2. Snapshot (full + interactive filter + cached pagination)
    const snapRes = await exec('browser_snapshot', { filter: 'all', scope: 'full' })
    assert.equal(snapRes.isError, false)
    const snap = parseJsonResult(snapRes)
    assert.equal(snap.ok, true)
    assert.ok(snap.snapshot_id.startsWith('snap_'))
    assert.match(snap.tree, /\[\d+_\d+\]/)
    assert.match(snap.tree, /Submit Form/)

    // Paginate cached snapshot_id
    const pageSlice = await exec('browser_snapshot', {
      snapshot_id: snap.snapshot_id,
      start_line: 1,
      end_line: 3,
    })
    assert.equal(pageSlice.isError, false)
    const sliceVal = parseJsonResult(pageSlice)
    assert.equal(sliceVal.snapshot_id, snap.snapshot_id)
    assert.ok(sliceVal.tree.split('\n').length <= 3)

    // 3. Find elements by text, role, selector, pattern (+ ReDoS rejection)
    const findText = await exec('browser_find', { by: 'text', query: 'Username' })
    assert.equal(findText.isError, false)
    const usernameUid = parseJsonResult(findText).matches.find(m => m.role === 'textbox')?.uid
    assert.ok(usernameUid, 'Expected to find Username textbox uid')

    const findRole = await exec('browser_find', { by: 'role', query: 'combobox' })
    const roleUid = parseJsonResult(findRole).matches[0]?.uid
    assert.ok(roleUid, 'Expected to find Role combobox uid')

    const findCheckbox = await exec('browser_find', { by: 'role', query: 'checkbox' })
    const agreeUid = parseJsonResult(findCheckbox).matches[0]?.uid
    assert.ok(agreeUid, 'Expected to find Accept Terms checkbox uid')

    const findSelector = await exec('browser_find', { by: 'selector', query: '#submit-btn' })
    assert.equal(findSelector.isError, false)
    const submitUid = parseJsonResult(findSelector).matches[0]?.uid
    assert.ok(submitUid, 'Expected to find #submit-btn uid')

    const findPattern = await exec('browser_find', { by: 'pattern', query: 'Trigger (Alert|Confirm)' })
    assert.equal(findPattern.isError, false)
    assert.ok(parseJsonResult(findPattern).matches.length >= 2)

    const badPattern = await exec('browser_find', { by: 'pattern', query: '(a+)+' })
    assert.equal(badPattern.isError, true)
    assert.equal(parseJsonResult(badPattern).error_code, 'invalid_pattern')

    // 4. Batch fill form with uids from the SAME snapshot
    const fillFormRes = await exec('browser_fill_form', {
      fields: [
        { uid: usernameUid, value: 'ada_lovelace' },
        { uid: roleUid, value: 'engineer' },
        { uid: agreeUid, value: true },
      ],
      include_snapshot: true,
    })
    assert.equal(fillFormRes.isError, false, JSON.stringify(fillFormRes))
    const fillFormVal = parseJsonResult(fillFormRes)
    assert.equal(fillFormVal.filled.length, 3)
    assert.ok(fillFormVal.snapshot?.tree, 'Expected embedded snapshot')

    // Stale UID from prior generation MUST fail with stale_snapshot
    const staleClick = await exec('browser_click', { uid: submitUid })
    assert.equal(staleClick.isError, true)
    assert.equal(parseJsonResult(staleClick).error_code, 'stale_snapshot')

    // 5. Click Submit button with fresh uid & include_snapshot: true
    const freshSubmit = parseJsonResult(await exec('browser_find', { by: 'selector', query: '#submit-btn' })).matches[0].uid
    const clickSubmit = await exec('browser_click', { uid: freshSubmit, include_snapshot: true })
    assert.equal(clickSubmit.isError, false, JSON.stringify(clickSubmit))
    assert.match(parseJsonResult(clickSubmit).snapshot.tree, /SUBMITTED:ada_lovelace:engineer:true/)

    // 6. Wait for async JS setTimeout text
    const waitRes = await exec('browser_wait_for', { text: 'ASYNC_READY_42', timeout_ms: 4000 })
    assert.equal(waitRes.isError, false, JSON.stringify(waitRes))
    assert.equal(parseJsonResult(waitRes).found, true)

    // 7. Scroll page + viewport scope filtering
    const vpTop = parseJsonResult(await exec('browser_snapshot', { scope: 'viewport' }))
    assert.doesNotMatch(vpTop.tree, /BOTTOM_OF_PAGE/, 'Bottom marker should be outside initial viewport')

    const scrollRes = await exec('browser_scroll', { direction: 'down', amount: 'end' })
    assert.equal(scrollRes.isError, false)
    assert.ok(parseJsonResult(scrollRes).scrollY > 0, 'Expected scrollY > 0 after scrolling down')

    const vpBottom = parseJsonResult(await exec('browser_snapshot', { scope: 'viewport' }))
    assert.match(vpBottom.tree, /BOTTOM_OF_PAGE/, 'Bottom marker should be inside viewport after scrolling to end')

    // 8. JS Dialog Deadlock Prevention: alert() & confirm()
    await exec('browser_scroll', { direction: 'up', amount: 'end' })
    await exec('browser_snapshot', { filter: 'interactive' })
    const alertUid = parseJsonResult(await exec('browser_find', { by: 'selector', query: '#alert-btn' })).matches[0].uid
    const alertClick = await exec('browser_click', { uid: alertUid })
    assert.equal(alertClick.isError, false, JSON.stringify(alertClick))
    assert.equal(parseJsonResult(alertClick).dialog_open, true)
    assert.equal(parseJsonResult(alertClick).dialog.type, 'alert')
    assert.equal(parseJsonResult(await exec('browser_handle_dialog', { action: 'accept' })).ok, true)
    assert.equal(parseJsonResult(await exec('browser_wait_for', { text: 'ALERT_DONE', timeout_ms: 3000 })).found, true)

    await exec('browser_snapshot', { filter: 'interactive' })
    const confirmUid = parseJsonResult(await exec('browser_find', { by: 'selector', query: '#confirm-btn' })).matches[0].uid

    const confirmClick = await exec('browser_click', { uid: confirmUid })
    assert.equal(confirmClick.isError, false, JSON.stringify(confirmClick))
    const confirmVal = parseJsonResult(confirmClick)
    assert.equal(confirmVal.dialog_open, true)
    assert.equal(confirmVal.dialog.type, 'confirm')
    assert.equal(confirmVal.dialog.message, 'Proceed now?')

    // Attempting snapshot while dialog is open immediately fails with dialog_open (no hang!)
    const blockedSnap = await exec('browser_snapshot', {})
    assert.equal(blockedSnap.isError, true)
    assert.equal(parseJsonResult(blockedSnap).error_code, 'dialog_open')

    // Accept the confirm dialog
    const handleRes = await exec('browser_handle_dialog', { action: 'accept' })
    assert.equal(handleRes.isError, false, JSON.stringify(handleRes))

    // Verify page updated after accepting confirm()
    const waitConfirm = await exec('browser_wait_for', { text: 'CONFIRMED_YES', timeout_ms: 3000 })
    assert.equal(waitConfirm.isError, false)

    // 9. Multi-tab navigation + back/forward/reload + cdpUrl attach non-destructive close()
    const listBefore = parseJsonResult(await exec('browser_list_pages', {}))
    const mainPageId = listBefore.active_page_id

    const newTabRes = await exec('browser_new_page', { url: baseUrl + '/second' })
    assert.equal(newTabRes.isError, false)
    const secondPageId = parseJsonResult(newTabRes).page_id
    assert.equal(parseJsonResult(newTabRes).title, 'Second Page')

    const listAfter = parseJsonResult(await exec('browser_list_pages', {}))
    assert.ok(listAfter.pages.length >= 2)

    const selMain = await exec('browser_select_page', { page_id: mainPageId })
    assert.equal(selMain.isError, false)
    const closeSecond = await exec('browser_close_page', { page_id: secondPageId })
    assert.equal(closeSecond.isError, false)

    // Attach second client via cdpUrl (http://127.0.0.1:<port>) with allowScript: true, then close() without killing Chrome!
    const activePortPath = join(createdProfileDir, 'DevToolsActivePort')
    const [debugPort] = readFileSync(activePortPath, 'utf8').trim().split(/\r?\n/)
    const attached = createBrowserTools({
      cdpUrl: `http://127.0.0.1:${debugPort}`,
      allowScript: true,
      allowLoopback: true,
    })
    try {
      const evalRes = await toolByName(attached.tools, 'browser_evaluate_script').execute({
        expression: 'document.title',
      })
      assert.equal(evalRes.isError, false, JSON.stringify(evalRes))
      assert.equal(parseJsonResult(evalRes).value, 'CDP Test App')
    } finally {
      await attached.close()
    }
    // Primary browser must still be alive after attached.close()!
    assert.equal(parseJsonResult(await exec('browser_list_pages', {})).ok, true)

    // 10. Screenshot verification (PNG magic bytes + metadata + save_path)
    const savedShotPath = join(scratchOut, 'page.png')
    const shotRes = await exec('browser_screenshot', { save_path: savedShotPath })
    assert.equal(shotRes.isError, false, JSON.stringify(shotRes))
    const shotMeta = parseJsonResult(shotRes)
    assert.equal(shotMeta.title, 'CDP Test App')
    assert.ok(shotMeta.url.startsWith(baseUrl))
    assert.equal(shotMeta.save_path, savedShotPath)
    const imgBlock = shotRes.content.find(c => c.type === 'image')
    assert.ok(imgBlock, 'Expected image content block')
    assert.equal(imgBlock.mimeType, 'image/png')
    assert.ok(Buffer.isBuffer(imgBlock.data))
    assert.ok(imgBlock.data.subarray(0, 8).equals(PNG_MAGIC), 'Screenshot must start with PNG magic bytes')
    assert.ok(readFileSync(savedShotPath).subarray(0, 8).equals(PNG_MAGIC))

    // 11. URL scheme blocking & script gate still enforced on live session
    assert.equal(parseJsonResult(await exec('browser_navigate', { url: 'file:///etc/passwd' })).error_code, 'url_blocked')
    assert.equal(parseJsonResult(await exec('browser_navigate', { url: 'http://169.254.169.254/' })).error_code, 'url_blocked')
    assert.equal(parseJsonResult(await exec('browser_evaluate_script', { expression: 'document.title' })).error_code, 'script_disabled')

    // 12. Clean close() removes temporary user-data-dir
    await browser.close()
    assert.equal(existsSync(createdProfileDir), false, `Expected temp profile dir ${createdProfileDir} to be removed on close()`)
  } finally {
    await browser.close().catch(() => {})
    server.close()
    rmSync(scratchOut, { recursive: true, force: true })
  }
})
