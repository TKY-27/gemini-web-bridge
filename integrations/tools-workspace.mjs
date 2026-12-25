// Workspace file, CLI, Python and app-launch tools for local tool calling.
// Shared helpers (policy fallback, ToolResult builders, process control, attachments) are
// exported for tools-plugin.mjs and tools-blender.mjs so every gateway module stays one file.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { accessSync, constants, createReadStream, lstatSync, realpathSync, statSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, extname, isAbsolute, join, matchesGlob, relative, resolve, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { validateToolArguments } from './schema.mjs'

const KiB = 1024
const MiB = 1024 * KiB
export const maxImageBytes = 4 * MiB
export const maxFileBytes = 8 * MiB
const maxTextOutput = 128 * KiB
const isWindows = process.platform === 'win32'

// ---------------------------------------------------------------------------
// ToolResult helpers

export class ToolError extends Error {
  constructor(message, hint, details) {
    super(message)
    this.hint = hint
    this.details = details
  }
}

export const textPart = text => ({ type: 'text', text })
export const jsonPart = value => ({ type: 'json', value })
export const success = (value, extra = []) => ({ isError: false, content: [jsonPart({ ok: true, ...value }), ...extra] })
export const failure = (error, hint, details) =>
  ({ isError: true, content: [jsonPart({ ok: false, error, ...(hint ? { hint } : {}), ...details })] })

// Validates arguments and turns every thrown error into an isError result the model can act on.
export function defineTool(def) {
  const run = def.execute
  return {
    ...def,
    async execute(args = {}, ctx = {}) {
      try {
        if (ctx?.signal?.aborted) throw new ToolError('Cancelled before start.')
        validateToolArguments(def.parameters, args)
        return await run(args ?? {}, ctx ?? {})
      } catch (error) {
        return failure(error?.message ?? String(error), error?.hint, error?.details)
      }
    },
  }
}

// ---------------------------------------------------------------------------
// Default policy: confinement to a workspace root and a sanitized child environment.

const strippedEnv = [/^GEMINI_WEB_/i, /^GWB_/i, /^OPENAI_API_KEY$/i, /^DYLD_/i, /^LD_/i, /^NODE_OPTIONS$/i, /^PYTHONPATH$/i]

export function sanitizeEnv(base, overrides = {}) {
  const env = { ...base, ...overrides }
  for (const key of Object.keys(env)) if (strippedEnv.some(pattern => pattern.test(key)) || env[key] == null) delete env[key]
  return env
}

function inside(base, path) {
  const rel = relative(base, path)
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))
}

// Resolves the deepest existing ancestor through realpath so symlinks cannot leave the root.
export function confinePath(base, inputPath) {
  if (typeof inputPath !== 'string' || inputPath === '' || inputPath.includes('\0')) {
    throw new ToolError('Expected a non-empty path.')
  }
  const target = resolve(base, inputPath)
  const rest = []
  let current = target
  for (;;) {
    try {
      const real = join(realpathSync(current), ...rest)
      if (!inside(base, real)) throw new ToolError('Path escapes the workspace: ' + inputPath, 'Use a path inside ' + base)
      return real
    } catch (error) {
      if (error instanceof ToolError) throw error
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
      if (lexists(current)) throw new ToolError('Path is a dangling symlink: ' + inputPath)
      const parent = dirname(current)
      if (parent === current) throw new ToolError('Path escapes the workspace: ' + inputPath)
      rest.unshift(basename(current))
      current = parent
    }
  }
}

function lexists(path) {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

export function createDefaultPolicy(root = process.cwd(), env = process.env) {
  const base = realpathSync(root)
  return {
    root: base,
    resolvePath: (inputPath, { write = false } = {}) => {
      void write // The default policy confines reads and writes alike.
      return confinePath(base, inputPath)
    },
    childEnv: (overrides = {}) => sanitizeEnv(env, overrides),
  }
}

export function policyResolver(root, env) {
  let fallback
  return ctx => ctx?.policy ?? (fallback ??= createDefaultPolicy(root, env))
}

// ---------------------------------------------------------------------------
// Files and attachments

const mimeTypes = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.svg': 'image/svg+xml', '.pdf': 'application/pdf', '.csv': 'text/csv', '.tsv': 'text/tab-separated-values',
  '.json': 'application/json', '.txt': 'text/plain', '.md': 'text/markdown', '.html': 'text/html',
  '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json', '.obj': 'model/obj', '.stl': 'model/stl',
  '.fbx': 'application/octet-stream', '.ply': 'application/octet-stream', '.usd': 'model/vnd.usd',
  '.usda': 'model/vnd.usda', '.usdc': 'model/vnd.usd', '.usdz': 'model/vnd.usdz+zip', '.blend': 'application/x-blender',
  '.zip': 'application/zip', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.mp4': 'video/mp4',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
}
const imageExtensions = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp'])
const documentExtensions = new Set(['.pdf', '.glb', '.csv', '.tsv', '.xlsx', '.docx', '.zip', '.usdz', '.blend', '.mp3', '.wav', '.mp4'])

export const mimeFor = path => mimeTypes[extname(path).toLowerCase()] ?? 'application/octet-stream'

export function detectImage(buffer) {
  const hex = buffer.toString('hex', 0, 12)
  if (hex.startsWith('89504e470d0a1a0a')) return 'image/png'
  if (hex.startsWith('ffd8ff')) return 'image/jpeg'
  if (hex.startsWith('474946383761') || hex.startsWith('474946383961')) return 'image/gif'
  if (hex.startsWith('52494646') && buffer.toString('latin1', 8, 12) === 'WEBP') return 'image/webp'
  return null
}

// Reads a regular file into an image part (by magic bytes) or a generic file part.
export async function attachFile(path, { label, displayPath = path } = {}) {
  const info = await stat(path)
  if (!info.isFile()) throw new ToolError('Not a regular file: ' + displayPath)
  if (info.size > maxFileBytes) throw new ToolError(`File is ${info.size} bytes; attachments are limited to ${maxFileBytes}.`)
  const data = await readFile(path)
  const image = detectImage(data)
  if (image && data.length <= maxImageBytes) return { type: 'image', mimeType: image, data, path, ...(label ? { label } : {}) }
  return { type: 'file', mimeType: mimeFor(path), filename: basename(path), data, path }
}

async function readHead(path, length = 8 * KiB) {
  const handle = await open(path, 'r')
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(length), 0, length, 0)
    return buffer.subarray(0, bytesRead)
  } finally {
    await handle.close()
  }
}

function looksLikeText(head) {
  if (head.includes(0)) return false
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(head, { stream: true })
    return true
  } catch {
    return false
  }
}

// Writes through a sibling temp file and rename so readers never see a partial file.
export async function atomicWrite(path, data, { mode } = {}) {
  const temp = join(dirname(path), `.${basename(path)}.gwb-${randomBytes(6).toString('hex')}.tmp`)
  try {
    await writeFile(temp, data, { flag: 'wx', ...(mode !== undefined ? { mode } : {}) })
    if (mode !== undefined) await chmod(temp, mode)
    await rename(temp, path)
  } catch (error) {
    await rm(temp, { force: true })
    throw error
  }
}

// ---------------------------------------------------------------------------
// Processes

export function whichSync(command, env = process.env) {
  if (command.includes('/') || (isWindows && command.includes('\\'))) return null
  const extensions = isWindows ? (env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean) : ['']
  for (const dir of (env.PATH ?? env.Path ?? '').split(delimiter)) {
    if (!dir) continue
    for (const ext of ['', ...extensions]) {
      const candidate = join(dir, command + ext)
      try {
        if (!statSync(candidate).isFile()) continue
        accessSync(candidate, constants.X_OK)
        return candidate
      } catch {}
    }
  }
  return null
}

export function killTree(child) {
  if (!child?.pid) return
  if (isWindows) {
    if (child.exitCode === null && child.signalCode === null) {
      spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore', windowsHide: true }).on('error', () => {})
    }
    return
  }
  // Always signal the detached process group (-pid), even if the direct child already exited,
  // because surviving grandchildren may still hold stdout/stderr pipes open.
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGKILL')
      } catch {}
    }
  }
}

// Keeps the tail of a stream and an absolute offset so incremental reads survive trimming.
function capture(max) {
  return {
    text: '',
    total: 0,
    push(chunk) {
      this.text += chunk
      this.total += chunk.length
      if (this.text.length > max) this.text = this.text.slice(-max)
    },
    get truncated() {
      return this.total > this.text.length
    },
    since(offset) {
      const start = this.total - this.text.length
      return { text: this.text.slice(Math.max(0, offset - start)), skipped: Math.max(0, start - offset) }
    },
  }
}

// Starts a child in its own process group; `done` resolves once it exits or fails to spawn.
export function startProcess(command, args, { cwd, env, shell = false, stdin = 'ignore', maxOutputBytes = MiB, signal, policy, readOnly = false } = {}) {
  const stdout = capture(maxOutputBytes)
  const stderr = capture(maxOutputBytes)
  const handle = { stdout, stderr, exitCode: null, signal: null, error: null, running: true, sandboxed: false }
  let child
  try {
    const wrapped = typeof policy?.wrapCommand === 'function'
      ? policy.wrapCommand(command, args, { cwd, env, shell, readOnly })
      : { command, args, env, shell, sandboxed: false }
    handle.sandboxed = Boolean(wrapped.sandboxed)
    child = spawn(wrapped.command, wrapped.args, {
      cwd, env: wrapped.env, shell: wrapped.shell, windowsHide: true, detached: !isWindows, stdio: [stdin, 'pipe', 'pipe'],
    })
  } catch (error) {
    handle.running = false
    handle.error = error
    handle.done = Promise.resolve(handle)
    return handle
  }
  handle.child = child
  child.stdout.setEncoding('utf8').on('data', chunk => stdout.push(chunk))
  child.stderr.setEncoding('utf8').on('data', chunk => stderr.push(chunk))
  child.stdin?.on('error', () => {})
  const onAbort = () => {
    handle.aborted = true
    killTree(child)
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  handle.done = new Promise(resolveDone => {
    const finish = () => {
      handle.running = false
      signal?.removeEventListener('abort', onAbort)
      resolveDone(handle)
    }
    // Only a failure to spawn counts as an error; later errors (e.g. kill races) are ignored.
    child.on('error', error => {
      if (child.pid) return
      handle.error = error
      finish()
    })
    child.on('close', (code, sig) => {
      if (!handle.error) {
        handle.exitCode = code
        handle.signal = sig
      }
      finish()
    })
  })
  if (signal?.aborted) onAbort()
  return handle
}

export async function runProcess(command, args, { timeoutMs = 60_000, input, ...options } = {}) {
  const handle = startProcess(command, args, { ...options, stdin: input === undefined ? 'ignore' : 'pipe' })
  if (input !== undefined) handle.child?.stdin.end(input)
  let pipeReleaseTimer
  const destroyPipes = () => {
    handle.child?.stdout?.destroy()
    handle.child?.stderr?.destroy()
    handle.child?.stdin?.destroy()
  }
  const timer = setTimeout(() => {
    handle.timedOut = true
    killTree(handle.child)
    pipeReleaseTimer = setTimeout(destroyPipes, 100)
    pipeReleaseTimer.unref?.()
  }, timeoutMs)
  const onAbortPipes = () => {
    pipeReleaseTimer = setTimeout(destroyPipes, 100)
    pipeReleaseTimer.unref?.()
  }
  options.signal?.addEventListener('abort', onAbortPipes, { once: true })
  try {
    await handle.done
  } finally {
    clearTimeout(timer)
    clearTimeout(pipeReleaseTimer)
    options.signal?.removeEventListener('abort', onAbortPipes)
  }
  return handle
}

export function processSummary(handle) {
  return {
    exitCode: handle.exitCode,
    ...(handle.signal ? { signal: handle.signal } : {}),
    ...(handle.timedOut ? { timedOut: true } : {}),
    ...(handle.aborted ? { cancelled: true } : {}),
    stdout: handle.stdout.text,
    stderr: handle.stderr.text,
    ...(handle.stdout.truncated || handle.stderr.truncated ? { truncated: true } : {}),
  }
}

export function spawnFailure(error, command) {
  if (error?.code === 'ENOENT') return new ToolError('Command not found: ' + command, 'Check the executable name or install it on PATH.')
  return new ToolError(`Could not start ${command}: ${error?.message ?? error}`)
}

const sleep = ms => new Promise(resolveSleep => setTimeout(resolveSleep, ms).unref?.())

// ---------------------------------------------------------------------------
// Tool factory

const pathParam = { type: 'string', minLength: 1, description: 'Path relative to the workspace root.' }

export function createWorkspaceTools({ root = process.cwd() } = {}) {
  const base = realpathSync(root)
  const policyOf = policyResolver(base)
  const processes = new Map()
  let pythonCommand
  const shown = path => (inside(base, path) ? relative(base, path) || '.' : path)

  const listDir = defineTool({
    name: 'fs_list_dir',
    category: 'workspace',
    description: 'List entries (name, type, size) of a workspace directory.',
    parameters: {
      type: 'object',
      properties: { path: { ...pathParam, default: '.' }, max_entries: { type: 'integer', minimum: 1, maximum: 1000, default: 200 } },
      additionalProperties: false,
    },
    readOnly: true,
    destructive: false,
    gate: 'fs_read',
    describeCall: args => 'List ' + (args.path ?? '.'),
    async execute({ path = '.', max_entries: max = 200 }, ctx) {
      const dir = policyOf(ctx).resolvePath(path)
      const names = (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))
      const entries = []
      for (const entry of names.slice(0, max)) {
        const type = entry.isSymbolicLink() ? 'symlink' : entry.isDirectory() ? 'dir' : entry.isFile() ? 'file' : 'other'
        let size
        if (type === 'file') size = (await stat(join(dir, entry.name)).catch(() => null))?.size
        entries.push({ name: entry.name, type, ...(size !== undefined ? { size } : {}) })
      }
      return success({ path: shown(dir), entries, total: names.length, truncated: names.length > max })
    },
  })

  const readFileTool = defineTool({
    name: 'fs_read_file',
    category: 'workspace',
    description: 'Read a workspace file. Text returns numbered lines (optionally a 1-indexed start_line/end_line range); ' +
      'images (PNG, JPEG, GIF, WebP) and documents such as PDF, GLB or CSV are attached for viewing.',
    parameters: {
      type: 'object',
      properties: {
        path: pathParam,
        start_line: { type: 'integer', minimum: 1 },
        end_line: { type: 'integer', minimum: 1 },
      },
      required: ['path'],
      additionalProperties: false,
    },
    readOnly: true,
    destructive: false,
    gate: 'fs_read',
    describeCall: args => 'Read ' + args.path,
    async execute({ path, start_line: start, end_line: end }, ctx) {
      const file = policyOf(ctx).resolvePath(path)
      const info = await stat(file)
      if (info.isDirectory()) throw new ToolError('Path is a directory: ' + path, 'Use fs_list_dir for directories.')
      if (!info.isFile()) throw new ToolError('Not a regular file: ' + path)
      const head = await readHead(file)
      const ext = extname(file).toLowerCase()
      const ranged = start !== undefined || end !== undefined
      const text = looksLikeText(head)
      if (!ranged && imageExtensions.has(ext) && detectImage(head)) {
        if (info.size > maxImageBytes) throw new ToolError(`Image is ${info.size} bytes; the limit is ${maxImageBytes}.`)
        const part = await attachFile(file, { displayPath: path })
        return success({ path: shown(file), kind: 'image', mimeType: part.mimeType, size: info.size }, [part])
      }
      if (!text || (!ranged && documentExtensions.has(ext))) {
        if (info.size > maxFileBytes) {
          throw new ToolError(`File is ${info.size} bytes; attachments are limited to ${maxFileBytes}.`)
        }
        const data = await readFile(file)
        const part = { type: 'file', mimeType: mimeFor(file), filename: basename(file), data, path: file }
        return success({ path: shown(file), kind: 'file', mimeType: part.mimeType, size: info.size }, [part])
      }
      if (start !== undefined && end !== undefined && end < start) throw new ToolError('end_line must be >= start_line.')
      const first = start ?? 1
      const last = end ?? Infinity
      const lines = []
      let total = 0
      let bytes = 0
      let shownLast = first - 1
      let truncated = false
      const reader = createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity })
      for await (const line of reader) {
        total++
        if (total < first || total > last || truncated) continue
        const entry = `${total}\t${line}`
        if (bytes + entry.length + 1 > maxTextOutput) {
          truncated = true
          continue
        }
        lines.push(entry)
        bytes += entry.length + 1
        shownLast = total
      }
      const meta = { path: shown(file), kind: 'text', size: info.size, total_lines: total, start_line: first, end_line: shownLast }
      if (truncated) {
        Object.assign(meta, { truncated: true, hint: `Output capped at ${maxTextOutput} bytes; continue with start_line ${shownLast + 1}.` })
      }
      return success(meta, [textPart(lines.join('\n'))])
    },
  })

  const writeFileTool = defineTool({
    name: 'fs_write_file',
    category: 'workspace',
    description: 'Create or replace a workspace file atomically. Parent directories are created inside the workspace.',
    parameters: {
      type: 'object',
      properties: {
        path: pathParam,
        content: { type: 'string', maxLength: 16 * MiB },
        encoding: { enum: ['utf8', 'base64'], default: 'utf8' },
        overwrite: { type: 'boolean', default: true },
      },
      required: ['path', 'content'],
      additionalProperties: false,
    },
    readOnly: false,
    destructive: true,
    gate: 'fs_write',
    describeCall: args => 'Write ' + args.path,
    async execute({ path, content, encoding = 'utf8', overwrite = true }, ctx) {
      const file = policyOf(ctx).resolvePath(path, { write: true })
      const existing = await stat(file).catch(() => null)
      if (existing?.isDirectory()) throw new ToolError('Path is a directory: ' + path)
      if (existing && !overwrite) throw new ToolError('File already exists: ' + path, 'Pass overwrite: true to replace it.')
      await mkdir(dirname(file), { recursive: true })
      const data = Buffer.from(content, encoding)
      await atomicWrite(file, data, { mode: existing ? existing.mode & 0o7777 : undefined })
      return success({ path: shown(file), bytes: data.length, created: !existing })
    },
  })

  const editFileTool = defineTool({
    name: 'fs_edit_file',
    category: 'workspace',
    description: 'Replace old_string with new_string in a workspace file. old_string must match once unless replace_all is set; ' +
      'line-ending and trailing-whitespace differences are tolerated.',
    parameters: {
      type: 'object',
      properties: {
        path: pathParam,
        old_string: { type: 'string', minLength: 1 },
        new_string: { type: 'string' },
        replace_all: { type: 'boolean', default: false },
      },
      required: ['path', 'old_string', 'new_string'],
      additionalProperties: false,
    },
    readOnly: false,
    destructive: true,
    gate: 'fs_write',
    describeCall: args => 'Edit ' + args.path,
    async execute({ path, old_string: oldText, new_string: newText, replace_all: all = false }, ctx) {
      const file = policyOf(ctx).resolvePath(path, { write: true })
      const info = await stat(file)
      if (!info.isFile()) throw new ToolError('Not a regular file: ' + path)
      const source = await readFile(file, 'utf8')
      let matches = findAll(source, oldText).map(index => [index, index + oldText.length])
      let replacement = newText
      let normalized = false
      if (matches.length === 0) {
        matches = findNormalized(source, oldText)
        normalized = matches.length > 0
        if (normalized && source.includes('\r\n')) replacement = newText.replace(/\r?\n/g, '\r\n')
      }
      if (matches.length === 0) throw missHint(source, oldText, path)
      if (matches.length > 1 && !all) {
        const lines = matches.slice(0, 10).map(([index]) => lineOf(source, index))
        throw new ToolError(`old_string matches ${matches.length} times (lines ${lines.join(', ')}).`,
          'Add surrounding context to make it unique, or pass replace_all: true.')
      }
      let output = ''
      let cursor = 0
      for (const [from, to] of matches) {
        output += source.slice(cursor, from) + replacement
        cursor = to
      }
      output += source.slice(cursor)
      await atomicWrite(file, output, { mode: info.mode & 0o7777 })
      return success({ path: shown(file), replacements: matches.length, line: lineOf(source, matches[0][0]), normalized })
    },
  })

  const searchTool = defineTool({
    name: 'fs_search',
    category: 'workspace',
    description: 'Find workspace files by glob (pattern, e.g. "**/*.mjs") and/or lines containing a literal query. ' +
      'Skips .git, node_modules and binary files; returns at most 50 matches.',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', minLength: 1, maxLength: 512 },
        query: { type: 'string', minLength: 1, maxLength: 1024 },
        path: { ...pathParam, default: '.' },
        case_sensitive: { type: 'boolean', default: false },
        max_results: { type: 'integer', minimum: 1, maximum: 50, default: 50 },
      },
      anyOf: [{ required: ['pattern'] }, { required: ['query'] }],
      additionalProperties: false,
    },
    readOnly: true,
    destructive: false,
    gate: 'fs_read',
    describeCall: args => 'Search ' + [args.pattern, args.query].filter(Boolean).join(' / '),
    async execute({ pattern, query, path = '.', case_sensitive: exact = false, max_results: max = 50 }, ctx) {
      const start = policyOf(ctx).resolvePath(path)
      const needle = query && (exact ? query : query.toLowerCase())
      const results = []
      let scanned = 0
      let limited = false
      const queue = [start]
      while (queue.length && results.length < max) {
        const dir = queue.shift()
        const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
        entries.sort((a, b) => a.name.localeCompare(b.name))
        for (const entry of entries) {
          if (results.length >= max) break
          const full = join(dir, entry.name)
          if (entry.isDirectory()) {
            if (entry.name !== '.git' && entry.name !== 'node_modules') queue.push(full)
            continue
          }
          if (!entry.isFile()) continue
          const rel = relative(start, full).split(sep).join('/')
          if (pattern && !matchesGlob(pattern.includes('/') ? rel : entry.name, pattern)) continue
          if (!needle) {
            results.push({ file: shown(full) })
            continue
          }
          if (++scanned > 20_000) {
            limited = true
            break
          }
          const info = await stat(full).catch(() => null)
          if (!info || info.size > 2 * MiB) continue
          const data = await readFile(full).catch(() => null)
          if (!data || !looksLikeText(data.subarray(0, 8 * KiB))) continue
          const lines = data.toString('utf8').split(/\r?\n/)
          for (let i = 0; i < lines.length && results.length < max; i++) {
            if ((exact ? lines[i] : lines[i].toLowerCase()).includes(needle)) {
              results.push({ file: shown(full), line: i + 1, text: lines[i].trim().slice(0, 240) })
            }
          }
        }
        if (limited) break
      }
      return success({ matches: results, truncated: results.length >= max || limited })
    },
  })

  const commandProperties = {
    command: { type: 'string', minLength: 1, description: 'Executable to run without a shell (preferred).' },
    args: { type: 'array', items: { type: 'string' }, maxItems: 512, default: [] },
    shell_command: { type: 'string', minLength: 1, maxLength: 32 * KiB, description: 'Shell command line, only when shell syntax is required.' },
    cwd: { ...pathParam, default: '.' },
    stdin: { type: 'string', maxLength: MiB },
    wait_ms: { type: 'integer', minimum: 0, maximum: 600_000, default: 30_000 },
    background: { type: 'boolean', default: false, description: 'Keep running after wait_ms and return a process_id.' },
  }

  const cliExec = defineTool({
    name: 'cli_exec',
    category: 'cli',
    description: 'Run a local command in the workspace. Returns exitCode/stdout/stderr if it finishes within wait_ms; ' +
      'with background: true a still-running process is kept and a process_id is returned for cli_status and cli_input.',
    parameters: {
      type: 'object',
      properties: commandProperties,
      oneOf: [{ required: ['command'] }, { required: ['shell_command'] }],
      additionalProperties: false,
    },
    readOnly: false,
    destructive: false,
    gate: 'cli_exec',
    describeCall: args => args.shell_command ?? [args.command, ...(args.args ?? [])].join(' '),
    async execute({ command, args = [], shell_command: line, cwd = '.', stdin, wait_ms: wait = 30_000, background = false }, ctx) {
      const policy = policyOf(ctx)
      const dir = policy.resolvePath(cwd)
      const keep = background || stdin !== undefined
      const handle = startProcess(line ?? command, line ? [] : args, {
        cwd: dir, env: policy.childEnv(), shell: Boolean(line), stdin: keep ? 'pipe' : 'ignore', signal: background ? undefined : ctx.signal,
        policy, readOnly: policy.mode === 'read-only',
      })
      if (handle.error) throw spawnFailure(handle.error, line ?? command)
      if (stdin !== undefined) {
        handle.child.stdin.write(stdin)
        if (!background) handle.child.stdin.end()
      }
      const finished = await Promise.race([handle.done.then(() => true), sleep(wait).then(() => false)])
      if (handle.error) throw spawnFailure(handle.error, line ?? command)
      if (finished) {
        const ok = handle.exitCode === 0
        return { isError: !ok, content: [jsonPart({ ok, ...processSummary(handle), ...(ok || handle.aborted ? {} : { hint: 'The command failed; see stderr.' }) })] }
      }
      if (!background) {
        handle.timedOut = true
        killTree(handle.child)
        await handle.done
        return failure(`Command still running after ${wait} ms and was stopped.`,
          'Increase wait_ms, or pass background: true to keep it running.', processSummary(handle))
      }
      const id = 'p' + randomBytes(4).toString('hex')
      handle.read = { stdout: handle.stdout.total, stderr: handle.stderr.total }
      handle.command = line ?? [command, ...args].join(' ')
      processes.set(id, handle)
      return success({ process_id: id, running: true, pid: handle.child.pid, stdout: handle.stdout.text, stderr: handle.stderr.text })
    },
  })

  const background = id => {
    const handle = processes.get(id)
    if (!handle) throw new ToolError('Unknown process_id: ' + id, 'Use the process_id returned by cli_exec with background: true.')
    return handle
  }
  const report = handle => {
    const out = handle.stdout.since(handle.read.stdout)
    const err = handle.stderr.since(handle.read.stderr)
    handle.read = { stdout: handle.stdout.total, stderr: handle.stderr.total }
    return {
      running: handle.running,
      exitCode: handle.exitCode,
      ...(handle.signal ? { signal: handle.signal } : {}),
      stdout: out.text,
      stderr: err.text,
      ...(out.skipped || err.skipped ? { skipped_chars: out.skipped + err.skipped } : {}),
    }
  }

  const cliStatus = defineTool({
    name: 'cli_status',
    category: 'cli',
    description: 'Report a background process: running state, exit code, and output produced since the last check. ' +
      'Omit process_id to list processes.',
    parameters: {
      type: 'object',
      properties: { process_id: { type: 'string' }, wait_ms: { type: 'integer', minimum: 0, maximum: 60_000, default: 0 } },
      additionalProperties: false,
    },
    readOnly: true,
    destructive: false,
    gate: 'fs_read',
    async execute({ process_id: id, wait_ms: wait = 0 }) {
      if (!id) {
        return success({ processes: [...processes].map(([key, h]) => ({ process_id: key, command: h.command, running: h.running, exitCode: h.exitCode })) })
      }
      const handle = background(id)
      if (wait && handle.running) await Promise.race([handle.done, sleep(wait)])
      return success({ process_id: id, ...report(handle) })
    },
  })

  const cliInput = defineTool({
    name: 'cli_input',
    category: 'cli',
    description: 'Send stdin text to a background process, close its stdin, or terminate it.',
    parameters: {
      type: 'object',
      properties: {
        process_id: { type: 'string' },
        input: { type: 'string', maxLength: MiB },
        close_stdin: { type: 'boolean', default: false },
        terminate: { type: 'boolean', default: false },
        wait_ms: { type: 'integer', minimum: 0, maximum: 60_000, default: 200 },
      },
      required: ['process_id'],
      additionalProperties: false,
    },
    readOnly: false,
    destructive: false,
    gate: 'cli_exec',
    describeCall: args => (args.terminate ? 'Terminate ' : 'Send input to ') + args.process_id,
    async execute({ process_id: id, input, close_stdin: close = false, terminate = false, wait_ms: wait = 200 }) {
      const handle = background(id)
      if (terminate) {
        killTree(handle.child)
        await Promise.race([handle.done, sleep(5000)])
      } else {
        if (!handle.running) throw new ToolError('Process has exited.', 'Use cli_status to read its final output.', report(handle))
        if (input !== undefined) handle.child.stdin.write(input)
        if (close) handle.child.stdin.end()
        if (wait) await Promise.race([handle.done, sleep(wait)])
      }
      const value = { process_id: id, ...report(handle) }
      if (!handle.running) processes.delete(id)
      return success(value)
    },
  })

  const findPython = async env => {
    if (pythonCommand) return pythonCommand
    const candidates = isWindows ? [['python'], ['py', '-3']] : [['python3']]
    for (const candidate of candidates) {
      const probe = await runProcess(candidate[0], [...candidate.slice(1), '--version'], { env, timeoutMs: 10_000 })
      if (!probe.error && probe.exitCode === 0 && /Python 3/.test(probe.stdout.text + probe.stderr.text)) return (pythonCommand = candidate)
    }
    throw new ToolError('Python 3 was not found.', isWindows ? 'Install Python 3 so python or py -3 is on PATH.' : 'Install python3 on PATH.')
  }

  const pythonExec = defineTool({
    name: 'python_exec',
    category: 'cli',
    description: 'Run self-contained Python 3 code with the workspace as working directory. ' +
      'List generated files (charts, images, CSVs) in return_files to attach them to the result.',
    parameters: {
      type: 'object',
      properties: {
        code: { type: 'string', minLength: 1, maxLength: MiB },
        timeout_ms: { type: 'integer', minimum: 1000, maximum: 600_000, default: 60_000 },
        return_files: { type: 'array', items: { type: 'string', minLength: 1 }, maxItems: 16, default: [] },
      },
      required: ['code'],
      additionalProperties: false,
    },
    readOnly: false,
    destructive: false,
    gate: 'python_exec',
    describeCall: args => 'Run Python (' + args.code.split('\n').length + ' lines)',
    async execute({ code, timeout_ms: timeoutMs = 60_000, return_files: files = [] }, ctx) {
      const policy = policyOf(ctx)
      const env = policy.childEnv({ PYTHONUNBUFFERED: '1', PYTHONDONTWRITEBYTECODE: '1' })
      for (const file of files) policy.resolvePath(file, { write: true }) // Reject escapes before running.
      const python = await findPython(env)
      const scratchBase = policy.scratchDir ?? tmpdir()
      const dir = await mkdtemp(join(scratchBase, 'gwb-python-'))
      try {
        const script = join(dir, 'main.py')
        await writeFile(script, code)
        const handle = await runProcess(python[0], [...python.slice(1), script], {
          cwd: policy.root ?? base, env, timeoutMs, signal: ctx.signal, policy, readOnly: policy.mode === 'read-only',
        })
        if (handle.error) throw spawnFailure(handle.error, python.join(' '))
        const attachments = []
        const missing = []
        for (const file of files) {
          try {
            // Resolved again after the run: the script may have replaced the path with a symlink.
            attachments.push(await attachFile(policy.resolvePath(file), { label: file, displayPath: file }))
          } catch (error) {
            missing.push({ file, error: error.message })
          }
        }
        const value = { ...processSummary(handle), attached: attachments.map(part => shown(part.path)), ...(missing.length ? { missing } : {}) }
        const ok = handle.exitCode === 0
        return { isError: !ok, content: [jsonPart({ ok, ...value, ...(ok ? {} : { hint: 'Fix the Python error shown in stderr and retry.' }) }), ...attachments] }
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    },
  })

  const appLaunch = defineTool({
    name: 'app_launch',
    category: 'cli',
    description: 'Launch a desktop application and/or open a workspace file in it (or in its default application).',
    parameters: {
      type: 'object',
      properties: {
        app: { type: 'string', minLength: 1, maxLength: 256, description: 'Application name or executable, e.g. "Preview" or "blender".' },
        path: pathParam,
      },
      anyOf: [{ required: ['app'] }, { required: ['path'] }],
      additionalProperties: false,
    },
    readOnly: false,
    destructive: false,
    gate: 'app_launch',
    describeCall: args => 'Open ' + [args.app, args.path].filter(Boolean).join(' with '),
    async execute({ app, path }, ctx) {
      const policy = policyOf(ctx)
      if (app && (app.startsWith('-') || /[\0\r\n]/.test(app))) throw new ToolError('Invalid application name: ' + app)
      const target = path === undefined ? undefined : policy.resolvePath(path)
      if (target !== undefined) await stat(target)
      const [command, args, env] = launcher(app, target, policy.childEnv())
      const handle = startProcess(command, args, { env, cwd: policy.root ?? base })
      handle.child?.unref()
      const settled = await Promise.race([handle.done.then(() => true), sleep(1500).then(() => false)])
      if (handle.error) throw spawnFailure(handle.error, command)
      if (settled && handle.exitCode !== 0) {
        return failure(`Launcher exited with code ${handle.exitCode}.`, 'Check the application name.', processSummary(handle))
      }
      return success({ launched: app ?? 'default application', ...(target ? { path: shown(target) } : {}) })
    },
  })

  return {
    tools: [listDir, readFileTool, writeFileTool, editFileTool, searchTool, cliExec, cliStatus, cliInput, pythonExec, appLaunch],
    async close() {
      const pending = [...processes.values()]
      processes.clear()
      for (const handle of pending) killTree(handle.child)
      await Promise.all(pending.map(handle => Promise.race([handle.done, sleep(5000)])))
    },
  }
}

// Launch arguments never pass through a shell; Windows reads values from the environment.
function launcher(app, target, env) {
  if (process.platform === 'darwin') return ['open', [...(app ? ['-a', app] : []), ...(target ? [target] : [])], env]
  if (isWindows) {
    if (!app) return ['explorer.exe', [target], env]
    const script = '$a = @{ FilePath = $env:LAUNCH_APP }; if ($env:LAUNCH_TARGET) { $a.ArgumentList = \'"\' + $env:LAUNCH_TARGET + \'"\' }; Start-Process @a'
    const encoded = Buffer.from(script, 'utf16le').toString('base64')
    return ['powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { ...env, LAUNCH_APP: app, LAUNCH_TARGET: target ?? '' }]
  }
  return app ? [app, target ? [target] : [], env] : ['xdg-open', [target], env]
}

function findAll(source, needle) {
  const found = []
  for (let index = source.indexOf(needle); index !== -1; index = source.indexOf(needle, index + needle.length)) found.push(index)
  return found
}

// Normalizes CRLF and trailing line whitespace, keeping a map back to original offsets.
function normalize(text) {
  let out = ''
  const map = []
  let pending = ''
  let pendingMap = []
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (char === '\r' && text[i + 1] === '\n') continue
    if (char === ' ' || char === '\t') {
      pending += char
      pendingMap.push(i)
      continue
    }
    if (char !== '\n') {
      out += pending
      map.push(...pendingMap)
    }
    pending = ''
    pendingMap = []
    out += char
    map.push(i)
  }
  return { text: out, map }
}

function findNormalized(source, oldText) {
  const file = normalize(source)
  const needle = normalize(oldText).text
  if (!needle) return []
  return findAll(file.text, needle).map(index => [file.map[index], file.map[index + needle.length - 1] + 1])
}

const lineOf = (source, index) => source.slice(0, index).split('\n').length

function missHint(source, oldText, path) {
  const first = oldText.split(/\r?\n/).map(line => line.trim()).find(Boolean) ?? ''
  const lines = source.split(/\r?\n/)
  let best = { score: 0 }
  for (const [index, line] of lines.entries()) {
    const text = line.trim()
    let score = 0
    if (first && text.includes(first)) score = first.length + 1
    else while (score < text.length && score < first.length && text[score] === first[score]) score++
    if (score > best.score) best = { score, line: index + 1, text: line.slice(0, 240) }
  }
  const near = best.score >= 3 ? { nearest_line: best.line, nearest_text: best.text } : {}
  return new ToolError('old_string was not found in ' + path + '.',
    near.nearest_line ? `Closest match is line ${near.nearest_line}; re-read that range with fs_read_file and copy the text exactly.`
      : 'Re-read the file with fs_read_file and copy the text exactly.', near)
}
