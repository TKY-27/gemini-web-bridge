import { errorResult, normalizeToolResult } from './agent-media.mjs'
import { PermissionDeniedError } from './agent-policy.mjs'
import { validateToolArguments } from './schema.mjs'

const VALID_TOOL_NAME = /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/

function validateToolDefinition(tool) {
  if (!tool || typeof tool !== 'object') throw new Error('Expected a tool definition object')
  if (typeof tool.name !== 'string' || !VALID_TOOL_NAME.test(tool.name)) {
    throw new Error(`Invalid tool name: ${JSON.stringify(tool.name)}`)
  }
  if (typeof tool.execute !== 'function') {
    throw new Error(`Tool "${tool.name}" is missing an execute() function`)
  }
  const parameters = tool.parameters ?? { type: 'object', properties: {} }
  if (typeof parameters !== 'object' || Array.isArray(parameters)) {
    throw new Error(`Tool "${tool.name}" parameters must be a JSON Schema object`)
  }
  return {
    name: tool.name,
    category: typeof tool.category === 'string' && tool.category ? tool.category : 'general',
    description: typeof tool.description === 'string' ? tool.description : '',
    parameters,
    readOnly: tool.readOnly === true,
    destructive: tool.destructive === true,
    gate: typeof tool.gate === 'string' && tool.gate ? tool.gate : (tool.readOnly ? 'read' : 'execute'),
    selfAuthorize: tool.selfAuthorize === true,
    describeCall: typeof tool.describeCall === 'function' ? tool.describeCall : null,
    execute: tool.execute,
  }
}

export function createToolRegistry({ policy = null } = {}) {
  const staticTools = new Map()
  const dynamicSources = []
  const closers = []

  function registerOne(tool) {
    const normalized = validateToolDefinition(tool)
    if (staticTools.has(normalized.name)) {
      throw new Error(`Duplicate tool registration: ${normalized.name}`)
    }
    staticTools.set(normalized.name, normalized)
  }

  function register(entry) {
    if (!entry) return
    if (Array.isArray(entry)) {
      for (const item of entry) register(item)
      return
    }
    if (typeof entry === 'object' && typeof entry.execute === 'function' && typeof entry.name === 'string') {
      registerOne(entry)
      return
    }
    if (typeof entry === 'object') {
      if (typeof entry.close === 'function') closers.push(() => entry.close())
      const descriptor = Object.getOwnPropertyDescriptor(entry, 'tools')
      if (descriptor?.get || typeof entry.getTools === 'function') {
        dynamicSources.push(() => (typeof entry.getTools === 'function' ? entry.getTools() : entry.tools) ?? [])
        return
      }
      if (Array.isArray(entry.tools)) {
        for (const tool of entry.tools) registerOne(tool)
        return
      }
    }
    throw new Error('Unsupported entry passed to ToolRegistry.register()')
  }

  function collectTools() {
    const all = new Map(staticTools)
    for (const source of dynamicSources) {
      for (const raw of source()) {
        const normalized = validateToolDefinition(raw)
        if (!all.has(normalized.name)) all.set(normalized.name, normalized)
      }
    }
    return all
  }

  function get(name) {
    return collectTools().get(name) ?? null
  }

  function list() {
    return [...collectTools().values()].map(({ execute, describeCall, ...meta }) => meta)
  }

  function definitions(api = 'chat') {
    const items = [...collectTools().values()]
    if (api === 'responses') {
      return items.map(tool => ({
        type: 'function',
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      }))
    }
    return items.map(tool => ({
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      },
    }))
  }

  async function execute({ id = 'call_0', name, args = {} }, { signal, policy: overridePolicy } = {}) {
    signal?.throwIfAborted()
    const activePolicy = overridePolicy ?? policy
    const tool = get(name)
    if (!tool) {
      return errorResult(`Unknown tool "${name}". Check available tool declarations and retry.`, {
        error_code: 'UNKNOWN_TOOL',
        available_tools: [...collectTools().keys()],
      })
    }

    let parsedArgs = args
    if (typeof args === 'string') {
      try {
        parsedArgs = args.trim() ? JSON.parse(args) : {}
      } catch (error) {
        return errorResult(`Arguments for "${name}" were not valid JSON: ${error.message}`, {
          error_code: 'INVALID_JSON_ARGUMENTS',
        })
      }
    }
    if (!parsedArgs || typeof parsedArgs !== 'object' || Array.isArray(parsedArgs)) {
      return errorResult(`Arguments for "${name}" must be a JSON object`, {
        error_code: 'INVALID_ARGUMENTS',
      })
    }

    try {
      validateToolArguments(tool.parameters, parsedArgs)
    } catch (error) {
      return errorResult(error.message, { error_code: 'SCHEMA_VALIDATION_FAILED' })
    }

    // Tools marked selfAuthorize perform their own redacted policy.authorize() check inside execute().
    if (activePolicy && !tool.selfAuthorize) {
      try {
        const summary = tool.describeCall ? tool.describeCall(parsedArgs) : `${tool.name}(${Object.keys(parsedArgs).join(', ')})`
        await activePolicy.authorize({
          tool: tool.name,
          category: tool.category,
          gate: tool.gate,
          readOnly: tool.readOnly,
          destructive: tool.destructive,
          summary,
          details: parsedArgs,
        }, { signal })
      } catch (error) {
        if (signal?.aborted) throw error
        if (error instanceof PermissionDeniedError) {
          return errorResult(error.message, {
            error_code: error.code,
            denied: true,
            hint: 'Do not retry or bypass a denied action. Explain what was skipped and ask the user how to proceed.',
          })
        }
        return errorResult(`Authorization error for "${name}": ${error.message}`, {
          error_code: 'AUTHORIZATION_ERROR',
        })
      }
    }

    try {
      const raw = await tool.execute(parsedArgs, { policy: activePolicy, signal, callId: id })
      return normalizeToolResult(raw)
    } catch (error) {
      if (signal?.aborted) throw error
      if (error instanceof PermissionDeniedError) {
        return errorResult(error.message, { error_code: error.code })
      }
      return errorResult(`Tool "${name}" failed: ${error.message}`, {
        error_code: error.code ?? 'TOOL_EXECUTION_ERROR',
      })
    }
  }

  async function close() {
    const errors = []
    for (const closer of closers.splice(0).reverse()) {
      try {
        await closer()
      } catch (error) {
        errors.push(error)
      }
    }
    if (errors.length) throw errors[0]
  }

  return {
    register,
    get,
    list,
    definitions,
    execute,
    close,
  }
}
