import { readFileSync } from 'node:fs'
import { get } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const { stdin, stdout } = process
const live = stdin.isTTY && stdout.isTTY && !process.argv[2]
const number = new Intl.NumberFormat('en-US')
const tokens = (value, estimate) => value != null ? number.format(value) : estimate != null ? '~' + number.format(estimate) : '-'
let latest, paused, errorsOnly

function render(data) {
  const done = data.success + data.errors
  const rate = done ? (100 * data.success / done).toFixed(1) + '%' : '-'
  const width = live ? stdout.columns : Infinity
  const lines = []
  function line(text) {
    text = text.replace(/[^ -~]/g, '?')
    while (text.length > width && width > 0) {
      const field = text.lastIndexOf('    ', width)
      const space = field > 0 ? field : text.lastIndexOf(' ', width)
      lines.push(text.slice(0, space > 0 ? space : width))
      text = text.slice(space > 0 ? space : width).trimStart()
    }
    lines.push(text)
  }
  line('Gemini Web Bridge    ' + (live ? paused ? 'Paused' : 'Live' : 'Snapshot') + (errorsOnly ? '    Errors only' : ''))
  line(`${data.active} active    ${data.success} succeeded (${rate})    ${data.errors} ${data.errors === 1 ? 'error' : 'errors'}    ${data.cancelled} cancelled`)
  line(`Tokens in / out    Reported ${tokens(data.inputTokens)} / ${tokens(data.outputTokens)}    Estimated ~${tokens(data.estimatedInput)} / ~${tokens(data.estimatedOutput)}`)
  if (data.recording.enabled) line(`Recording on    ${data.recording.saved} saved    ${data.recording.skipped} skipped`)
  line('')
  const rows = errorsOnly ? data.recent.filter(r => r.status === 'error') : [...data.sessions, ...data.recent]
  if (!rows.length) line(errorsOnly ? 'No recent errors.' : 'Waiting for the first request.')
  for (const row of rows) {
    const input = row.inputTokens ?? row.estimatedInput
    const used = row.contextWindow ? ' / ' + tokens(row.contextWindow) + ' (' + (100 * input / row.contextWindow).toFixed(1) + '%)' : ''
    const speed = row.tokensPerSecond == null ? '-' : (row.outputTokens == null ? '~' : '') + row.tokensPerSecond
    line(`#${row.id}  ${row.status}${row.reason ? ' ' + row.reason : ''}  ${row.protocol}${row.fallback ? ' fallback' : ''}    TTFT ${row.ttftMs ?? '-'} ms    ${speed} tok/s`)
    line(`  Requested  ${row.requestedModel ?? '-'} / ${row.requestedThinking ?? '-'}    Reported  ${row.reportedModel ?? '-'} / ${row.reportedThinking ?? '-'}`)
    line(`  Provider   ${row.providerModel ?? '-'}    Context ${tokens(row.inputTokens, row.estimatedInput)}${used}    Out ${tokens(row.outputTokens, row.estimatedOutput)}`)
    line('')
  }
  if (!live) return stdout.write(lines.join('\n') + '\n')
  const height = Math.max(1, stdout.rows - 1)
  const visible = lines.slice(0, height)
  const keys = 'p ' + (paused ? 'resume' : 'pause') + '    e ' + (errorsOnly ? 'show all' : 'errors') + '    q quit'
  visible.push(keys.slice(0, width))
  stdout.write('\x1b[H' + visible.map((s, i) => '\x1b[2K' + (i === 0 || s.startsWith('#') ? '\x1b[1m' + s + '\x1b[0m' : s)).join('\n') + '\x1b[J')
}

function restore() {
  stdin.setRawMode(false)
  stdin.pause()
  stdout.write('\x1b[?25h\x1b[?1049l')
}

function connect() {
  const { port, token } = JSON.parse(readFileSync(join(homedir(), '.gemini-web-bridge', 'config.json'), 'utf8'))
  if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof token !== 'string' || !token) throw new Error()
  return new Promise((resolve, reject) => {
    const req = get({
      hostname: '127.0.0.1', port, path: '/v1/metrics', agent: false,
      headers: { Authorization: 'Bearer ' + token, Accept: live ? 'text/event-stream' : 'application/json' },
    }, resolve)
    req.setTimeout(5000, () => req.destroy(new Error()))
    req.once('error', reject)
  })
}

async function run() {
  const response = await connect()
  if (response.statusCode !== 200) {
    response.destroy()
    throw new Error()
  }
  if (live) {
    response.setTimeout(0)
    stdin.setRawMode(true)
    stdout.write('\x1b[?1049h\x1b[?25l')
    process.once('exit', restore)
    process.once('SIGTERM', () => process.exit(143))
    stdin.on('data', key => {
      if (['q', '\x03'].includes(String(key))) process.exit()
      if (String(key) === 'p') paused = paused ? null : latest
      if (String(key) === 'e') errorsOnly = !errorsOnly
      if (latest) render(paused || latest)
    })
    stdout.on('resize', () => { if (latest) render(paused || latest) })
  }
  try {
    for await (const line of createInterface({ input: response })) {
      if (live && !line.startsWith('data: ')) continue
      latest = JSON.parse(live ? line.slice(6) : line)
      if (!paused) render(latest)
    }
  } finally {
    response.destroy()
    if (live) {
      process.off('exit', restore)
      restore()
    }
  }
  if (live || !latest) throw new Error()
}

if (process.argv.length > 3 || (process.argv[2] && process.argv[2] !== '--once')) {
  console.error('Usage: node integrations/dashboard.mjs [--once]')
  process.exitCode = 1
} else {
  await run().catch(() => {
    console.error('Dashboard unavailable. Check the installed gateway and its configuration.')
    process.exitCode = 1
  })
}
