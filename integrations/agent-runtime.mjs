import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'

import { createPolicy, POLICY_MODES, SANDBOX_MODES, SANDBOX_NETWORK_MODES } from './agent-policy.mjs'
import { probeSandboxCapabilities } from './agent-sandbox.mjs'
import { createToolRegistry } from './agent-tools.mjs'
import { createMcpToolset } from './mcp-client.mjs'
import { createBlenderTools, findBlenderCommand } from './tools-blender.mjs'
import { createBrowserTools, findChromeBinary } from './tools-browser.mjs'
import { createComputerTools, probeComputerCapabilities } from './tools-computer.mjs'
import { loadCustomTools } from './tools-plugin.mjs'
import { createWorkspaceTools } from './tools-workspace.mjs'

export const ALL_SUITES = ['workspace', 'plugins', 'blender', 'mcp', 'browser', 'computer']
export const DEFAULT_SUITES = ['workspace', 'plugins', 'blender', 'mcp', 'browser']

const SUITE_ALIASES = {
  fs: 'workspace',
  cli: 'workspace',
  shell: 'workspace',
  workspace: 'workspace',
  plugin: 'plugins',
  plugins: 'plugins',
  blender: 'blender',
  mcp: 'mcp',
  browser: 'browser',
  computer: 'computer',
  cua: 'computer',
}

export function resolveSuites(spec = 'default') {
  if (Array.isArray(spec)) {
    return [...new Set(spec.map(item => resolveSuites(item)).flat())]
  }
  const value = String(spec || 'default').trim().toLowerCase()
  if (!value || value === 'default') return [...DEFAULT_SUITES]
  if (value === 'all') return [...ALL_SUITES]
  if (value === 'none') return []
  const selected = new Set()
  for (const raw of value.split(',')) {
    const token = raw.trim()
    if (!token) continue
    if (token === 'all') {
      for (const s of ALL_SUITES) selected.add(s)
      continue
    }
    if (token === 'default') {
      for (const s of DEFAULT_SUITES) selected.add(s)
      continue
    }
    const mapped = SUITE_ALIASES[token]
    if (!mapped) {
      throw new Error(`Unknown tool suite "${token}". Available: ${ALL_SUITES.join(', ')}, default, all`)
    }
    selected.add(mapped)
  }
  return [...selected]
}

export function parseMcpSpec(spec) {
  if (!spec || typeof spec !== 'string') throw new Error('Expected a non-empty MCP server specification')
  const trimmed = spec.trim()
  if (trimmed.startsWith('{')) {
    const parsed = JSON.parse(trimmed)
    if (!parsed || typeof parsed !== 'object' || typeof parsed.name !== 'string') {
      throw new Error('JSON --mcp specification must include a string "name" field')
    }
    return parsed
  }
  if (/^https?:\/\//i.test(trimmed)) {
    const url = new URL(trimmed)
    const name = url.hostname.replace(/[^a-zA-Z0-9_-]/g, '_') || 'remote'
    return { name, transport: 'http', url: url.href }
  }
  const eq = trimmed.indexOf('=')
  if (eq > 0) {
    const name = trimmed.slice(0, eq).trim()
    const target = trimmed.slice(eq + 1).trim()
    if (!name || !target) throw new Error(`Invalid --mcp specification: ${spec}`)
    if (/^https?:\/\//i.test(target)) {
      return { name, transport: 'http', url: target }
    }
    const parts = target.split(/\s+/).filter(Boolean)
    return { name, transport: 'stdio', command: parts[0], args: parts.slice(1) }
  }
  throw new Error(
    `Invalid --mcp specification "${spec}". Use name=https://host/mcp, name="cmd arg1 arg2", or a JSON object.`,
  )
}

export function loadUserAgentConfig(configDir = join(homedir(), '.gemini-web-bridge')) {
  const file = join(configDir, 'agent.json')
  try {
    const info = lstatSync(file, { throwIfNoEntry: false })
    if (!info || !info.isFile()) return {}
    if (process.platform !== 'win32' && (info.mode & 0o022)) return {}
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

export function buildAgentSystemPrompt({ root, suites, toolNames }) {
  const lines = [
    'You are an autonomous local engineering & creative agent powered by Gemini Web Bridge.',
    `Active workspace root: ${root}`,
    `Enabled tool suites: ${suites.join(', ') || 'none'} (${toolNames.length} tools available).`,
    '',
    'Operating principles:',
    '- Plan briefly, invoke the most direct tool(s), inspect structured outputs and attached images/files, and iterate until verified.',
    '- When a render or screenshot image is attached in a tool result, visually inspect it for framing, lighting, layout, or UI state before concluding.',
    '- Keep file reads and writes within the workspace root unless extra roots were explicitly authorized.',
  ]
  if (suites.includes('blender')) {
    lines.push('- Blender Headless: prefer `blender_edit_scene` for structured 3D primitives/materials/modifiers/cameras/lighting, `blender_execute_python` for procedural `bpy` geometry, `blender_render` (with `multi_angle: true` when checking 3D proportions) to visually verify renders, and `blender_export` for `.glb`/`.obj`/`.stl` deliverables.')
  }
  if (suites.includes('browser')) {
    lines.push('- Browser Use: follow Navigate -> `browser_snapshot` / `browser_find` (to obtain current `uid`s) -> Act (`browser_click`, `browser_fill`, `browser_fill_form`, `browser_scroll` with `include_snapshot: true`) -> `browser_screenshot` when visual layout verification is needed. Handle JS alerts immediately with `browser_handle_dialog`.')
  }
  if (suites.includes('computer')) {
    lines.push('- Computer Use: screen coordinates `x` and `y` are normalized integers from `0` to `999`. Prefer `computer_read_screen` + `computer_take_screenshot` before clicking, and use `computer_request_user` whenever sign-in, 2FA, CAPTCHA, or payment confirmation appears.')
  }
  return lines.join('\n')
}

export function createTerminalApprover({ input = process.stdin, output = process.stderr } = {}) {
  return async function approve(action, { signal } = {}) {
    if (!input.isTTY) return false
    const rl = createInterface({ input, output })
    const risk = action.destructive ? ' [destructive]' : ''
    output.write(`\n[Agent Permission] ${action.tool} (${action.gate})${risk}\n  ${action.summary}\n`)
    try {
      const answer = (await rl.question('  Allow execution? [y]es once / [a]lways this session / [N]o: ', { signal }))
        .trim().toLowerCase()
      if (answer === 'a' || answer === 'always') return 'always'
      if (answer === 'y' || answer === 'yes') return true
      return false
    } finally {
      rl.close()
    }
  }
}

export function createTerminalTakeControl({ input = process.stdin, output = process.stderr } = {}) {
  return async function onTakeControl({ kind, message }) {
    if (!input.isTTY) return { status: 'PAUSED' }
    const rl = createInterface({ input, output })
    output.write(`\n[User Action Required: ${kind}] ${message}\n`)
    try {
      await rl.question('  Complete the step and press Enter to resume (or Ctrl+C to abort)... ')
      return { status: 'RESUMED' }
    } finally {
      rl.close()
    }
  }
}

export async function createAgentRuntime({
  root = process.cwd(),
  extraRoots = [],
  suites = 'default',
  policyMode = 'interactive',
  sandbox = null,
  sandboxNetwork = null,
  approve = null,
  allowedGates = [],
  blockedHosts = [],
  allowLoopback = true,
  mcpServers = null,
  allowDynamicMcp = false,
  headless = true,
  cdpUrl = null,
  allowBrowserScript = false,
  allowAppleScript = false,
  onTakeControl = null,
  configDir = join(homedir(), '.gemini-web-bridge'),
  userToolsDir,
  trustFile,
  systemPrompt = '',
  signal = null,
} = {}) {
  if (!POLICY_MODES.includes(policyMode)) {
    throw new Error(`Invalid policy mode "${policyMode}". Expected: ${POLICY_MODES.join(', ')}`)
  }
  const activeSuites = resolveSuites(suites)
  const savedConfig = loadUserAgentConfig(configDir)
  const effectiveBlockedHosts = [...new Set([...(savedConfig.blockedHosts ?? []), ...blockedHosts])]
  const effectiveAllowedGates = [...new Set([
    ...allowedGates,
    ...(allowBrowserScript ? ['browser_script'] : []),
    ...(allowAppleScript ? ['computer_applescript'] : []),
  ])]

  const effectiveSandbox = sandbox ?? savedConfig.sandbox ?? 'off'
  const effectiveSandboxNet = sandboxNetwork ?? savedConfig.sandboxNetwork ?? 'allow'
  if (!SANDBOX_MODES.includes(effectiveSandbox)) {
    throw new Error(`Invalid sandbox mode "${effectiveSandbox}". Expected: ${SANDBOX_MODES.join(', ')}`)
  }
  if (!SANDBOX_NETWORK_MODES.includes(effectiveSandboxNet)) {
    throw new Error(`Invalid sandbox network mode "${effectiveSandboxNet}". Expected: ${SANDBOX_NETWORK_MODES.join(', ')}`)
  }

  const policy = createPolicy({
    root,
    extraRoots,
    mode: policyMode,
    sandbox: effectiveSandbox,
    sandboxNetwork: effectiveSandboxNet,
    approve,
    allowedGates: effectiveAllowedGates,
    blockedHosts: effectiveBlockedHosts,
    allowLoopback,
  })

  const registry = createToolRegistry({ policy })
  const warnings = []
  let skippedPlugins = []

  if (activeSuites.includes('workspace')) {
    registry.register(createWorkspaceTools({ root: policy.root }))
  }

  if (activeSuites.includes('blender')) {
    registry.register(createBlenderTools({ root: policy.root }))
  }

  if (activeSuites.includes('browser')) {
    registry.register(createBrowserTools({
      cdpUrl,
      headless,
      allowScript: allowBrowserScript,
      allowLoopback,
      blockedHosts: effectiveBlockedHosts,
    }))
  }

  if (activeSuites.includes('computer')) {
    registry.register(createComputerTools({
      allowAppleScript,
      onTakeControl,
    }))
  }

  if (activeSuites.includes('plugins')) {
    const reservedNames = new Set([
      ...registry.list().map(t => t.name),
      'mcp_connect',
      'mcp_list_resources',
      'mcp_read_resource',
    ])
    const loaded = await loadCustomTools({
      root: policy.root,
      userToolsDir: userToolsDir ?? join(configDir, 'tools'),
      trustFile: trustFile ?? join(configDir, 'trust.json'),
      reservedNames,
    })
    for (const tool of loaded.tools) {
      if (tool.name.startsWith('mcp__')) {
        skippedPlugins.push({ file: tool.name, reason: 'Plugin names starting with "mcp__" are reserved for MCP servers.' })
        continue
      }
      registry.register(tool)
    }
    skippedPlugins.push(...loaded.skipped)
    warnings.push(...loaded.warnings)
  }

  if (activeSuites.includes('mcp')) {
    const configuredServers = mcpServers ?? (Array.isArray(savedConfig.mcpServers) ? savedConfig.mcpServers : [])
    const mcpToolset = createMcpToolset({
      servers: configuredServers,
      policy,
      allowDynamicConnect: allowDynamicMcp,
    })
    if (configuredServers.length) {
      await mcpToolset.init({ signal })
    }
    registry.register(mcpToolset)
  }

  const toolList = registry.list()
  const resolvedPrompt = systemPrompt || buildAgentSystemPrompt({
    root: policy.root,
    suites: activeSuites,
    toolNames: toolList.map(t => t.name),
  })

  return {
    policy,
    registry,
    suites: activeSuites,
    systemPrompt: resolvedPrompt,
    warnings,
    skippedPlugins,
    close: async () => {
      try {
        await registry.close()
      } finally {
        policy.close?.()
      }
    },
  }
}

export async function probeCapabilities({
  root = process.cwd(),
  fast = false,
  configDir = join(homedir(), '.gemini-web-bridge'),
  env = process.env,
  platform = process.platform,
} = {}) {
  const blenderCmd = findBlenderCommand(env, platform)
  let blenderInfo = {
    available: Boolean(blenderCmd),
    command: blenderCmd ? blenderCmd.join(' ') : null,
  }
  if (!fast && blenderCmd) {
    try {
      const suite = createBlenderTools({ root, env })
      const detail = await suite.probe()
      blenderInfo = { ...blenderInfo, ...detail, available: Boolean(detail?.available ?? true) }
    } catch (error) {
      blenderInfo.error = error.message
    }
  }

  const chromePath = findChromeBinary(env, platform)
  const browserInfo = {
    available: Boolean(chromePath),
    binaryPath: chromePath,
  }

  const computerInfo = await probeComputerCapabilities({ platform, env, fast })
  const sandboxInfo = probeSandboxCapabilities({ platform, env })

  const userToolsDir = join(configDir, 'tools')
  const wsToolsDir = join(resolve(root), '.gwb', 'tools')
  const countJson = dir => {
    try {
      if (!existsSync(dir)) return 0
      return readdirSync(dir).filter(f => f.endsWith('.json')).length
    } catch {
      return 0
    }
  }
  const saved = loadUserAgentConfig(configDir)
  const mcpCount = Array.isArray(saved.mcpServers) ? saved.mcpServers.length : 0

  return {
    platform,
    node: process.version,
    workspace: { available: true, root: resolve(root) },
    sandbox: sandboxInfo,
    blender: blenderInfo,
    browser: browserInfo,
    computer: computerInfo,
    plugins: {
      userManifests: countJson(userToolsDir),
      workspaceManifests: countJson(wsToolsDir),
    },
    mcp: {
      configuredServers: mcpCount,
    },
  }
}
