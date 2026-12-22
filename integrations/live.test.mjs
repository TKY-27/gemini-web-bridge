import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { json } from 'node:stream/consumers'
import test from 'node:test'
import { promisify } from 'node:util'

test('live probe checks tool history and rejects a wrong result without logging it', async t => {
  let wrong = false
  let requests = 0
  const server = createServer(async (req, res) => {
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'fixture' }] }))
    requests++
    const { messages, stream } = await json(req)
    const batch = messages.filter(m => m.role === 'user').length
    if (!stream) {
      const call = { type: 'function', id: 'call-' + batch,
        function: { name: 'read_batch', arguments: JSON.stringify({ batch }) } }
      return res.end(JSON.stringify({ choices: [{ finish_reason: 'tool_calls',
        message: { role: 'assistant', content: null, tool_calls: [call] } }] }))
    }
    const results = messages.filter(m => m.role === 'tool')
    assert.equal(results.at(-1).tool_call_id, 'call-' + batch)
    const codes = results.map(m => JSON.parse(m.content).code)
    const content = wrong && batch === 2 ? 'private-output' : codes[0] + '/' + codes.at(-1)
    res.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const run = rounds => promisify(execFile)(process.execPath,
    ['gemini-web.mjs', 'exec', '--model', 'fixture', '--', process.execPath, 'live.mjs', rounds],
    { cwd: import.meta.dirname, timeout: 10000, env: { GEMINI_WEB_BASE_URL: 'http://127.0.0.1:' + server.address().port + '/v1' } })
  await assert.rejects(run('1'), /Usage:/)
  assert.equal(requests, 0)
  assert.match((await run('2')).stdout, /Round 2\/2 passed/)
  assert.equal(requests, 4)
  wrong = true
  await assert.rejects(run('2'), error => {
    assert.match(error.stderr, /Round 2\/2 failed at incorrect history/)
    assert.doesNotMatch(error.stderr + error.stdout, /private-output/)
    return true
  })
})
