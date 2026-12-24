import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'

if (process.argv.length > 3) throw new Error('Usage: node lab/gateway.mjs [path/to/provider.mjs]')
delete process.env.GEMINI_WEB_RECORD
delete process.env.GEMINI_WEB_FALLBACK
delete process.env.GEMINI_WEB_IDLE_TIMEOUT_MS
const { openProvider } = await import(process.argv[2] ? pathToFileURL(process.argv[2]) : '../integrations/provider.mjs')
const model = 'fixture'
const frames = 200
const warmup = 20
const body = JSON.stringify({ model, stream: true, messages: [{ role: 'user', content: 'Benchmark' }] })

function frame(delta, finish_reason = null) {
  return 'data: ' + JSON.stringify({ id: 'bench', model, object: 'chat.completion.chunk',
    choices: [{ index: 0, delta, finish_reason }] }) + '\n\n'
}

const role = frame({ role: 'assistant', content: '' })
const content = Array.from({ length: frames }, (_, i) => frame({ content: String(i) + ' ' }))
const first = role + content[0]
const tail = content.slice(1).join('') + frame({}, 'stop') + 'data: [DONE]\n\n'
const wire = first + tail
const upstream = createServer((req, res) => {
  req.resume()
  if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return res.writeHead(400).end()
  res.writeHead(200, { 'Content-Type': 'text/event-stream' }).write(first)
  setImmediate(() => res.end(tail))
})

async function request({ base, token }) {
  const start = performance.now()
  const response = await fetch(base + '/chat/completions', {
    method: 'POST', body, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    redirect: 'error', signal: AbortSignal.timeout(30000),
  })
  assert.equal(response.status, 200)
  let output = ''
  let ttft
  // ASCII fixture. The exact wire check below guarantees the first complete nonempty delta.
  for await (const chunk of response.body) {
    output += Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString()
    if (ttft === undefined && output.length >= first.length) ttft = performance.now() - start
  }
  const duration = performance.now() - start
  assert.ok(output === wire, 'Corrupt or incomplete SSE output')
  return { ttft, duration }
}

function percentiles(values) {
  values.sort((a, b) => a - b)
  const at = p => Number(values[Math.ceil(values.length * p) - 1].toFixed(3))
  return { p50: at(0.5), p95: at(0.95) }
}

async function measure(gateway, concurrency, waves) {
  const samples = []
  const cpu = process.cpuUsage()
  const start = performance.now()
  for (let i = 0; i < waves; i++) {
    samples.push(...await Promise.all(Array.from({ length: concurrency }, () => request(gateway))))
  }
  const elapsed = performance.now() - start
  const { user, system } = process.cpuUsage(cpu)
  return {
    requests: samples.length, concurrency, waves,
    ttftMs: percentiles(samples.map(s => s.ttft)), durationMs: percentiles(samples.map(s => s.duration)),
    elapsedMs: Number(elapsed.toFixed(3)), requestsPerSecond: Number((1000 * samples.length / elapsed).toFixed(2)),
    cpuMs: (user + system) / 1000, rssBytes: process.memoryUsage.rss(), peakRssKiB: process.resourceUsage().maxRSS,
  }
}

upstream.listen(0, '127.0.0.1')
await once(upstream, 'listening')
let gateway
try {
  gateway = await openProvider('http://127.0.0.1:' + upstream.address().port + '/v1', undefined, [{ id: model, efforts: [] }])
  for (let i = 0; i < warmup; i++) await request(gateway)
  const sequential = await measure(gateway, 1, 100)
  const concurrent = await measure(gateway, 32, 4)
  console.log(JSON.stringify({ node: process.version, platform: process.platform, arch: process.arch,
    frames, warmup, sequential, concurrent }, null, 2))
} finally {
  gateway?.close()
  upstream.close()
  upstream.closeAllConnections()
}
