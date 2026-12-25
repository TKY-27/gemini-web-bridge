// Declarative custom CLI tools from JSON manifests.
// User manifests live in ~/.gemini-web-bridge/tools; workspace manifests in <root>/.gwb/tools load
// only after their content (and any workspace-local binary) is approved in trust.json, direnv style.
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { mkdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import {
  ToolError, atomicWrite, attachFile, confinePath, defineTool, jsonPart, policyResolver, processSummary, runProcess,
  spawnFailure, whichSync,
} from './tools-workspace.mjs'

const configDir = join(homedir(), '.gemini-web-bridge')
const defaultUserToolsDir = join(configDir, 'tools')
const defaultTrustFile = join(configDir, 'trust.json')
const namePattern = /^[a-z][a-z0-9_]{0,47}$/
const paramPattern = /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/
const wholeTemplate = /^\{\{([a-zA-Z_][a-zA-Z0-9_]*)(\.\.\.)?\}\}$/
const embeddedTemplate = /\{\{([a-zA-Z_][a-zA-Z0-9_]*)\}\}/g
const manifestKeys = new Set([
  'name', 'description', 'command', 'args', 'parameters', 'paths', 'returns', 'readOnly', 'timeoutMs', 'maxOutputBytes',
  'allowLeadingDash',
])
const posix = process.platform !== 'win32'

const sha256 = data => createHash('sha256').update(data).digest('hex')
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

// ---------------------------------------------------------------------------
// Manifest validation

export function parseManifest(source) {
  const manifest = typeof source === 'string' ? JSON.parse(source) : source
  if (!isObject(manifest)) throw new Error('Manifest must be a JSON object.')
  const unknown = Object.keys(manifest).filter(key => !manifestKeys.has(key))
  if (unknown.length) throw new Error('Unknown manifest field: ' + unknown.join(', '))
  const { name, description, command } = manifest
  if (typeof name !== 'string' || !namePattern.test(name)) throw new Error('name must match ^[a-z][a-z0-9_]{0,47}$.')
  if (typeof description !== 'string' || !description.trim() || description.length > 2048) {
    throw new Error('description must be a non-empty string up to 2048 characters.')
  }
  if (typeof command !== 'string' || !command || command.includes('\0')) throw new Error('command must be a non-empty string.')
  if (/\.(bat|cmd)$/i.test(command)) {
    throw new Error('Batch files (.bat/.cmd) cannot run without a shell. Point command at an .exe (or a script interpreter) instead.')
  }
  const parameters = manifest.parameters ?? { type: 'object', properties: {} }
  if (!isObject(parameters) || parameters.type !== 'object') throw new Error('parameters must be a JSON Schema with type "object".')
  const properties = isObject(parameters.properties) ? parameters.properties : {}
  const known = name => Object.hasOwn(properties, name)
  const args = manifest.args ?? []
  checkArgs(args, known, 0)
  const paths = manifest.paths ?? {}
  if (!isObject(paths)) throw new Error('paths must be an object.')
  for (const [param, mode] of Object.entries(paths)) {
    if (!known(param)) throw new Error(`paths.${param} is not a declared parameter.`)
    if (mode !== 'read' && mode !== 'write') throw new Error(`paths.${param} must be "read" or "write".`)
  }
  const returns = manifest.returns ?? {}
  if (!isObject(returns) || Object.keys(returns).some(key => key !== 'files' && key !== 'image')) {
    throw new Error('returns may contain only files and image.')
  }
  const files = returns.files ?? []
  if (!Array.isArray(files) || files.some(file => typeof file !== 'string' || !file) || files.length > 16) {
    throw new Error('returns.files must be up to 16 path templates.')
  }
  for (const file of files) templateParams(file, known, false)
  if (returns.image !== undefined && typeof returns.image !== 'boolean') throw new Error('returns.image must be a boolean.')
  const allowLeadingDash = manifest.allowLeadingDash ?? []
  if (!Array.isArray(allowLeadingDash) || allowLeadingDash.some(param => !known(param))) {
    throw new Error('allowLeadingDash must list declared parameters.')
  }
  const integer = (key, fallback, max) => {
    const value = manifest[key] ?? fallback
    if (!Number.isInteger(value) || value < 1 || value > max) throw new Error(`${key} must be an integer from 1 to ${max}.`)
    return value
  }
  if (manifest.readOnly !== undefined && typeof manifest.readOnly !== 'boolean') throw new Error('readOnly must be a boolean.')
  return {
    name, description, command, args, parameters, paths, allowLeadingDash,
    returns: { files, image: returns.image === true },
    readOnly: manifest.readOnly === true,
    timeoutMs: integer('timeoutMs', 60_000, 600_000),
    maxOutputBytes: integer('maxOutputBytes', 1024 * 1024, 16 * 1024 * 1024),
  }
}

function checkArgs(list, known, depth) {
  if (!Array.isArray(list) || list.length > 256) throw new Error('args must be an array of up to 256 items.')
  if (depth > 4) throw new Error('Conditional args nest too deeply.')
  for (const item of list) {
    if (typeof item === 'string') {
      templateParams(item, known, true)
      continue
    }
    if (!isObject(item) || typeof item.if !== 'string' || Object.keys(item).some(key => key !== 'if' && key !== 'args')) {
      throw new Error('Each arg must be a string or {"if": "param", "args": [...]}.')
    }
    if (!known(item.if)) throw new Error(`Conditional "${item.if}" is not a declared parameter.`)
    checkArgs(item.args, known, depth + 1)
  }
}

function templateParams(text, known, spreadAllowed) {
  const whole = text.match(wholeTemplate)
  const names = whole ? [whole[1]] : [...text.matchAll(embeddedTemplate)].map(match => match[1])
  if (whole?.[2] && !spreadAllowed) throw new Error(`"${text}": spread templates are only allowed in args.`)
  if (!whole && text.includes('...}}')) throw new Error(`"${text}": a spread template must be the whole argument.`)
  for (const name of names) if (!paramPattern.test(name) || !known(name)) throw new Error(`Template {{${name}}} is not a declared parameter.`)
}

// ---------------------------------------------------------------------------
// Argument expansion

const truthy = value => value !== undefined && value !== null && value !== false && value !== '' && !(Array.isArray(value) && !value.length)

function scalar(name, value) {
  if (typeof value === 'string') {
    if (value.includes('\0')) throw new ToolError(`Parameter ${name} contains a NUL character.`)
    return value
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  throw new ToolError(`Parameter ${name} must be a string, number or boolean here.`)
}

function expander(manifest, values, policy) {
  const allowDash = new Set(manifest.allowLeadingDash)
  const convert = (name, value) => {
    const text = scalar(name, value)
    const mode = manifest.paths[name]
    return mode ? policy.resolvePath(text, { write: mode === 'write' }) : text
  }
  const guard = (name, text) => {
    if (text.startsWith('-') && !allowDash.has(name)) {
      throw new ToolError(`Value for ${name} starts with "-" and could be read as an option.`,
        'Pass a value that does not begin with "-" (for files, prefix with ./).')
    }
    return text
  }
  const one = template => {
    const whole = template.match(wholeTemplate)
    if (whole) {
      const [, name, spread] = whole
      const value = values[name]
      if (value === undefined || value === null) return []
      if (spread) {
        if (!Array.isArray(value)) throw new ToolError(`Parameter ${name} must be an array for {{${name}...}}.`)
        return value.map(item => guard(name, convert(name, item)))
      }
      return [guard(name, convert(name, value))]
    }
    let missing = false
    let first
    const text = template.replace(embeddedTemplate, (_, name) => {
      if (values[name] === undefined || values[name] === null) missing = true
      first ??= name
      return missing ? '' : convert(name, values[name])
    })
    if (missing) return []
    // A template that does not start with a literal "-" must not gain one from a value.
    return [template.startsWith('{{') ? guard(first, text) : text]
  }
  const expand = list => list.flatMap(item => (typeof item === 'string' ? one(item) : truthy(values[item.if]) ? expand(item.args) : []))
  return { expand, one }
}

// ---------------------------------------------------------------------------
// Command resolution and trust

function resolveCommand(command, baseDir, workspace, env) {
  let path = command
  if (!isAbsolute(command) && /[\\/]/.test(command)) {
    path = workspace ? confinePath(workspace, command) : resolve(baseDir, command)
  } else if (!isAbsolute(command)) {
    path = whichSync(command, env) ?? command
  }
  if (/\.(bat|cmd)$/i.test(path)) {
    throw new Error('Batch files (.bat/.cmd) cannot run without a shell. Point command at an .exe instead.')
  }
  return path
}

// Returns { path, sha256 } when the command is a file inside the workspace.
function localBinary(path, workspace) {
  if (!workspace || !isAbsolute(path)) return null
  let real
  try {
    real = realpathSync(path)
  } catch {
    return null
  }
  const rel = relative(workspace, real)
  if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) return null
  return { path: real, sha256: sha256(readFileSync(real)) }
}

function readTrust(trustFile, warnings) {
  let info
  try {
    info = statSync(trustFile)
  } catch {
    return { version: 1, workspaces: {} }
  }
  if (posix && info.mode & 0o022) {
    warnings.push(`Ignoring ${trustFile}: it is group or world writable (chmod 600 it).`)
    return { version: 1, workspaces: {} }
  }
  try {
    const data = JSON.parse(readFileSync(trustFile, 'utf8'))
    if (isObject(data) && isObject(data.workspaces)) return data
  } catch {}
  warnings.push(`Ignoring unreadable trust file ${trustFile}.`)
  return { version: 1, workspaces: {} }
}

async function writeTrust(trustFile, data) {
  await mkdir(dirname(trustFile), { recursive: true, mode: 0o700 })
  await atomicWrite(trustFile, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 })
}

function manifestFiles(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith('.json'))
      .map(entry => entry.name)
      .sort()
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
}

// Reads and validates one workspace manifest, returning everything trust decisions need.
function inspectWorkspaceManifest(workspace, dir, file, env) {
  const raw = readFileSync(join(dir, file))
  const manifestHash = sha256(raw)
  const manifest = parseManifest(raw.toString('utf8'))
  const command = resolveCommand(manifest.command, workspace, workspace, env)
  return { file, manifest, manifestHash, command, binary: localBinary(command, workspace) }
}

const workspaceDir = workspace => join(workspace, '.gwb', 'tools')

export async function trustWorkspaceTools({ root = process.cwd(), trustFile = defaultTrustFile, env = process.env } = {}) {
  const workspace = realpathSync(root)
  const dir = workspaceDir(workspace)
  const warnings = []
  const trust = readTrust(trustFile, warnings)
  const entries = {}
  const trusted = []
  const rejected = []
  for (const file of manifestFiles(dir)) {
    try {
      const { manifestHash, binary } = inspectWorkspaceManifest(workspace, dir, file, env)
      entries[file] = { sha256: manifestHash, ...(binary ? { binary } : {}) }
      trusted.push({ file, manifestHash })
    } catch (error) {
      rejected.push({ file, reason: error.message })
    }
  }
  trust.version = 1
  trust.workspaces[workspace] = entries
  await writeTrust(trustFile, trust)
  return { trusted, rejected, warnings }
}

function trustMatches(record, info) {
  if (!record || record.sha256 !== info.manifestHash) return false
  if (!info.binary) return !record.binary
  return record.binary?.path === info.binary.path && record.binary?.sha256 === info.binary.sha256
}

// ---------------------------------------------------------------------------
// Loading

export async function loadCustomTools({
  root = process.cwd(), userToolsDir = defaultUserToolsDir, trustFile = defaultTrustFile, reservedNames = new Set(),
  interactiveApprove = null, env = process.env,
} = {}) {
  const workspace = realpathSync(root)
  const policyOf = policyResolver(workspace, env)
  const tools = []
  const skipped = []
  const warnings = []
  const names = new Set(reservedNames)
  const accept = (file, manifest, command, binary) => {
    if (names.has(manifest.name)) {
      skipped.push({ file, reason: `Tool name ${manifest.name} is already in use.` })
      return
    }
    names.add(manifest.name)
    tools.push(toolFromManifest(manifest, command, binary, workspace, policyOf))
  }

  const userFiles = manifestFiles(userToolsDir)
  const unsafe = dirMode => posix && dirMode & 0o022
  if (userFiles.length && unsafe(statSync(userToolsDir).mode)) {
    warnings.push(`Refusing to load ${userToolsDir}: it is group or world writable (chmod 700 it).`)
    for (const file of userFiles) skipped.push({ file: join(userToolsDir, file), reason: 'Directory is group or world writable.' })
  } else {
    for (const file of userFiles) {
      const path = join(userToolsDir, file)
      let raw
      try {
        if (unsafe(statSync(path).mode)) throw new Error('Manifest is group or world writable.')
        raw = readFileSync(path)
        const manifest = parseManifest(raw.toString('utf8'))
        accept(path, manifest, resolveCommand(manifest.command, userToolsDir, null, env), null)
      } catch (error) {
        skipped.push({ file: path, reason: error.message, ...(raw ? { manifestHash: sha256(raw) } : {}) })
      }
    }
  }

  const dir = workspaceDir(workspace)
  const workspaceFiles = manifestFiles(dir)
  if (!workspaceFiles.length) return { tools, skipped, warnings }
  const trust = readTrust(trustFile, warnings)
  let trustChanged = false
  for (const file of workspaceFiles) {
    const path = join(dir, file)
    let info
    try {
      info = inspectWorkspaceManifest(workspace, dir, file, env)
    } catch (error) {
      let manifestHash
      try {
        manifestHash = sha256(readFileSync(path))
      } catch {}
      skipped.push({ file: path, reason: error.message, ...(manifestHash ? { manifestHash } : {}) })
      continue
    }
    const record = trust.workspaces[workspace]?.[file]
    let approved = trustMatches(record, info)
    if (!approved && interactiveApprove) {
      approved = (await interactiveApprove({ file: path, manifest: info.manifest, manifestHash: info.manifestHash, binary: info.binary })) === true
      if (approved) {
        trust.workspaces[workspace] = { ...trust.workspaces[workspace], [file]: { sha256: info.manifestHash, ...(info.binary ? { binary: info.binary } : {}) } }
        trustChanged = true
      }
    }
    if (!approved) {
      const reason = record ? 'Manifest or its binary changed since it was trusted.' : 'Workspace manifest is not trusted.'
      skipped.push({ file: path, reason, manifestHash: info.manifestHash })
      warnings.push(`${reason} Review ${relative(workspace, path)} and run "gemini-web.mjs tools trust" to approve it.`)
      continue
    }
    accept(path, info.manifest, info.command, info.binary)
  }
  if (trustChanged) {
    trust.version = 1
    await writeTrust(trustFile, trust)
  }
  return { tools, skipped, warnings }
}

function toolFromManifest(manifest, command, binary, workspace, policyOf) {
  return defineTool({
    name: manifest.name,
    category: 'plugin',
    description: manifest.description,
    parameters: manifest.parameters,
    readOnly: manifest.readOnly,
    destructive: !manifest.readOnly,
    gate: 'plugin_exec',
    describeCall: args => {
      try {
        return [command, ...expander(manifest, args ?? {}, policyOf()).expand(manifest.args)].join(' ')
      } catch {
        return manifest.name
      }
    },
    async execute(args, ctx) {
      const policy = policyOf(ctx)
      const { expand, one } = expander(manifest, args, policy)
      const argv = expand(manifest.args)
      for (const [name, mode] of Object.entries(manifest.paths)) {
        if (mode === 'write' && typeof args[name] === 'string') await mkdir(dirname(policy.resolvePath(args[name], { write: true })), { recursive: true })
      }
      // Re-hash at run time so a binary swapped after approval cannot run.
      if (binary && sha256(readFileSync(binary.path)) !== binary.sha256) {
        throw new ToolError(`${binary.path} changed since it was trusted.`, 'Review it and run "gemini-web.mjs tools trust" again.')
      }
      const handle = await runProcess(command, argv, {
        cwd: policy.root ?? workspace, env: policy.childEnv(), timeoutMs: manifest.timeoutMs,
        maxOutputBytes: manifest.maxOutputBytes, signal: ctx.signal, policy, readOnly: manifest.readOnly || policy.mode === 'read-only',
      })
      if (handle.error) throw spawnFailure(handle.error, command)
      const attachments = []
      const notes = []
      if (handle.exitCode === 0) {
        for (const template of manifest.returns.files) {
          try {
            for (const file of one(template)) {
              const part = await attachFile(policy.resolvePath(file), { label: file })
              if (manifest.returns.image && part.type !== 'image') notes.push(`${file} is not a PNG, JPEG, GIF or WebP image; attached as a file.`)
              attachments.push(part)
            }
          } catch (error) {
            notes.push(`Could not attach ${template}: ${error.message}`)
          }
        }
      }
      const ok = handle.exitCode === 0
      const value = {
        ok, ...processSummary(handle), ...(attachments.length ? { attached: attachments.map(part => part.path) } : {}),
        ...(notes.length ? { notes } : {}), ...(ok ? {} : { hint: 'The tool exited with an error; see stderr.' }),
      }
      return { isError: !ok, content: [jsonPart(value), ...attachments] }
    },
  })
}

// Writes a validated manifest for `gemini-web.mjs tools add`.
export async function scaffoldToolManifest({
  name, description, command, args = [], parameters = { type: 'object', properties: {} }, dir = defaultUserToolsDir,
} = {}) {
  const manifest = { name, description, command, args, parameters }
  parseManifest(manifest)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const file = join(dir, name + '.json')
  if (await stat(file).catch(() => null)) throw new Error('Manifest already exists: ' + file)
  await atomicWrite(file, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 })
  return { file, manifest }
}

