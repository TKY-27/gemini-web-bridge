import { open } from 'node:fs/promises'
import { maxBytes } from './recording.mjs'

async function replay(path) {
  const file = await open(path, 'r')
  let recording
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size > maxBytes) throw new Error()
    const data = Buffer.alloc(info.size)
    const { bytesRead } = await file.read(data)
    if (bytesRead !== info.size) throw new Error()
    recording = JSON.parse(data)
  } finally {
    await file.close()
  }
  const { version, request, stream, protocol, status, frames } = recording
  if (version !== 1 || typeof request?.model !== 'string' || typeof stream !== 'boolean' ||
      !['chat', 'responses'].includes(protocol) ||
      !['success', 'error', 'cancelled'].includes(status) || !Array.isArray(frames) ||
      !frames.every(frame => frame && typeof frame === 'object' && !Array.isArray(frame) &&
        (!stream || protocol === 'chat' || (typeof frame.type === 'string' && /^[\w.-]+$/.test(frame.type))))) {
    throw new Error()
  }
  if (status === 'success' && (!frames.length || frames.some(frame =>
    frame.error || frame.type === 'error' || frame.type === 'response.failed'))) throw new Error()
  for (const frame of frames) {
    if (stream && protocol !== 'chat') process.stdout.write('event: ' + frame.type + '\n')
    process.stdout.write((stream ? 'data: ' : '') + JSON.stringify(frame) + (stream ? '\n\n' : '\n'))
  }
  if (status !== 'success') {
    console.error('Recorded request ended with ' + status + '.')
    process.exitCode = 1
  } else if (stream && protocol === 'chat') {
    process.stdout.write('data: [DONE]\n\n')
  }
}

if (process.argv.length !== 3) {
  console.error('Usage: node integrations/replay.mjs RECORDING.json')
  process.exitCode = 1
} else {
  await replay(process.argv[2]).catch(() => {
    console.error('Cannot read a valid bridge recording.')
    process.exitCode = 1
  })
}
