import { once } from 'node:events'

export const streamEnd = Symbol('stream end')
export const maxBytes = 32 * 1024 * 1024

export function writeSSE(res, data, signal) {
  signal.throwIfAborted()
  if (!res.write(data)) return once(res, 'drain', { signal })
}

// Send lifecycle events and the first output immediately. Never batch across upstream reads.
export function streamWriter(res, signal, trace) {
  let batching = false
  let pending = ''
  function flush() {
    if (!pending) return
    const data = pending
    pending = ''
    return writeSSE(res, data, signal)
  }
  function write(data) {
    if (!batching) {
      batching = trace.hasOutput
      return writeSSE(res, data, signal)
    }
    pending += data
    if (pending.length >= 8192) return flush()
  }
  write.flush = flush
  return write
}

// Single-line JSON frames. Scan each chunk once and only suspend for a blocked writer.
export async function readSSE(body, timer, ping, onData, flush) {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const newline = /\r\n?|\n/g
  let tail = ''
  let size = 0
  function dispatch(line) {
    if (line === ': ping') return ping?.()
    if (line.startsWith('data:')) return onData(line.slice(5).trim())
  }
  async function scan(text) {
    let start = 0
    let match
    try {
      while ((match = newline.exec(text))) {
        const line = tail + text.slice(start, match.index)
        tail = ''
        start = newline.lastIndex
        if (!line) continue
        const result = dispatch(line)
        if (result?.then && await result === streamEnd) return true
      }
      tail += text.slice(start)
    } finally {
      const blocked = flush?.()
      if (blocked) await blocked
    }
  }
  for await (const value of body) {
    timer?.refresh()
    const chunk = typeof value === 'string' ? Buffer.from(value) : value
    size += chunk.byteLength
    if (size > maxBytes) throw new Error('Response too large')
    if (await scan(decoder.decode(chunk, { stream: true }))) return true
  }
  return scan(decoder.decode() + '\n')
}
