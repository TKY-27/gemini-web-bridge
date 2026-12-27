import { extname } from 'node:path'

const EXTENSION_MIMES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.html': 'text/html',
  '.xml': 'application/xml',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.obj': 'model/obj',
  '.stl': 'model/stl',
  '.zip': 'application/zip',
}

export function detectImageMime(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.byteLength < 12) {
    if (Buffer.isBuffer(buffer) && buffer.byteLength >= 4) {
      if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg'
      if (buffer.subarray(0, 6).toString('ascii') === 'GIF87a' || buffer.subarray(0, 6).toString('ascii') === 'GIF89a') {
        return 'image/gif'
      }
      if (buffer.byteLength >= 8 && buffer.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'image/png'
    }
    return null
  }
  if (buffer.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'image/png'
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg'
  const head6 = buffer.subarray(0, 6).toString('ascii')
  if (head6 === 'GIF87a' || head6 === 'GIF89a') return 'image/gif'
  if (buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp'
  }
  return null
}

export function detectMimeType(buffer, filename = '') {
  const image = detectImageMime(buffer)
  if (image) return image
  if (Buffer.isBuffer(buffer)) {
    if (buffer.byteLength >= 5 && buffer.subarray(0, 5).toString('ascii') === '%PDF-') return 'application/pdf'
    if (buffer.byteLength >= 4 && buffer.subarray(0, 4).toString('ascii') === 'glTF') return 'model/gltf-binary'
    if (buffer.byteLength >= 4 && buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04) {
      return 'application/zip'
    }
  }
  const ext = extname(filename).toLowerCase()
  if (EXTENSION_MIMES[ext]) return EXTENSION_MIMES[ext]
  return 'application/octet-stream'
}

export function textResult(text, isError = false) {
  return { isError: !!isError, content: [{ type: 'text', text: String(text ?? '') }] }
}

export function jsonResult(value, isError = false) {
  return { isError: !!isError, content: [{ type: 'json', value }] }
}

export function errorResult(message, details = {}) {
  return {
    isError: true,
    content: [{
      type: 'json',
      value: { ok: false, error: String(message ?? 'Tool execution failed'), ...details },
    }],
  }
}

export function normalizeToolResult(raw) {
  if (raw == null) return textResult('')
  if (typeof raw === 'string') return textResult(raw)
  if (typeof raw === 'object' && Array.isArray(raw.content)) {
    const content = []
    for (const part of raw.content) {
      if (!part || typeof part !== 'object') continue
      if (part.type === 'text') {
        content.push({ type: 'text', text: String(part.text ?? '') })
      } else if (part.type === 'json') {
        content.push({ type: 'json', value: part.value })
      } else if (part.type === 'image') {
        const data = Buffer.isBuffer(part.data) ? part.data : Buffer.from(String(part.data ?? ''), 'base64')
        const mimeType = part.mimeType || detectImageMime(data) || 'image/png'
        content.push({ type: 'image', mimeType, data, path: part.path, label: part.label })
      } else if (part.type === 'file') {
        const data = Buffer.isBuffer(part.data) ? part.data : Buffer.from(String(part.data ?? ''), 'base64')
        const filename = typeof part.filename === 'string' && part.filename ? part.filename : 'attachment.bin'
        const mimeType = part.mimeType || detectMimeType(data, filename)
        content.push({ type: 'file', mimeType, filename, data, path: part.path })
      }
    }
    return { isError: !!raw.isError, content: content.length ? content : [{ type: 'text', text: '' }] }
  }
  return jsonResult(raw)
}

function truncateUtf8(text, maxBytes) {
  const buf = Buffer.from(text, 'utf8')
  if (buf.byteLength <= maxBytes) return text
  const omitted = buf.byteLength - maxBytes
  // Decode cleanly without leaving broken trailing UTF-8 sequence.
  let sliceEnd = maxBytes
  while (sliceEnd > 0 && (buf[sliceEnd] & 0b1100_0000) === 0b1000_0000) sliceEnd--
  return buf.subarray(0, sliceEnd).toString('utf8') + `\n...[truncated ${omitted} bytes]`
}

export function summarizeToolResultText(result, maxTextBytes = 256 * 1024) {
  const normalized = normalizeToolResult(result)
  const chunks = []
  for (const item of normalized.content) {
    if (item.type === 'text' && item.text) chunks.push(item.text)
    else if (item.type === 'json') chunks.push(JSON.stringify(item.value))
  }
  const combined = chunks.join('\n').trim()
  return truncateUtf8(combined || (normalized.isError ? 'Tool failed with no output.' : 'OK'), maxTextBytes)
}

const GEMINI_INLINE_FILE_MIMES = new Set([
  'application/pdf',
  'application/json',
  'application/xml',
])

function isInlineableFileMime(mimeType) {
  if (typeof mimeType !== 'string' || !mimeType) return false
  const base = mimeType.split(';')[0].trim().toLowerCase()
  return GEMINI_INLINE_FILE_MIMES.has(base) ||
    base.startsWith('text/') ||
    base.startsWith('image/') ||
    base.startsWith('audio/') ||
    base.startsWith('video/')
}

export function encodeToolResult(rawResult, {
  api = 'chat',
  callId,
  model = null,
  allowInlineMedia = true,
  allowFiles,
  maxTextBytes = 256 * 1024,
  maxImageBytes = 4 * 1024 * 1024,
  maxFileBytes = 8 * 1024 * 1024,
  maxTotalBytes = 16 * 1024 * 1024,
} = {}) {
  if (typeof callId !== 'string' || !callId) throw new Error('encodeToolResult requires a non-empty callId')
  const result = normalizeToolResult(rawResult)
  const supportsImages = allowInlineMedia && (!Array.isArray(model?.input) || model.input.includes('image'))
  const supportsFiles = allowInlineMedia && (allowFiles ?? supportsImages)

  // Chat and Responses have no isError field on client tool outputs.
  const textChunks = result.isError ? ['Error: tool execution failed.'] : []
  const mediaParts = []
  let inlineBytes = 0

  for (const item of result.content) {
    if (item.type === 'text') {
      if (item.text) textChunks.push(item.text)
      continue
    }
    if (item.type === 'json') {
      textChunks.push(JSON.stringify(item.value))
      continue
    }
    if (item.type === 'image') {
      const size = item.data.byteLength
      const loc = item.path ? `; saved at ${item.path}` : ''
      if (!supportsImages) {
        textChunks.push(`[Image omitted: model does not support image input (${item.mimeType}, ${size} bytes${loc})]`)
        continue
      }
      if (size === 0 || size > maxImageBytes || inlineBytes + size > maxTotalBytes) {
        textChunks.push(`[Image omitted: ${size} bytes exceeds inline limit (${item.mimeType}${loc})]`)
        continue
      }
      inlineBytes += size
      const dataUrl = `data:${item.mimeType};base64,${item.data.toString('base64')}`
      if (item.label || item.path) {
        textChunks.push(`[Attached image${item.label ? ` "${item.label}"` : ''}: ${item.mimeType}, ${size} bytes${loc}]`)
      }
      mediaParts.push(api === 'responses'
        ? { type: 'input_image', image_url: dataUrl }
        : { type: 'image_url', image_url: { url: dataUrl } })
      continue
    }
    if (item.type === 'file') {
      const size = item.data.byteLength
      const loc = item.path ? `; saved at ${item.path}` : ''
      if (!supportsFiles || !isInlineableFileMime(item.mimeType)) {
        const reason = !supportsFiles
          ? 'file attachments disabled for this session/model'
          : 'binary format kept on disk as metadata'
        textChunks.push(`[File "${item.filename}" (${item.mimeType}, ${size} bytes${loc}): ${reason}]`)
        continue
      }
      if (size === 0 || size > maxFileBytes || inlineBytes + size > maxTotalBytes) {
        textChunks.push(`[File "${item.filename}" omitted: ${size} bytes exceeds inline limit (${item.mimeType}${loc})]`)
        continue
      }
      inlineBytes += size
      const dataUrl = `data:${item.mimeType};base64,${item.data.toString('base64')}`
      textChunks.push(`[Attached file "${item.filename}": ${item.mimeType}, ${size} bytes${loc}]`)
      mediaParts.push(api === 'responses'
        ? { type: 'input_file', filename: item.filename, file_data: dataUrl }
        : { type: 'file', file: { filename: item.filename, file_data: dataUrl } })
    }
  }

  const rawText = textChunks.join('\n').trim() || 'OK'
  const text = truncateUtf8(rawText, maxTextBytes)

  if (api === 'responses') {
    if (!mediaParts.length) {
      return { type: 'function_call_output', call_id: callId, output: text }
    }
    return {
      type: 'function_call_output',
      call_id: callId,
      output: [{ type: 'input_text', text }, ...mediaParts],
    }
  }

  if (!mediaParts.length) {
    return { role: 'tool', tool_call_id: callId, content: text }
  }
  return {
    role: 'tool',
    tool_call_id: callId,
    content: [{ type: 'text', text }, ...mediaParts],
  }
}

export function encodeMcpToolResult(rawResult, { maxTextBytes = 256 * 1024 } = {}) {
  const result = normalizeToolResult(rawResult)
  const content = []
  for (const item of result.content) {
    if (item.type === 'text') {
      content.push({ type: 'text', text: truncateUtf8(item.text, maxTextBytes) })
    } else if (item.type === 'json') {
      content.push({ type: 'text', text: truncateUtf8(JSON.stringify(item.value, null, 2), maxTextBytes) })
    } else if (item.type === 'image') {
      content.push({ type: 'image', mimeType: item.mimeType, data: item.data.toString('base64') })
    } else if (item.type === 'file') {
      content.push({
        type: 'resource',
        resource: {
          uri: 'file:///' + encodeURIComponent(item.filename),
          mimeType: item.mimeType,
          blob: item.data.toString('base64'),
        },
      })
    }
  }
  if (!content.length) content.push({ type: 'text', text: result.isError ? 'Tool execution failed.' : 'OK' })
  return { isError: result.isError, content }
}
