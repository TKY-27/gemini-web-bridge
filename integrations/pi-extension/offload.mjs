import { hash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { provider } from '../catalog.mjs'

// Approximate 50k tokens including tool definitions. Keep Pi's original session intact.
const budget = 150_000

export function registerOffload(pi, baseUrl) {
  if (process.env.GEMINI_WEB_PI_OFFLOAD === '0') return
  let directory
  pi.on('session_shutdown', () => {
    if (directory) rmSync(directory, { recursive: true, force: true })
    directory = undefined
  })
  pi.on('before_provider_request', ({ payload }, { model }) => {
    if (model?.provider !== provider || model.baseUrl !== baseUrl || !model.id.endsWith('-task') ||
        payload?.model !== model.id || !Array.isArray(payload.messages) || payload.tool_choice === 'none' ||
        !payload.tools?.some(tool => tool.function?.name === 'read')) return
    let size = Buffer.byteLength(JSON.stringify(payload))
    if (size <= budget) return
    const messages = [...payload.messages]
    const recent = messages.findLastIndex(m => m.role === 'user' || m.role === 'assistant')
    for (const role of ['tool', 'assistant']) {
      for (let i = 0; i < recent && size > budget; i++) {
        const message = messages[i]
        const text = message.content
        if (message.role !== role || typeof text !== 'string' || text.length <= 2048) continue
        directory ??= mkdtempSync(join(tmpdir(), 'gwb-pi-'))
        const file = join(directory, hash('sha256', text) + '.txt')
        try {
          writeFileSync(file, text, { mode: 0o600, flag: 'wx' })
        } catch (error) {
          if (error.code !== 'EEXIST' || readFileSync(file, 'utf8') !== text) throw error
        }
        const content = text.slice(0, 768) + '\n[Full text: ' + file + ']\n' + text.slice(-384)
        size -= Buffer.byteLength(JSON.stringify(text)) - Buffer.byteLength(JSON.stringify(content))
        messages[i] = { ...message, content }
      }
    }
    return { ...payload, messages }
  })
}
