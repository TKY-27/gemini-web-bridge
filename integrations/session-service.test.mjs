import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

import { nodeBinary } from './lifecycle.mjs'
import { parseCdpAddress } from './session-service.mjs'

const execFileAsync = promisify(execFile)
const moduleUrl = pathToFileURL(join(import.meta.dirname, 'session-service.mjs')).href
const skip = process.platform === 'win32'
const platforms = process.platform === 'darwin' ? ['darwin', 'linux'] : ['linux']

const CHILD = `
if (process.env.TEST_PLATFORM) {
  Object.defineProperty(process, 'platform', { value: process.env.TEST_PLATFORM })
}
import { createServer } from 'node:http'
import { once } from 'node:events'
const mod = await import(process.env.GWB_SESSION_MODULE)
const signedIn = process.env.TEST_SIGNED_IN === '1'
const requests = []
function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}
const server = createServer(async (req, res) => {
  for await (const _chunk of req) {}
  requests.push(req.method + ' ' + req.url)
  const url = new URL(req.url, 'http://127.0.0.1')
  if (url.pathname === '/readyz') {
    return json(res, 200, { accounts: 1, available: signedIn ? 1 : 0 })
  }
  if (url.pathname === '/api/accounts' && req.method === 'GET') {
    return json(res, 200, { accounts: [{
      account_id: 'user-gmail-com',
      email: 'user@gmail.com',
      state: signedIn ? 'ready' : 'auth_required',
      enabled: true,
      models: signedIn ? ['gemini-auto'] : [],
    }] })
  }
  if (url.pathname === '/v1/models') {
    return json(res, 200, { object: 'list', data: [{ id: 'gemini-auto', object: 'model' }] })
  }
  if (url.pathname === '/api/accounts/import/browser/discover') {
    if (!signedIn) return json(res, 400, { error: { message: 'Cookie missing SAPISID' } })
    return json(res, 200, { token: 'tok', accounts: [{ email: 'user@gmail.com', auth_user: 1 }] })
  }
  json(res, 404, { error: { message: 'not found' } })
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
const ctx = {
  v1Url: origin + '/v1', origin, isLoopback: true, envKey: undefined,
  bridgeConfig: { port: 18008, token: 'bridge-token' },
}
const cdp = process.env.TEST_CDP
const action = process.env.TEST_ACTION
let output = {}
try {
  if (action === 'install') {
    const before = mod.sessionServicesPlan({ cdp })
    const result = await mod.installSessionServices({ ctx, cdp, json: true, wait: false })
    const after = mod.sessionServicesPlan({ cdp })
    output = { before, result, after, requests }
  } else if (action === 'install-inherit') {
    const before = mod.sessionServicesPlan()
    const result = await mod.installSessionServices({ ctx, json: true, wait: false })
    const after = mod.sessionServicesPlan()
    output = { before, result, after, requests }
  } else if (action === 'install-wait') {
    const result = await mod.installSessionServices({ ctx, cdp, json: true, wait: true, timeout: 1 })
    output = { result }
  } else if (action === 'install-fail') {
    try {
      await mod.installSessionServices({ ctx, cdp, json: true, wait: false })
      output = { unexpected: true }
    } catch (error) {
      output = { error: error.message }
    }
  } else if (action === 'uninstall') {
    output = { result: await mod.uninstallSessionServices() }
  } else if (action === 'uninstall-refuse') {
    try {
      await mod.uninstallSessionServices()
      output = { unexpected: true }
    } catch (error) {
      output = { error: error.message }
    }
  } else {
    output = { error: 'unknown action' }
  }
} catch (error) {
  output = { fatal: error.message, stack: error.stack }
}
server.close()
server.closeAllConnections()
console.log(JSON.stringify(output))
`

const launchctlScript = [
  '#!/bin/sh',
  'log="$FAKE_LOG"',
  'printf "%s\\n" "$*" >> "$log"',
  'case "$1" in',
  '  print)',
  '    target="$2"',
  '    label="${target##*/}"',
  '    file="$FAKE_STATE/$label.state"',
  '    if [ ! -f "$file" ]; then',
  '      echo "Could not find service $target" >&2',
  '      exit 113',
  '    fi',
  '    printf "state = %s\\n" "$(cat "$file")"',
  '    ;;',
  '  bootstrap)',
  '    plist="$3"',
  '    label="${plist##*/}"',
  '    label="${label%.plist}"',
  '    file="$FAKE_STATE/$label.state"',
  '    if [ -f "$file" ]; then',
  '      echo "Bootstrap failed: 5: Input/output error" >&2',
  '      exit 5',
  '    fi',
  '    if [ "$label" = "com.gemini-web.chrome" ]; then',
  '      printf "running\\n" > "$file"',
  '    else',
  '      if [ "${FAIL_KEEPALIVE_BOOTSTRAP:-}" = "1" ]; then',
  '        echo "Bootstrap failed: 5: Input/output error" >&2',
  '        exit 5',
  '      fi',
  '      printf "not running\\n" > "$file"',
  '    fi',
  '    ;;',
  '  bootout)',
  '    target="$2"',
  '    label="${target##*/}"',
  '    rm -f "$FAKE_STATE/$label.state"',
  '    ;;',
  '  *)',
  '    exit 2',
  '    ;;',
  'esac',
  '',
].join('\n')

const systemctlScript = [
  '#!/bin/sh',
  'log="$FAKE_LOG"',
  'printf "%s\\n" "$*" >> "$log"',
  'cmd=""',
  'target=""',
  'for arg in "$@"; do',
  '  case "$arg" in',
  '    --user|--now|--property=*) ;;',
  '    show|daemon-reload|enable|disable|stop|start) if [ -z "$cmd" ]; then cmd="$arg"; fi ;;',
  '    *) if [ -z "$target" ]; then target="$arg"; fi ;;',
  '  esac',
  'done',
  'case "$cmd" in',
  '  show)',
  '    file="$FAKE_STATE/$target.state"',
  '    if [ -f "$file" ]; then cat "$file"; else printf "LoadState=not-found\\nActiveState=inactive\\n"; fi',
  '    ;;',
  '  daemon-reload) exit 0 ;;',
  '  enable)',
  '    case "$target" in',
  '      com.gemini-web.chrome.service) printf "LoadState=loaded\\nActiveState=active\\n" > "$FAKE_STATE/$target.state" ;;',
  '      com.gemini-web.keepalive.timer)',
  '        if [ "${FAIL_KEEPALIVE_BOOTSTRAP:-}" = "1" ]; then exit 1; fi',
  '        printf "LoadState=loaded\\nActiveState=active\\n" > "$FAKE_STATE/$target.state" ;;',
  '      *) exit 1 ;;',
  '    esac',
  '    ;;',
  '  disable|stop)',
  '    file="$FAKE_STATE/$target.state"',
  '    if [ -f "$file" ]; then printf "LoadState=loaded\\nActiveState=inactive\\n" > "$file"; fi',
  '    ;;',
  '  *) exit 2 ;;',
  'esac',
  '',
].join('\n')

function plistXml(data) {
  return execFileSync('plutil', ['-convert', 'xml1', '-o', '-', '--', '-'], {
    input: JSON.stringify(data),
  })
}

function systemdQuote(value) {
  return `"${String(value)
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('$', '$$')
    .replaceAll('%', '%%')}"`
}

function systemdPath(value) {
  return String(value).replaceAll('%', '%%')
}

function legacyDefinitions(fixture) {
  const { gateway, fakeChrome, port } = fixture
  const platform = fixture.platform
  const address = `127.0.0.1:${port}`
  if (platform === 'darwin') {
    const chrome = plistXml({
      Label: 'com.gemini-web.chrome',
      ProgramArguments: [
        fakeChrome,
        '--remote-debugging-address=127.0.0.1',
        `--remote-debugging-port=${port}`,
        `--user-data-dir=${join(gateway, 'chrome-cdp')}`,
        '--no-first-run',
        '--no-default-browser-check',
        'https://gemini.google.com/',
      ],
      RunAtLoad: true,
      KeepAlive: true,
      StandardOutPath: join(gateway, 'chrome-cdp.log'),
      StandardErrorPath: join(gateway, 'chrome-cdp.err.log'),
    })
    const keepalive = plistXml({
      Label: 'com.gemini-web.keepalive',
      ProgramArguments: ['/bin/sh', join(fixture.root, 'keepalive.sh')],
      StartInterval: 300,
      RunAtLoad: true,
      EnvironmentVariables: { PATH: '/usr/bin:/bin' },
      StandardOutPath: join(gateway, 'keepalive.log'),
      StandardErrorPath: join(gateway, 'keepalive.err.log'),
    })
    return {
      address,
      chrome: { path: fixture.units.chrome, content: chrome },
      keepalive: { path: fixture.units.keepalive, content: keepalive },
      timer: null,
    }
  }
  const chromeArgs = [
    fakeChrome,
    '--remote-debugging-address=127.0.0.1',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${join(gateway, 'chrome-cdp')}`,
    '--no-first-run',
    '--no-default-browser-check',
    'https://gemini.google.com/',
  ]
  const chrome = [
    '[Unit]',
    'Description=Gemini Web dedicated Chrome',
    '[Service]',
    `ExecStart=${chromeArgs.map(systemdQuote).join(' ')}`,
    'Restart=always',
    'RestartSec=2',
    `StandardOutput=append:${systemdPath(join(gateway, 'chrome-cdp.log'))}`,
    `StandardError=append:${systemdPath(join(gateway, 'chrome-cdp.err.log'))}`,
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n')
  const keepalive = [
    '[Unit]',
    'Description=Legacy keepalive',
    '[Service]',
    'Type=oneshot',
    `ExecStart=/bin/sh ${join(fixture.root, 'keepalive.sh')}`,
    `StandardOutput=append:${join(gateway, 'keepalive.log')}`,
    `StandardError=append:${join(gateway, 'keepalive.err.log')}`,
    '',
  ].join('\n')
  const timer = [
    '[Unit]',
    'Description=Legacy keepalive timer',
    '[Timer]',
    'OnUnitActiveSec=300s',
    'Unit=com.gemini-web.keepalive.service',
    '[Install]',
    'WantedBy=timers.target',
    '',
  ].join('\n')
  return {
    address,
    chrome: { path: fixture.units.chrome, content: chrome },
    keepalive: { path: fixture.units.keepalive, content: keepalive },
    timer: { path: fixture.units.timer, content: timer },
  }
}

async function makeFixture(t, options = {}) {
  const platform = options.platform ?? process.platform
  const root = mkdtempSync(join(tmpdir(), 'gwb-session-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const gateway = join(home, '.gemini-web-bridge')
  const configHome = join(home, '.config')
  mkdirSync(home, { recursive: true })
  mkdirSync(gateway, { recursive: true, mode: 0o700 })
  writeFileSync(join(gateway, 'config.json'), JSON.stringify({
    port: 18008, token: 'bridge-token', url: 'http://127.0.0.1:1/v1',
  }))
  writeFileSync(join(gateway, 'keepalive.mjs'), '// fixture\n')
  const fakeChrome = join(root, 'fake-chrome')
  writeFileSync(fakeChrome, '')
  const bin = join(root, 'bin')
  mkdirSync(bin)
  symlinkSync(process.execPath, join(bin, 'node'))
  const state = join(root, 'state')
  mkdirSync(state)
  const log = join(root, 'fake.log')
  writeFileSync(log, '')
  const units = platform === 'darwin'
    ? {
        dir: join(home, 'Library/LaunchAgents'),
        chrome: join(home, 'Library/LaunchAgents', 'com.gemini-web.chrome.plist'),
        keepalive: join(home, 'Library/LaunchAgents', 'com.gemini-web.keepalive.plist'),
        timer: null,
      }
    : {
        dir: join(configHome, 'systemd/user'),
        chrome: join(configHome, 'systemd/user', 'com.gemini-web.chrome.service'),
        keepalive: join(configHome, 'systemd/user', 'com.gemini-web.keepalive.service'),
        timer: join(configHome, 'systemd/user', 'com.gemini-web.keepalive.timer'),
      }
  mkdirSync(units.dir, { recursive: true })
  if (platform === 'darwin') {
    writeFileSync(join(bin, 'launchctl'), launchctlScript, { mode: 0o755 })
  } else {
    writeFileSync(join(bin, 'systemctl'), systemctlScript, { mode: 0o755 })
  }

  const chromeStateLabel = platform === 'darwin' ? 'com.gemini-web.chrome' : 'com.gemini-web.chrome.service'
  const statePath = label => join(state, label + '.state')
  const setState = (label, value) => writeFileSync(statePath(label), value + '\n')
  const readState = label => existsSync(statePath(label))
    ? readFileSync(statePath(label), 'utf8').trim()
    : null
  const chromeState = platform === 'darwin'
    ? 'running'
    : 'LoadState=loaded\nActiveState=active'
  const cdpServer = createServer((req, res) => {
    const s = readState(chromeStateLabel)
    const active = platform === 'darwin'
      ? s === 'running'
      : Boolean(s && s.includes('LoadState=loaded') && s.includes('ActiveState=active'))
    res.writeHead(active ? 200 : 503, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ Browser: 'FakeChrome/1.0' }))
  })
  cdpServer.listen(0, '127.0.0.1')
  await once(cdpServer, 'listening')
  t.after(() => {
    cdpServer.closeAllConnections()
    cdpServer.close()
  })
  const port = cdpServer.address().port
  const fixture = {
    root, home, gateway, configHome, fakeChrome, bin, state, log, units, port, platform,
    statePath, setState, readState, chromeState,
  }
  fixture.defs = legacyDefinitions(fixture)
  if (options.legacy) {
    writeFileSync(fixture.defs.chrome.path, fixture.defs.chrome.content)
    writeFileSync(fixture.defs.keepalive.path, fixture.defs.keepalive.content)
    if (fixture.defs.timer) writeFileSync(fixture.defs.timer.path, fixture.defs.timer.content)
    setState(chromeStateLabel, fixture.chromeState)
    if (platform === 'darwin') {
      setState('com.gemini-web.keepalive', 'not running')
    } else {
      setState('com.gemini-web.keepalive.timer', 'LoadState=loaded\nActiveState=active')
      setState('com.gemini-web.keepalive.service', 'LoadState=loaded\nActiveState=inactive')
    }
  }
  if (options.custom) {
    if (platform === 'darwin') {
      writeFileSync(fixture.units.keepalive, plistXml({
        Label: 'com.gemini-web.keepalive',
        ProgramArguments: ['/bin/sh', join(root, 'custom.sh')],
        StartInterval: 300,
        RunAtLoad: true,
      }))
    } else {
      writeFileSync(fixture.units.keepalive, '[Service]\nExecStart=/bin/true\n')
    }
  }
  return fixture
}

function childEnv(fixture, action, options = {}) {
  const env = {
    HOME: fixture.home,
    XDG_CONFIG_HOME: fixture.configHome,
    PATH: `${fixture.bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
    FAKE_STATE: fixture.state,
    FAKE_LOG: fixture.log,
    GEMINI_WEB_CHROME_PATH: fixture.fakeChrome,
    GEMINI_WEB_NO_SESSION: '',
    GWB_SESSION_MODULE: moduleUrl,
    TEST_ACTION: action,
    TEST_CDP: fixture.defs.address,
    TEST_PLATFORM: fixture.platform,
    TEST_SIGNED_IN: options.signedIn === false ? '0' : '1',
  }
  if (options.failKeepalive) env.FAIL_KEEPALIVE_BOOTSTRAP = '1'
  return env
}

async function runChild(fixture, action, options = {}) {
  const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', CHILD], {
    env: childEnv(fixture, action, options),
    encoding: 'utf8',
    timeout: 15000,
  })
  const result = JSON.parse(stdout.trim())
  if (result.fatal) throw new Error(result.fatal)
  return result
}

function mutationLines(fixture) {
  return readFileSync(fixture.log, 'utf8').split('\n').filter(Boolean)
    .filter(line => !/^print\b/.test(line) && !/^(?:--user )?show\b/.test(line))
}

test('parseCdpAddress accepts loopback and rejects other addresses', () => {
  assert.deepEqual(parseCdpAddress('localhost:9333'), {
    address: '127.0.0.1:9333', host: '127.0.0.1', port: 9333,
  })
  assert.throws(() => parseCdpAddress('0.0.0.0:9222'), /loopback CDP/)
  assert.throws(() => parseCdpAddress('127.0.0.1:70000'), /between 1 and 65535/)
  assert.throws(() => parseCdpAddress(''), /loopback CDP/)
})

test('nodeBinary keeps a stable PATH symlink', t => {
  const dir = mkdtempSync(join(tmpdir(), 'gwb-node-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const real = join(dir, 'real-node')
  symlinkSync(process.execPath, real)
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  const stable = join(bin, 'node')
  symlinkSync(real, stable)
  assert.equal(nodeBinary({ PATH: `${bin}:/usr/bin:/bin` }, real), stable)
  assert.equal(nodeBinary({ PATH: '/nonexistent' }, '/nonexistent/node'), '/nonexistent/node')
})

for (const platform of platforms) {
  test(`[${platform}] install is idempotent, plans no work, and uninstall removes only managed units`, { skip }, async t => {
    const fixture = await makeFixture(t, { platform })
    const expectedCdp = fixture.defs.address
    const first = await runChild(fixture, 'install')
    assert.deepEqual(first.before, {
      needed: true, enabled: true, installed: false, reason: 'install', cdp: expectedCdp,
    })
    assert.equal(first.result.action, 'installed')
    assert.equal(first.result.signedIn, true)
    assert.equal(first.result.cdp.address, expectedCdp)
    assert.deepEqual(first.after, {
      needed: false, enabled: true, installed: true, cdp: expectedCdp,
    })
    assert.ok(existsSync(fixture.units.chrome))
    assert.ok(existsSync(fixture.units.keepalive))
    if (fixture.units.timer) assert.ok(existsSync(fixture.units.timer))
    const receipt = join(fixture.gateway, 'session-services.json')
    assert.ok(existsSync(receipt))
    if (fixture.platform === 'darwin') {
      assert.equal(fixture.readState('com.gemini-web.keepalive'), 'not running')
    } else {
      assert.match(fixture.readState('com.gemini-web.keepalive.timer'), /ActiveState=active/)
    }

    writeFileSync(fixture.log, '')
    const second = await runChild(fixture, 'install')
    assert.equal(second.result.signedIn, true)
    assert.deepEqual(second.after, {
      needed: false, enabled: true, installed: true, cdp: expectedCdp,
    })
    assert.deepEqual(mutationLines(fixture), [])

    const removed = await runChild(fixture, 'uninstall')
    assert.equal(removed.result.removed, true)
    assert.equal(existsSync(fixture.units.chrome), false)
    assert.equal(existsSync(fixture.units.keepalive), false)
    if (fixture.units.timer) assert.equal(existsSync(fixture.units.timer), false)
    assert.equal(existsSync(receipt), false)
    assert.ok(existsSync(join(fixture.gateway, 'config.json')))
    assert.ok(existsSync(join(fixture.gateway, 'keepalive.mjs')))
    if (fixture.platform === 'darwin') {
      assert.equal(fixture.readState('com.gemini-web.chrome'), null)
      assert.equal(fixture.readState('com.gemini-web.keepalive'), null)
    } else {
      assert.match(fixture.readState('com.gemini-web.chrome.service'), /ActiveState=inactive/)
      assert.match(fixture.readState('com.gemini-web.keepalive.timer'), /ActiveState=inactive/)
    }
    const again = await runChild(fixture, 'uninstall')
    assert.deepEqual(again.result, { removed: false })
  })

  test(`[${platform}] legacy receiptless session units migrate without restarting running Chrome`, { skip }, async t => {
    const fixture = await makeFixture(t, { platform, legacy: true })
    const chromeBefore = readFileSync(fixture.log, 'utf8')
    const result = await runChild(fixture, 'install-inherit')
    assert.deepEqual(result.before, {
      needed: true, enabled: true, installed: false, reason: 'install', cdp: fixture.defs.address,
    })
    assert.equal(result.result.signedIn, true)
    assert.deepEqual(result.after, {
      needed: false, enabled: true, installed: true, cdp: fixture.defs.address,
    })
    assert.ok(existsSync(join(fixture.gateway, 'session-services.json')))
    const mutations = mutationLines(fixture).slice(chromeBefore.split('\n').filter(Boolean).length)
    if (fixture.platform === 'darwin') {
      assert.equal(fixture.readState('com.gemini-web.chrome'), 'running')
      assert.equal(fixture.readState('com.gemini-web.keepalive'), 'not running')
      assert.ok(!mutations.some(line => /^bootstrap gui\/\d+ \S*com\.gemini-web\.chrome\.plist\b/.test(line)))
      assert.ok(mutations.some(line => /^bootstrap gui\/\d+ \S*com\.gemini-web\.keepalive\.plist\b/.test(line)))
    } else {
      assert.match(fixture.readState('com.gemini-web.chrome.service'), /ActiveState=active/)
      assert.match(fixture.readState('com.gemini-web.keepalive.timer'), /ActiveState=active/)
      assert.ok(!mutations.some(line => /^(?:--user )?enable --now com\.gemini-web\.chrome\.service$/.test(line)))
      assert.ok(mutations.some(line => /^(?:--user )?disable --now com\.gemini-web\.keepalive\.timer$/.test(line)))
      assert.ok(mutations.some(line => /^(?:--user )?enable --now com\.gemini-web\.keepalive\.timer$/.test(line)))
    }
  })

  test(`[${platform}] unrecognized or modified units are refused instead of overwritten`, { skip }, async t => {
    const custom = await makeFixture(t, { platform, custom: true })
    const refused = await runChild(custom, 'uninstall-refuse')
    assert.match(refused.error, /Unrecognized browser session service files/)
    assert.ok(existsSync(custom.units.keepalive))

    const modified = await makeFixture(t, { platform })
    await runChild(modified, 'install')
    writeFileSync(modified.units.keepalive, modified.platform === 'darwin'
      ? plistXml({ Label: 'com.gemini-web.keepalive', ProgramArguments: ['/bin/true'] })
      : '[Service]\nExecStart=/bin/true\n')
    const changed = await runChild(modified, 'uninstall-refuse')
    assert.match(changed.error, /Custom keepalive service\. Manage it manually:/)
    assert.ok(existsSync(join(modified.gateway, 'session-services.json')))
  })

  test(`[${platform}] signed-out installation stays pending and interactive wait times out`, { skip }, async t => {
    const fixture = await makeFixture(t, { platform })
    const pending = await runChild(fixture, 'install', { signedIn: false })
    assert.equal(pending.result.action, 'installed')
    assert.equal(pending.result.signedIn, false)
    assert.equal(pending.result.pending, 'sign_in')
    assert.equal(pending.result.error, undefined)
    assert.equal(pending.after.needed, false)
    assert.equal(pending.requests.filter(line => line.includes('discover')).length, 1)

    const waited = await runChild(fixture, 'install-wait', { signedIn: false })
    assert.equal(waited.result.signedIn, false)
    assert.equal(waited.result.pending, 'sign_in')
    assert.equal(waited.result.error, undefined)
  })

  test(`[${platform}] keepalive start failure rolls back unit files and receipt`, { skip }, async t => {
    const fixture = await makeFixture(t, { platform })
    const failed = await runChild(fixture, 'install-fail', { failKeepalive: true })
    assert.match(failed.error, /Command failed/)
    assert.equal(existsSync(fixture.units.chrome), false)
    assert.equal(existsSync(fixture.units.keepalive), false)
    if (fixture.units.timer) assert.equal(existsSync(fixture.units.timer), false)
    assert.equal(existsSync(join(fixture.gateway, 'session-services.json')), false)
    assert.equal(existsSync(join(fixture.gateway, '.update')), false)
    if (fixture.platform === 'darwin') {
      assert.equal(fixture.readState('com.gemini-web.chrome'), null)
    } else {
      assert.match(fixture.readState('com.gemini-web.chrome.service'), /ActiveState=inactive/)
    }
  })
}
