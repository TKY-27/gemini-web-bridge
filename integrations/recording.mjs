import { lstat, mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const maxBytes = 1024 * 1024
const slots = 32
let pending = 0

async function save(data) {
  const root = join(homedir(), '.gemini-web-bridge')
  const dir = join(root, 'recordings')
  for (const path of [root, dir]) {
    await mkdir(path, { mode: 0o700 }).catch(error => {
      if (error.code !== 'EEXIST') throw error
    })
    const info = await lstat(path)
    if (!info.isDirectory() || (process.getuid && (info.uid !== process.getuid() ||
        (info.mode & (path === dir ? 0o077 : 0o022))))) throw new Error('Unsafe recording directory')
  }
  // Exclusive slots bound disk use across restarts and concurrent gateways without evicting evidence.
  for (let i = 1; i <= slots; i++) {
    try {
      await writeFile(join(dir, i + '.json'), data, { flag: 'wx', mode: 0o600 })
      return
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
  }
  throw new Error('Recording directory full')
}

export function record(body, protocol, stream, stats) {
  let size = Buffer.byteLength(body)
  if (pending >= 8 || size > maxBytes) {
    stats.skipped++
    return
  }
  pending++
  let frames = []
  return {
    reset(nextBody = body) {
      body = nextBody
      size = Buffer.byteLength(body)
      frames = size <= maxBytes ? [] : null
    },
    observe(frame) {
      if (!frames) return
      try {
        const data = JSON.stringify(frame)
        size += Buffer.byteLength(data) + 1
        if (size <= maxBytes && frames.length < 8192) frames.push(data)
        else frames = null
      } catch {
        frames = null
      }
    },
    async end(status, fallback) {
      try {
        if (!frames) throw new Error('Recording too large')
        const meta = JSON.stringify({ version: 1, protocol, stream, status, fallback })
        const data = meta.slice(0, -1) + ',"request":' + body + ',"frames":[' + frames.join(',') + ']}'
        if (Buffer.byteLength(data) > maxBytes) throw new Error('Recording too large')
        await save(data)
        stats.saved++
      } catch {
        stats.skipped++
      } finally {
        pending--
      }
    },
  }
}
