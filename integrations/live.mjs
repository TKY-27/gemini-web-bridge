import { randomBytes } from 'node:crypto'
import { localURL } from './catalog.mjs'

const { OPENAI_BASE_URL: base, OPENAI_API_KEY: key, OPENAI_MODEL: model } = process.env
const rounds = Number(process.argv[2])
if (process.argv.length !== 3 || !Number.isInteger(rounds) || rounds < 2 || rounds > 40 || !base || !key || !model) {
  console.error('Usage: node integrations/gemini-web.mjs exec --model ID -- node integrations/live.mjs ROUNDS (2-40, two requests each)')
  process.exit(1)
}

const messages = []
const tools = [{ type: 'function', function: {
  name: 'read_batch', description: 'Load a synthetic batch by its number.',
  parameters: { type: 'object', properties: { batch: { type: 'integer' } }, required: ['batch'], additionalProperties: false },
} }]
let stage

async function postCompletion(options) {
  const response = await fetch(localURL(base) + '/chat/completions', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(300_000),
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, messages, tools, ...options }),
  })
  if (!response.ok) {
    stage += ' HTTP ' + response.status
    throw new Error()
  }
  return response
}

async function requestToolCall() {
  const response = await postCompletion({ stream: false, tool_choice: 'required' })
  return (await response.json()).choices[0].message
}

async function readStreamedAnswer() {
  const response = await postCompletion({ stream: true, tool_choice: 'none' })
  let text = ''
  let finish
  for (const line of (await response.text()).split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue
    const data = line.slice(5).trim()
    if (data === '[DONE]' && finish === 'stop') return text.trim()
    const choice = JSON.parse(data).choices[0]
    text += choice?.delta?.content ?? ''
    if (choice?.finish_reason) finish = choice.finish_reason
  }
  throw new Error()
}

const start = Date.now()
let first
for (let batch = 1; batch <= rounds; batch++) {
  try {
    const pair = batch === 1 ? 'this code twice' : `the original code from batch 1 once, then the code from batch ${batch} once`
    messages.push({ role: 'user', content: `Call read_batch once with batch=${batch}. Return ${pair}. Use exactly two 8-character codes joined by one slash (17 characters total), with no other text.` })
    stage = 'tool request'
    const message = await requestToolCall()
    stage = 'unexpected tool call'
    const call = message.tool_calls?.[0]
    if (message.tool_calls?.length !== 1 || call.function.name !== 'read_batch' ||
        JSON.parse(call.function.arguments).batch !== batch) throw new Error()
    const code = randomBytes(4).toString('hex')
    first ??= code
    const rows = Array.from({ length: 256 }, (_, i) => `sample-${batch}-${i}: ${(i * batch) % 97}`)
    messages.push(message, { role: 'tool', tool_call_id: call.id, content: JSON.stringify({ batch, rows, code }) })
    stage = 'stream'
    const content = await readStreamedAnswer()
    stage = 'incorrect history or tool result'
    if (content !== first + '/' + code) throw new Error()
    messages.push({ role: 'assistant', content })
    console.log(`Round ${batch}/${rounds} passed (${Date.now() - start} ms elapsed)`)
  } catch (error) {
    console.error(`Round ${batch}/${rounds} failed at ${stage}` + (error.name === 'TimeoutError' ? ' (timeout)' : ''))
    process.exitCode = 1
    break
  }
}
