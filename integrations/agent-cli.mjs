import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'

import { createAgentSession, runAgentLoop } from './agent-loop.mjs'
import { POLICY_MODES, SANDBOX_MODES, SANDBOX_NETWORK_MODES } from './agent-policy.mjs'
import {
  ALL_SUITES,
  createAgentRuntime,
  createTerminalApprover,
  createTerminalTakeControl,
  parseMcpSpec,
  probeCapabilities,
  resolveSuites,
} from './agent-runtime.mjs'
import { catalog, localDefault, localURL } from './catalog.mjs'
import { serveMcp } from './mcp-server.mjs'
import { openProvider } from './provider.mjs'
import { loadCustomTools, scaffoldToolManifest, trustWorkspaceTools } from './tools-plugin.mjs'

const agentUsage = `Agent & Tool Platform commands:
  node integrations/gemini-web.mjs agent [options] [-- PROMPT...]
    --model ID              Gemini Web model ID (default: gemini-auto)
    --thinking LEVEL        Thinking level (off|minimal|low|medium|high|max)
    --tools SUITES          Tool suites: default, all, none, or workspace,plugins,blender,mcp,browser,computer
    --policy MODE           Permission policy: interactive (default), workspace-write, read-only, full-auto
    -y, --yes               Shortcut for --policy full-auto
    --sandbox MODE          OS kernel sandbox: off (default), auto, strict (macOS Seatbelt / Linux bwrap)
    --sandbox-network MODE  Sandbox outbound network: allow (default), loopback, deny
    --workspace DIR         Workspace root directory (default: current directory)
    --extra-root DIR        Additional allowed directory root (repeatable)
    --mcp SPEC              Connect MCP server: name=https://host/mcp, name="cmd args...", or JSON (repeatable)
    --allow-dynamic-mcp     Allow the model to request runtime mcp_connect (with policy approval)
    --max-steps N           Maximum iterative agent turns (default: 25)
    --headed                Launch visible browser window instead of headless Chrome
    --cdp-url URL           Attach Browser Use to an existing loopback CDP endpoint
    --allow-script          Enable gated browser_evaluate_script tool
    --allow-applescript     Enable gated computer_applescript tool on macOS
    --system TEXT           Custom system prompt override
    -p, --prompt TEXT       Run a single non-interactive agent task and exit
    --json                  Emit structured JSON result on stdout (single-shot mode)

  node integrations/gemini-web.mjs mcp-serve [options]
    Exposes Bridge local tools (Blender, Browser, Computer Use, Workspace, Plugins) over stdio MCP.
    Supports: --tools, --policy (default: full-auto), --sandbox, --sandbox-network, --workspace,
              --extra-root, --mcp, --headed, --cdp-url, --allow-script, --allow-applescript

  node integrations/gemini-web.mjs tools [list|check|trust|add] [options]
    list                    List active tools, categories, and permission gates (default)
    check / --check         Probe Blender, Chrome/CDP, Computer Use, OS Sandbox, and plugin manifests
    trust                   Approve <workspace>/.gwb/tools/*.json manifests in trust.json
    add                     Create a user tool manifest (--name, --command, --description, [--arg ...])

  node integrations/gemini-web.mjs auth [status|login|cookie|verify] [options]
    status                  Check Gemini Web backend account session, guest mode, and Vision upload readiness
    login                   Open the local backend sign-in console and auto-refresh Bridge models when ready
    cookie                  Update or import Google cookies safely via --file PATH or --stdin (never argv)
    verify                  Re-verify registered account(s) and hot-refresh the installed Bridge gateway`

function splitDashArgs(args) {
  const sep = args.indexOf('--')
  return sep < 0 ? { flags: args, rest: [] } : { flags: args.slice(0, sep), rest: args.slice(sep + 1) }
}

async function readPipedStdin() {
  if (process.stdin.isTTY) return ''
  const chunks = []
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
  }
  return Buffer.concat(chunks).toString('utf8').trim()
}

async function handleToolsCommand(args) {
  let sub = 'list'
  let flagArgs = args
  if (args[0] && !args[0].startsWith('-')) {
    sub = args[0]
    flagArgs = args.slice(1)
  }
  if (!['list', 'check', 'trust', 'add'].includes(sub)) {
    throw new Error(agentUsage)
  }

  // Allow `--arg -s` or `--arg --version` without Node parseArgs rejecting dash-prefixed values.
  const normalizedFlags = []
  for (let i = 0; i < flagArgs.length; i++) {
    if (flagArgs[i] === '--arg' && i + 1 < flagArgs.length) {
      normalizedFlags.push('--arg=' + flagArgs[++i])
    } else {
      normalizedFlags.push(flagArgs[i])
    }
  }

  const { values } = parseArgs({
    args: normalizedFlags,
    options: {
      help: { type: 'boolean', short: 'h' },
      check: { type: 'boolean' },
      json: { type: 'boolean' },
      tools: { type: 'string' },
      workspace: { type: 'string' },
      mcp: { type: 'string', multiple: true },
      'allow-script': { type: 'boolean' },
      'allow-applescript': { type: 'boolean' },
      name: { type: 'string' },
      command: { type: 'string' },
      description: { type: 'string' },
      arg: { type: 'string', multiple: true },
      'read-only': { type: 'boolean' },
      dir: { type: 'string' },
    },
  })

  if (values.help) {
    console.log(agentUsage)
    return
  }
  if (values.check) sub = 'check'
  const root = resolve(values.workspace ?? process.cwd())

  if (sub === 'trust') {
    const report = await trustWorkspaceTools({ root })
    if (values.json) {
      console.log(JSON.stringify(report, null, 2))
      return
    }
    if (!report.trusted.length && !report.rejected.length) {
      console.log(`No workspace tool manifests found in ${root}/.gwb/tools`)
      return
    }
    for (const item of report.trusted) {
      console.log(`Trusted: ${item.file} (sha256: ${item.manifestHash.slice(0, 16)}...)`)
    }
    for (const item of report.rejected) {
      console.error(`Rejected: ${item.file} — ${item.reason}`)
    }
    if (report.rejected.length) process.exitCode = 1
    return
  }

  if (sub === 'add') {
    if (!values.name || !values.command || !values.description) {
      throw new Error('tools add requires --name, --command, and --description.\n\n' + agentUsage)
    }
    const paramNames = new Set()
    for (const template of values.arg ?? []) {
      for (const match of template.matchAll(/\{\{([a-zA-Z_][a-zA-Z0-9_]*)(\.\.\.)?\}\}/g)) {
        paramNames.add(match[1])
      }
    }
    const properties = Object.fromEntries([...paramNames].map(param => [param, { type: 'string' }]))
    const parameters = {
      type: 'object',
      properties,
      ...(paramNames.size ? { required: [...paramNames] } : {}),
      additionalProperties: false,
    }
    const created = await scaffoldToolManifest({
      name: values.name,
      description: values.description,
      command: values.command,
      args: values.arg ?? [],
      parameters,
      ...(values.dir && { dir: resolve(values.dir) }),
    })
    if (values['read-only']) {
      // Update readOnly flag if requested
      const raw = JSON.parse(readFileSync(created.file, 'utf8'))
      raw.readOnly = true
      const { writeFileSync } = await import('node:fs')
      writeFileSync(created.file, JSON.stringify(raw, null, 2) + '\n', { mode: 0o600 })
    }
    if (values.json) console.log(JSON.stringify(created, null, 2))
    else console.log(`Created custom tool manifest: ${created.file}`)
    return
  }

  if (sub === 'check') {
    const caps = await probeCapabilities({ root, fast: false })
    const custom = await loadCustomTools({ root })
    const report = {
      ...caps,
      plugins: {
        ...caps.plugins,
        loaded: custom.tools.map(t => t.name),
        skipped: custom.skipped,
        warnings: custom.warnings,
      },
    }
    if (values.json) {
      console.log(JSON.stringify(report, null, 2))
      return
    }
    console.log(`Platform:       ${report.platform} (Node ${report.node})`)
    console.log(`Workspace:      ${report.workspace.root}`)
    const sbx = report.sandbox
    console.log(`OS Sandbox:     ${sbx?.available ? `Ready (${sbx.backend}: ${sbx.binaryPath})` : 'Unavailable (no kernel sandbox binary detected)'}`)
    console.log(`Blender:        ${report.blender.available ? `Ready (${report.blender.version || report.blender.command})` : 'Not found (install Blender 3.6+ or set BLENDER_PATH)'}`)
    console.log(`Browser (CDP):  ${report.browser.available ? `Ready (${report.browser.binaryPath})` : 'No Chromium/Chrome binary detected'}`)
    const comp = report.computer
    console.log(`Computer Use:   ${comp.available ? 'Ready' : `Unavailable (${comp.reason || 'missing permissions or display'})`}`)
    if (Array.isArray(comp.missingPermissions) && comp.missingPermissions.length) {
      console.log(`  Permissions:  Missing ${comp.missingPermissions.join(', ')}`)
    }
    console.log(`Custom Plugins: ${report.plugins.loaded.length} loaded, ${report.plugins.skipped.length} skipped`)
    for (const warn of report.plugins.warnings) console.log(`  Warning:      ${warn}`)
    console.log(`Configured MCP: ${report.mcp.configuredServers} server(s) in ~/.gemini-web-bridge/agent.json`)
    return
  }

  // sub === 'list'
  const mcpServers = (values.mcp ?? []).map(parseMcpSpec)
  const runtime = await createAgentRuntime({
    root,
    suites: values.tools ?? 'all',
    policyMode: 'read-only',
    mcpServers,
    allowBrowserScript: Boolean(values['allow-script']),
    allowAppleScript: Boolean(values['allow-applescript']),
  })
  try {
    const tools = runtime.registry.list()
    if (values.json) {
      console.log(JSON.stringify({ suites: runtime.suites, count: tools.length, tools, warnings: runtime.warnings }, null, 2))
      return
    }
    console.log(`Available Tools (${tools.length} across suites: ${runtime.suites.join(', ')})`)
    console.log('Category\tName\tMode\tGate')
    for (const tool of tools) {
      console.log(`${tool.category}\t${tool.name}\t${tool.readOnly ? 'read-only' : 'mutating'}\t${tool.gate}`)
    }
    for (const warn of runtime.warnings) console.error('Warning: ' + warn)
  } finally {
    await runtime.close()
  }
}

async function handleMcpServe(args) {
  // Protect stdout strictly for MCP JSON-RPC frames.
  const stdout = process.stdout
  console.log = (...items) => console.error(...items)

  const { values } = parseArgs({
    args,
    options: {
      help: { type: 'boolean', short: 'h' },
      tools: { type: 'string' },
      policy: { type: 'string' },
      sandbox: { type: 'string' },
      'sandbox-network': { type: 'string' },
      workspace: { type: 'string' },
      'extra-root': { type: 'string', multiple: true },
      mcp: { type: 'string', multiple: true },
      headed: { type: 'boolean' },
      'cdp-url': { type: 'string' },
      'allow-script': { type: 'boolean' },
      'allow-applescript': { type: 'boolean' },
    },
  })

  if (values.help) {
    process.stderr.write(agentUsage + '\n')
    return
  }

  // MCP host clients provide their own user confirmation UX; default to full-auto within workspace confinement.
  const policyMode = values.policy ?? 'full-auto'
  if (!POLICY_MODES.includes(policyMode) || policyMode === 'interactive') {
    throw new Error('mcp-serve requires a non-interactive --policy: full-auto (default), workspace-write, or read-only')
  }

  const controller = new AbortController()
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.once(sig, () => controller.abort())
  }

  const mcpServers = values.mcp ? values.mcp.map(parseMcpSpec) : null
  const runtime = await createAgentRuntime({
    root: resolve(values.workspace ?? process.cwd()),
    extraRoots: (values['extra-root'] ?? []).map(p => resolve(p)),
    suites: values.tools ?? 'default',
    policyMode,
    sandbox: values.sandbox ?? null,
    sandboxNetwork: values['sandbox-network'] ?? null,
    mcpServers,
    headless: !values.headed,
    cdpUrl: values['cdp-url'] ?? null,
    allowBrowserScript: Boolean(values['allow-script']),
    allowAppleScript: Boolean(values['allow-applescript']),
    signal: controller.signal,
  })

  try {
    await serveMcp({
      tools: runtime.registry,
      executeTool: (call, opts) => runtime.registry.execute(call, opts),
      input: process.stdin,
      output: stdout,
      signal: controller.signal,
    })
  } finally {
    await runtime.close().catch(() => {})
  }
}

async function handleAgentCommand(args) {
  const { flags, rest } = splitDashArgs(args)
  const { values, positionals } = parseArgs({
    args: flags,
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      model: { type: 'string' },
      thinking: { type: 'string' },
      tools: { type: 'string' },
      policy: { type: 'string' },
      yes: { type: 'boolean', short: 'y' },
      sandbox: { type: 'string' },
      'sandbox-network': { type: 'string' },
      workspace: { type: 'string' },
      'extra-root': { type: 'string', multiple: true },
      mcp: { type: 'string', multiple: true },
      'allow-dynamic-mcp': { type: 'boolean' },
      'max-steps': { type: 'string' },
      headed: { type: 'boolean' },
      'cdp-url': { type: 'string' },
      'allow-script': { type: 'boolean' },
      'allow-applescript': { type: 'boolean' },
      system: { type: 'string' },
      prompt: { type: 'string', short: 'p' },
      json: { type: 'boolean' },
    },
  })

  if (values.help) {
    console.log(agentUsage)
    return
  }

  const maxSteps = values['max-steps'] == null ? 25 : Number(values['max-steps'])
  if (!Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > 200) {
    throw new Error('--max-steps must be an integer between 1 and 200')
  }

  const policyMode = values.yes ? 'full-auto' : (values.policy ?? (process.stdin.isTTY ? 'interactive' : 'workspace-write'))
  if (!POLICY_MODES.includes(policyMode)) {
    throw new Error(`Invalid --policy "${policyMode}". Expected: ${POLICY_MODES.join(', ')}`)
  }
  resolveSuites(values.tools ?? 'default')

  const { GEMINI_WEB_BASE_URL: base, GEMINI_WEB_API_KEY: key } = process.env
  if (key && !base) throw new Error('Set GEMINI_WEB_BASE_URL explicitly when using GEMINI_WEB_API_KEY.')
  const upstreamUrl = localURL(base ?? localDefault)
  const { models, unavailable, chatIds } = await catalog(upstreamUrl, key)
  const chatModels = models.filter(m => chatIds.has(m.id))
  const pool = chatModels.length ? chatModels : models
  if (!pool.length) throw new Error('No text models available. Check access in your local model service.')

  const requestedId = values.model ?? (pool.some(m => m.id === 'gemini-auto') ? 'gemini-auto' : pool[0].id)
  if (unavailable.has(requestedId)) {
    throw new Error(`${requestedId}: no available account in the local model service.`)
  }
  const selected = models.find(m => m.id === requestedId)
  if (!selected) {
    throw new Error(`Unknown model "${requestedId}". Run node integrations/gemini-web.mjs setup to view available IDs.`)
  }
  if (values.thinking !== undefined && !selected.efforts.includes(values.thinking)) {
    throw new Error('Unsupported thinking level. Available: ' + (selected.efforts.join(', ') || 'none'))
  }

  const promptArg = values.prompt ?? ([...positionals, ...rest].join(' ').trim() || await readPipedStdin())
  const singleShot = Boolean(promptArg) || !process.stdin.isTTY
  if (singleShot && !promptArg) {
    throw new Error('Provide a prompt via --prompt "..." (or positional text) when running non-interactively.')
  }

  const mcpServers = values.mcp ? values.mcp.map(parseMcpSpec) : null
  const gateway = await openProvider(upstreamUrl, key, models, {
    effort: values.thinking,
    allowUnvalidatedToolCalls: true,
  })
  let runtime
  try {
    runtime = await createAgentRuntime({
      root: resolve(values.workspace ?? process.cwd()),
      extraRoots: (values['extra-root'] ?? []).map(p => resolve(p)),
      suites: values.tools ?? 'default',
      policyMode,
      sandbox: values.sandbox ?? null,
      sandboxNetwork: values['sandbox-network'] ?? null,
      approve: process.stdin.isTTY ? createTerminalApprover() : null,
      onTakeControl: process.stdin.isTTY ? createTerminalTakeControl() : null,
      mcpServers,
      allowDynamicMcp: Boolean(values['allow-dynamic-mcp']),
      headless: !values.headed,
      cdpUrl: values['cdp-url'] ?? null,
      allowBrowserScript: Boolean(values['allow-script']),
      allowAppleScript: Boolean(values['allow-applescript']),
      systemPrompt: values.system ?? '',
    })

    for (const warn of runtime.warnings) process.stderr.write(`[agent warning] ${warn}\n`)

    const logStream = process.stderr
    let printedText = false
    function makeEventPrinter(quietText = false) {
      return event => {
        if (event.type === 'text_delta' && !quietText) {
          printedText = true
          process.stdout.write(event.delta)
        } else if (event.type === 'tool_call') {
          if (printedText) {
            process.stdout.write('\n')
            printedText = false
          }
          logStream.write(`[step ${event.step}] -> ${event.call.function.name}\n`)
        } else if (event.type === 'tool_result') {
          const mediaCount = event.result.content.filter(c => c.type === 'image' || c.type === 'file').length
          const badge = event.result.isError ? 'error' : 'ok'
          const mediaNote = mediaCount ? ` (+${mediaCount} attachment${mediaCount > 1 ? 's' : ''})` : ''
          logStream.write(`[step ${event.step}] <- ${event.call.function.name} [${badge}]${mediaNote}\n`)
        } else if (event.type === 'compaction') {
          logStream.write(`[step ${event.step}] compacted conversation history (${event.reason})\n`)
        } else if (event.type === 'retry') {
          logStream.write(`[step ${event.step}] retrying (${event.reason}, wait ${event.delaySeconds}s)\n`)
        }
      }
    }

    if (singleShot) {
      const controller = new AbortController()
      const onSig = () => controller.abort()
      process.once('SIGINT', onSig)
      process.once('SIGTERM', onSig)
      try {
        const outcome = await runAgentLoop({
          endpoint: gateway.base,
          token: gateway.token,
          model: selected.id,
          modelInfo: selected,
          thinking: values.thinking,
          systemPrompt: runtime.systemPrompt,
          messages: [{ role: 'user', content: promptArg }],
          registry: runtime.registry,
          maxSteps,
          onEvent: makeEventPrinter(Boolean(values.json)),
          signal: controller.signal,
        })
        if (values.json) {
          process.stdout.write(JSON.stringify({
            status: outcome.status,
            model: selected.id,
            thinking: values.thinking ?? null,
            text: outcome.text,
            reasoning: outcome.reasoning || undefined,
            steps: outcome.steps,
            toolCalls: outcome.toolCalls,
            usage: outcome.usage,
          }, null, 2) + '\n')
        } else if (printedText) {
          process.stdout.write('\n')
        } else if (outcome.text) {
          process.stdout.write(outcome.text + '\n')
        }
        if (outcome.status === 'stalled' || outcome.status === 'max_steps_exceeded') {
          process.exitCode = 1
        }
      } finally {
        process.off('SIGINT', onSig)
        process.off('SIGTERM', onSig)
      }
      return
    }

    // Interactive REPL mode
    const session = createAgentSession({
      endpoint: gateway.base,
      token: gateway.token,
      model: selected.id,
      modelInfo: selected,
      thinking: values.thinking,
      systemPrompt: runtime.systemPrompt,
      registry: runtime.registry,
      maxSteps,
    })

    const toolCount = runtime.registry.list().length
    logStream.write(
      `Gemini Web Agent (${selected.id}${values.thinking ? ' · ' + values.thinking : ''}) — ${toolCount} tools (${runtime.suites.join(', ')}) — policy: ${policyMode}\n` +
      'Commands: /tools, /status, /clear, /quit\n',
    )

    for (;;) {
      const rl = createInterface({ input: process.stdin, output: process.stderr })
      let line
      try {
        line = await rl.question('\nagent> ')
      } catch {
        break
      } finally {
        rl.close()
      }
      const trimmed = line.trim()
      if (!trimmed) continue
      if (trimmed === '/quit' || trimmed === '/exit') break
      if (trimmed === '/clear') {
        session.clear()
        logStream.write('Cleared conversation history.\n')
        continue
      }
      if (trimmed === '/tools') {
        for (const t of runtime.registry.list()) {
          logStream.write(`  [${t.category}] ${t.name} (${t.readOnly ? 'read-only' : t.gate})\n`)
        }
        continue
      }
      if (trimmed === '/status') {
        logStream.write(`  Model: ${selected.id}, Policy: ${policyMode}, Messages: ${session.messages.length}, Tools: ${runtime.registry.list().length}\n`)
        continue
      }
      if (trimmed === '/help') {
        logStream.write('  /tools   List active tools\n  /status  Show session status\n  /clear   Reset conversation\n  /quit    Exit agent\n')
        continue
      }

      const turnAbort = new AbortController()
      const onInterrupt = () => turnAbort.abort()
      process.once('SIGINT', onInterrupt)
      printedText = false
      try {
        const outcome = await session.send(trimmed, {
          onEvent: makeEventPrinter(false),
          signal: turnAbort.signal,
        })
        if (printedText) process.stdout.write('\n')
        else if (outcome.text) process.stdout.write(outcome.text + '\n')
      } catch (error) {
        if (turnAbort.signal.aborted) logStream.write('\n[Turn cancelled]\n')
        else logStream.write(`\n[Error] ${error.message}\n`)
      } finally {
        process.off('SIGINT', onInterrupt)
      }
    }
  } finally {
    await runtime?.close().catch(() => {})
    gateway.close()
  }
}

function resolveBackendUrls() {
  const bridgeConfigFile = join(homedir(), '.gemini-web-bridge', 'config.json')
  let bridgeConfig = null
  try {
    if (existsSync(bridgeConfigFile)) {
      bridgeConfig = JSON.parse(readFileSync(bridgeConfigFile, 'utf8'))
    }
  } catch {}
  const { GEMINI_WEB_BASE_URL: envBase, GEMINI_WEB_API_KEY: envKey } = process.env
  if (envKey && !envBase) throw new Error('Set GEMINI_WEB_BASE_URL explicitly when using GEMINI_WEB_API_KEY.')
  const v1Url = localURL(envBase ?? bridgeConfig?.url ?? localDefault)
  const origin = new URL('/', v1Url).origin
  const parsed = new URL(origin)
  const isLoopback = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)
  return { v1Url, origin, isLoopback, isSecure: isLoopback || parsed.protocol === 'https:', envKey, bridgeConfig }
}

async function hotRefreshInstalledBridge(bridgeConfig) {
  const port = bridgeConfig?.port
  const token = bridgeConfig?.token
  if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof token !== 'string' || !token) return null
  try {
    const res = await fetch(`http://127.0.0.1:${port}/v1/models/refresh`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    })
    if (!res.ok) return null
    const data = await res.json()
    return Array.isArray(data?.models) ? data.models : null
  } catch {
    return null
  }
}

async function fetchBackendAuthSnapshot({ origin, v1Url, isLoopback, envKey }) {
  let readyz = null
  try {
    const res = await fetch(`${origin}/readyz`, { redirect: 'error', signal: AbortSignal.timeout(4000) })
    if (res.ok) readyz = await res.json()
  } catch {}

  let accounts = []
  let accountsKnown = false
  let adminLocked = false
  if (isLoopback) {
    try {
      const res = await fetch(`${origin}/api/accounts`, {
        headers: { Origin: origin },
        redirect: 'error',
        signal: AbortSignal.timeout(4000),
      })
      if (res.status === 401 || res.status === 403) adminLocked = true
      else if (res.ok) {
        const data = await res.json()
        if (Array.isArray(data?.accounts)) {
          accounts = data.accounts.map(a => ({
            id: a.account_id,
            email: a.email || null,
            state: a.state || 'unknown',
            tier: a.tier || null,
            enabled: a.enabled !== false,
            source: a.source || null,
            modelCount: Array.isArray(a.models) ? a.models.length : 0,
            lastError: a.last_error || null,
          }))
          accountsKnown = true
        }
      }
    } catch {}
  }

  let models = null
  try {
    const cat = await catalog(v1Url, envKey)
    models = cat.models.map(m => m.id)
  } catch {}

  const totalAccounts = Number.isInteger(readyz?.accounts) ? readyz.accounts : accounts.length
  const availableAccounts = Number.isInteger(readyz?.available)
    ? readyz.available
    : accounts.filter(a => a.enabled && ['available', 'ready'].includes(a.state)).length
  const countsKnown = Number.isInteger(readyz?.accounts) && Number.isInteger(readyz?.available)
  let sessionMode = 'unknown'
  if (availableAccounts > 0) sessionMode = 'authenticated'
  else if (accountsKnown || countsKnown) sessionMode = totalAccounts > 0 ? 'auth_required' : 'guest'

  return {
    backendOrigin: origin,
    version: readyz?.version ?? null,
    online: Boolean(readyz || accountsKnown || adminLocked || models),
    sessionMode,
    visionUploadsReady: sessionMode === 'authenticated',
    totalAccounts,
    availableAccounts,
    adminLocked,
    accounts,
    models: models ?? [],
  }
}

function openBrowserUrl(url) {
  if (process.platform === 'darwin') {
    const child = spawn('open', [url], { stdio: 'ignore', detached: true })
    child.unref()
    return
  }
  if (process.platform === 'win32') {
    const child = spawn('cmd.exe', ['/d', '/s', '/c', 'start', '', url], { stdio: 'ignore', detached: true, windowsHide: true })
    child.unref()
    return
  }
  const child = spawn('xdg-open', [url], { stdio: 'ignore', detached: true })
  child.unref()
}

async function handleAuthCommand(args) {
  let sub = 'status'
  let flagArgs = args
  if (args[0] && !args[0].startsWith('-')) {
    sub = args[0]
    flagArgs = args.slice(1)
  }
  if (!['status', 'login', 'cookie', 'verify'].includes(sub)) {
    throw new Error(agentUsage)
  }

  const { values, positionals } = parseArgs({
    args: flagArgs,
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      json: { type: 'boolean' },
      account: { type: 'string' },
      file: { type: 'string' },
      stdin: { type: 'boolean' },
      wait: { type: 'boolean' },
      'no-wait': { type: 'boolean' },
      timeout: { type: 'string' },
    },
  })

  if (values.help) {
    console.log(agentUsage)
    return
  }
  if (positionals.length > 0 && sub === 'cookie') {
    throw new Error('Refusing cookie value on command-line arguments (exposes secrets in process list). Pass --file PATH or pipe via --stdin.')
  }

  const ctx = resolveBackendUrls()

  if (sub === 'status') {
    const snap = await fetchBackendAuthSnapshot(ctx)
    if (values.json) {
      console.log(JSON.stringify(snap, null, 2))
      return
    }
    console.log(`Backend:        ${snap.backendOrigin} (${snap.online ? (snap.version || 'online') : 'offline'})`)
    if (snap.sessionMode === 'unknown') {
      const reason = !snap.online ? 'backend unavailable' : snap.adminLocked ? 'account access denied' : 'account status unavailable'
      console.log(`Session Mode:   unknown (${reason})`)
      console.log('Vision Uploads: unknown')
    } else {
      console.log(`Session Mode:   ${snap.sessionMode} (${snap.availableAccounts}/${snap.totalAccounts} account(s) active)`)
      console.log(`Vision Uploads: ${snap.visionUploadsReady ? 'Ready (native inline image & PDF inspection active)' : 'Guest Fallback (inline media auto-downgraded to text metadata until signed in)'}`)
    }
    for (const acc of snap.accounts) {
      const detail = [acc.email, acc.tier && `tier=${acc.tier}`, `state=${acc.state}`, acc.lastError && `error="${acc.lastError}"`]
        .filter(Boolean).join(', ')
      console.log(`Account:        ${acc.id} (${detail})`)
    }
    console.log(`Active Models:  ${snap.models.length ? snap.models.join(', ') : 'none'}`)
    return
  }

  if (!ctx.isSecure) {
    throw new Error(`Refusing account management over unencrypted non-loopback endpoint: ${ctx.origin}`)
  }

  if (sub === 'verify') {
    const before = await fetchBackendAuthSnapshot(ctx)
    const targets = values.account
      ? [values.account]
      : before.accounts.map(a => a.id)
    if (!targets.length) {
      if (!before.online) throw new Error('Backend unavailable. Check the local model service.')
      if (before.adminLocked) throw new Error('Account access denied. Check the backend admin console.')
      if (before.sessionMode !== 'guest') throw new Error('Cannot retrieve the backend account list.')
      throw new Error('No registered accounts found on the backend. Run "auth login" or "auth cookie" to import an account.')
    }
    const results = []
    for (const id of targets) {
      const res = await fetch(`${ctx.origin}/api/accounts/${encodeURIComponent(id)}/verify`, {
        method: 'POST',
        headers: { Origin: ctx.origin },
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      })
      const body = await res.json().catch(() => ({}))
      results.push({ id, ok: res.ok, status: res.status, state: body?.account?.state ?? null, error: body?.error?.message ?? null })
    }
    const refreshedModels = await hotRefreshInstalledBridge(ctx.bridgeConfig)
    const after = await fetchBackendAuthSnapshot(ctx)
    if (values.json) {
      console.log(JSON.stringify({ ok: after.availableAccounts > 0, results, refreshedModels, snapshot: after }, null, 2))
    } else {
      for (const r of results) {
        console.log(`Verify ${r.id}: ${r.ok ? `OK (${r.state})` : `Failed (${r.error || 'HTTP ' + r.status})`}`)
      }
      if (refreshedModels) console.log(`Bridge gateway hot-refreshed (${refreshedModels.length} models).`)
    }
    if (after.availableAccounts === 0) process.exitCode = 1
    return
  }

  if (sub === 'cookie') {
    let rawCookies = ''
    if (values.file) {
      rawCookies = readFileSync(resolve(values.file), 'utf8').trim()
    } else if (values.stdin || !process.stdin.isTTY) {
      rawCookies = await readPipedStdin()
    } else {
      throw new Error('Provide cookies via --file PATH or piped --stdin (never pass cookies as CLI arguments).')
    }
    if (!rawCookies) throw new Error('Cookie input is empty.')

    const before = await fetchBackendAuthSnapshot(ctx)
    const targetId = values.account ?? (before.accounts.length === 1 ? before.accounts[0].id : null)
    let updatedInPlace = false

    if (targetId) {
      const res = await fetch(`${ctx.origin}/api/accounts/${encodeURIComponent(targetId)}/cookie`, {
        method: 'POST',
        headers: { Origin: ctx.origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ cookies: rawCookies }),
        redirect: 'error',
        signal: AbortSignal.timeout(25_000),
      })
      if (res.ok) {
        updatedInPlace = true
      } else if (values.account) {
        const errBody = await res.json().catch(() => ({}))
        throw new Error(errBody?.error?.message || `Failed to update cookie for ${targetId} (HTTP ${res.status})`)
      }
    }

    if (!updatedInPlace) {
      const discRes = await fetch(`${ctx.origin}/api/accounts/import/cookie/discover`, {
        method: 'POST',
        headers: { Origin: ctx.origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ cookies: rawCookies }),
        redirect: 'error',
        signal: AbortSignal.timeout(25_000),
      })
      const discBody = await discRes.json().catch(() => ({}))
      if (!discRes.ok || !Array.isArray(discBody?.accounts) || !discBody.accounts.length) {
        throw new Error(discBody?.error?.message || 'Could not discover any signed-in Google account from the provided cookies.')
      }
      const impRes = await fetch(`${ctx.origin}/api/accounts/import/cookie`, {
        method: 'POST',
        headers: { Origin: ctx.origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          cookies: rawCookies,
          accounts: discBody.accounts.map(a => ({ email: a.email, auth_user: a.auth_user ?? 0 })),
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(25_000),
      })
      if (!impRes.ok) {
        const impErr = await impRes.json().catch(() => ({}))
        throw new Error(impErr?.error?.message || `Cookie import failed (HTTP ${impRes.status})`)
      }
      for (let i = 0; i < 20; i++) {
        const snap = await fetchBackendAuthSnapshot(ctx)
        if (snap.availableAccounts > 0) break
        await delay(750)
      }
    }

    const refreshedModels = await hotRefreshInstalledBridge(ctx.bridgeConfig)
    const after = await fetchBackendAuthSnapshot(ctx)
    if (after.availableAccounts === 0) {
      throw new Error('Cookies were submitted, but no account reached available state. Check the cookies include __Secure-1PSID and SAPISID for an active Gemini session.')
    }
    if (values.json) {
      console.log(JSON.stringify({ ok: true, updatedInPlace, refreshedModels, snapshot: after }, null, 2))
    } else {
      console.log(`Authenticated session ready (${after.availableAccounts}/${after.totalAccounts} account(s) active; ${after.models.length} models unlocked).`)
      if (refreshedModels) console.log(`Installed Bridge gateway hot-refreshed: ${refreshedModels.join(', ')}`)
    }
    return
  }

  // sub === 'login'
  const consoleUrl = `${ctx.origin}/`
  const waitForReady = values['no-wait'] ? false : (values.wait ?? Boolean(process.stdin.isTTY))
  const timeoutSec = values.timeout == null ? 300 : Number(values.timeout)
  if (!Number.isFinite(timeoutSec) || timeoutSec < 1 || timeoutSec > 3600) {
    throw new Error('--timeout must be between 1 and 3600 seconds')
  }
  openBrowserUrl(consoleUrl)
  if (!values.json) {
    console.log(`Opened Gemini Web backend console: ${consoleUrl}`)
  }
  if (!waitForReady) {
    if (values.json) console.log(JSON.stringify({ opened: consoleUrl, waited: false }, null, 2))
    return
  }
  if (!values.json) {
    console.log(`Waiting up to ${timeoutSec}s for an authenticated Google account session...`)
  }
  const deadline = Date.now() + timeoutSec * 1000
  while (Date.now() < deadline) {
    const snap = await fetchBackendAuthSnapshot(ctx)
    if (snap.availableAccounts > 0) {
      const refreshedModels = await hotRefreshInstalledBridge(ctx.bridgeConfig)
      if (values.json) {
        console.log(JSON.stringify({ ok: true, opened: consoleUrl, refreshedModels, snapshot: snap }, null, 2))
      } else {
        console.log(`Sign-in detected! Active models (${snap.models.length}): ${snap.models.join(', ')}`)
        if (refreshedModels) console.log(`Installed Bridge gateway hot-refreshed.`)
      }
      return
    }
    await delay(2000)
  }
  throw new Error(`Timed out after ${timeoutSec}s waiting for an active account at ${consoleUrl}`)
}

export async function runAgentCli(subcommand, args) {
  if (subcommand === 'tools') return handleToolsCommand(args)
  if (subcommand === 'auth') return handleAuthCommand(args)
  if (subcommand === 'mcp-serve') return handleMcpServe(args)
  if (subcommand === 'agent') return handleAgentCommand(args)
  throw new Error(`Unknown subcommand: ${subcommand}\n\n${agentUsage}`)
}

export { ALL_SUITES }
