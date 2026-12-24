// Dependency-free JSON Schema subset for model tool-call arguments. See docs/schema.md.
// Unsupported keywords and malformed keyword values are ignored so client schemas never
// cause false rejections; work is bounded so model output cannot exhaust the gateway.

const maxDepth = 128
const maxSteps = 1_000_000
const unitsPerStep = 8 // Code-point and reference scanning is cheap, so it is charged in blocks.

// Thrown internally and caught by anyOf/oneOf/not/if; a plain object avoids stack capture.
class Invalid {
  constructor(path, message) {
    this.path = path
    this.message = message
  }
}

export function validateToolArguments(schema, args) {
  if (schema == null) return
  const ctx = { root: schema, steps: 0, keys: new WeakMap(), refs: new Map() }
  try {
    check(schema, args, null, 0, ctx)
  } catch (error) {
    if (error instanceof Invalid) throw new Error('Invalid tool arguments: ' + pointer(error.path) + ' ' + error.message)
    throw error
  }
}

// Paths are linked lists ({ parent, key }) formatted only for the final error.
function check(schema, value, path, depth, ctx) {
  step(ctx, depth)
  if (schema === false) fail(path, 'is not allowed')
  if (!isObject(schema)) return

  if (typeof schema.$ref === 'string') {
    const target = resolve(ctx, schema.$ref)
    if (target !== undefined) check(target, value, path, depth + 1, ctx)
  }
  checkType(schema, value, path, ctx)
  if (Array.isArray(schema.enum) && !schema.enum.some(item => equal(item, value, 0, ctx))) fail(path, 'must be one of the allowed values')
  if (Object.hasOwn(schema, 'const') && !equal(schema.const, value, 0, ctx)) fail(path, 'must equal the constant value')

  if (typeof value === 'string') checkString(schema, value, path, ctx)
  else if (typeof value === 'number') checkNumber(schema, value, path)
  else if (Array.isArray(value)) checkArray(schema, value, path, depth, ctx)
  else if (isObject(value)) checkObject(schema, value, path, depth, ctx)

  const sub = s => matches(s, value, path, depth, ctx)
  if (Array.isArray(schema.allOf)) for (const s of schema.allOf) check(s, value, path, depth + 1, ctx)
  if (Array.isArray(schema.anyOf) && !schema.anyOf.some(sub)) fail(path, 'must match a schema in anyOf')
  if (Array.isArray(schema.oneOf)) {
    let count = 0
    for (const s of schema.oneOf) if (sub(s) && ++count > 1) break
    if (count !== 1) fail(path, 'must match exactly one schema in oneOf')
  }
  if (Object.hasOwn(schema, 'not') && sub(schema.not)) fail(path, 'must not match the schema in not')
  if (Object.hasOwn(schema, 'if')) {
    const branch = sub(schema.if) ? schema.then : schema.else
    if (branch !== undefined) check(branch, value, path, depth + 1, ctx)
  }
}

// Only validation failures mean "no match"; complexity errors must escape anyOf/not.
function matches(schema, value, path, depth, ctx) {
  try {
    check(schema, value, path, depth + 1, ctx)
    return true
  } catch (error) {
    if (error instanceof Invalid) return false
    throw error
  }
}

function checkType(schema, value, path, ctx) {
  const types = typeof schema.type === 'string' ? [schema.type] : Array.isArray(schema.type) ? schema.type : null
  if (!types) return
  spend(ctx, types.length)
  const known = types.filter(type => typeof type === 'string' && Object.hasOwn(typeTests, type))
  if (known.length !== types.length) return // Unknown type names: treat the keyword as malformed.
  if (schema.nullable === true && value === null) return // OpenAPI 3.0 style, emitted by some clients.
  if (!known.some(type => typeTests[type](value))) fail(path, 'must be ' + known.join(' or '))
}

const typeTests = {
  null: value => value === null,
  boolean: value => typeof value === 'boolean',
  number: value => typeof value === 'number',
  integer: value => Number.isInteger(value),
  string: value => typeof value === 'string',
  array: value => Array.isArray(value),
  object: isObject,
}

// pattern is not executed: JavaScript cannot bound a client regular expression's run time.
function checkString(schema, value, path, ctx) {
  const min = count(schema.minLength) ? schema.minLength : 0
  const max = count(schema.maxLength) ? schema.maxLength : Infinity
  // A string of n UTF-16 units has between ceil(n / 2) and n code points.
  if (Math.ceil(value.length / 2) >= min && value.length <= max) return
  const points = codePoints(value, max === Infinity ? min : max + 1, ctx)
  if (points < min) fail(path, 'is too short')
  if (points > max) fail(path, 'is too long')
}

// Counts code points, stopping at limit, and charges the scanned units to the budget.
function codePoints(value, limit, ctx) {
  let points = 0
  let i = 0
  for (; i < value.length && points < limit; i++, points++) {
    const unit = value.charCodeAt(i)
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) i++
    }
  }
  spend(ctx, Math.ceil(i / unitsPerStep))
  return points
}

function checkNumber(schema, value, path) {
  const num = key => typeof schema[key] === 'number'
  // Draft 4 used boolean exclusiveMinimum/exclusiveMaximum to modify minimum/maximum.
  const below = schema.exclusiveMinimum === true ? value <= schema.minimum : value < schema.minimum
  const above = schema.exclusiveMaximum === true ? value >= schema.maximum : value > schema.maximum
  if ((num('minimum') && below) || (num('exclusiveMinimum') && value <= schema.exclusiveMinimum)) fail(path, 'is too small')
  if ((num('maximum') && above) || (num('exclusiveMaximum') && value >= schema.exclusiveMaximum)) fail(path, 'is too large')
  if (num('multipleOf') && schema.multipleOf > 0 && !isMultiple(value, schema.multipleOf)) {
    fail(path, 'must be a multiple of ' + schema.multipleOf)
  }
}

// Exact decimal arithmetic on each number's shortest round-trip form, so 0.3 is a multiple
// of 0.1 and 1000000000000000.5 is not a multiple of 1. Exponents stay within about 650 digits.
function isMultiple(value, divisor) {
  if (!Number.isFinite(value) || !Number.isFinite(divisor)) return false
  const a = decimal(value)
  const b = decimal(divisor)
  const scale = Math.max(a.scale, b.scale)
  return (a.digits * 10n ** BigInt(scale - a.scale)) % (b.digits * 10n ** BigInt(scale - b.scale)) === 0n
}

// Returns digits and scale such that number = digits * 10^-scale.
function decimal(number) {
  const [mantissa, exponent = '0'] = String(number).split('e')
  const [whole, fraction = ''] = mantissa.split('.')
  return { digits: BigInt(whole + fraction), scale: fraction.length - Number(exponent) }
}

function checkArray(schema, value, path, depth, ctx) {
  if (count(schema.minItems) && value.length < schema.minItems) fail(path, 'has too few items')
  if (count(schema.maxItems) && value.length > schema.maxItems) fail(path, 'has too many items')
  // Draft 2020-12 prefixItems + items, or the older array form of items + additionalItems.
  const prefix = Array.isArray(schema.prefixItems) ? schema.prefixItems : Array.isArray(schema.items) ? schema.items : []
  const rest = Array.isArray(schema.prefixItems) || !Array.isArray(schema.items) ? schema.items : schema.additionalItems
  const checked = rest === undefined ? Math.min(prefix.length, value.length) : value.length
  for (let index = 0; index < checked; index++) {
    const itemSchema = index < prefix.length ? prefix[index] : rest
    if (itemSchema !== undefined) check(itemSchema, value[index], { parent: path, key: index }, depth + 1, ctx)
  }
  if (schema.uniqueItems === true) {
    for (let i = 1; i < value.length; i++) {
      for (let j = 0; j < i; j++) if (equal(value[i], value[j], 0, ctx)) fail(path, 'must not contain duplicate items')
    }
  }
}

function checkObject(schema, value, path, depth, ctx) {
  const keys = keysOf(value, ctx)
  if (count(schema.minProperties) && keys.length < schema.minProperties) fail(path, 'has too few properties')
  if (count(schema.maxProperties) && keys.length > schema.maxProperties) fail(path, 'has too many properties')
  if (Array.isArray(schema.required)) {
    for (const key of schema.required) {
      step(ctx, depth)
      if (typeof key === 'string' && !Object.hasOwn(value, key)) fail(path, 'is missing required property ' + JSON.stringify(key))
    }
  }
  const properties = isObject(schema.properties) ? schema.properties : {}
  // patternProperties is not executed, so keys it might cover cannot be called additional.
  const additional = schema.patternProperties === undefined ? schema.additionalProperties : undefined
  for (const key of keys) {
    step(ctx, depth)
    const at = { parent: path, key }
    if (Object.hasOwn(properties, key)) check(properties[key], value[key], at, depth + 1, ctx)
    else if (additional !== undefined) {
      if (additional === false) fail(at, 'is not an allowed property')
      check(additional, value[key], at, depth + 1, ctx)
    }
  }
}

// Enumerates each object or array at most once per call, charging one step per key.
function keysOf(value, ctx) {
  let keys = ctx.keys.get(value)
  if (!keys) {
    keys = Object.keys(value)
    spend(ctx, keys.length)
    ctx.keys.set(value, keys)
  }
  return keys
}

// Local JSON Pointer references only ("#", "#/$defs/x", "#/definitions/x"); anything else is unresolved.
// Each distinct reference is parsed once per call and charged by its length.
function resolve(ctx, ref) {
  if (ctx.refs.has(ref)) return ctx.refs.get(ref)
  spend(ctx, Math.ceil(ref.length / unitsPerStep))
  const target = lookup(ctx.root, ref)
  ctx.refs.set(ref, target)
  return target
}

function lookup(root, ref) {
  if (ref === '#') return root
  if (!ref.startsWith('#/')) return undefined
  let node = root
  for (const raw of ref.slice(2).split('/')) {
    let key
    try {
      key = decodeURIComponent(raw).replaceAll('~1', '/').replaceAll('~0', '~')
    } catch {
      return undefined
    }
    if (node === null || typeof node !== 'object' || !Object.hasOwn(node, key)) return undefined
    node = node[key]
  }
  return node
}

function equal(a, b, depth, ctx) {
  step(ctx, depth)
  if (a === b) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) if (!equal(a[i], b[i], depth + 1, ctx)) return false
    return true
  }
  const keys = keysOf(a, ctx)
  if (keys.length !== keysOf(b, ctx).length) return false
  return keys.every(key => Object.hasOwn(b, key) && equal(a[key], b[key], depth + 1, ctx))
}

function step(ctx, depth) {
  if (++ctx.steps > maxSteps || depth > maxDepth) throw new Error('Tool arguments too complex to validate')
}

function spend(ctx, steps) {
  ctx.steps += steps
  if (ctx.steps > maxSteps) throw new Error('Tool arguments too complex to validate')
}

function fail(path, message) {
  throw new Invalid(path, message)
}

function pointer(path) {
  const keys = []
  for (let node = path; node; node = node.parent) keys.push(String(node.key).replaceAll('~', '~0').replaceAll('/', '~1'))
  return '/' + keys.reverse().join('/')
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function count(value) {
  return Number.isInteger(value) && value >= 0
}
