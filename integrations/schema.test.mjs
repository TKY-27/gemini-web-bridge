import assert from 'node:assert/strict'
import test from 'node:test'
import { validateToolArguments as validate } from './schema.mjs'

const ok = (schema, value) => assert.doesNotThrow(() => validate(schema, value), JSON.stringify({ schema, value }))
const bad = (schema, value, reason = /Invalid tool arguments/) => assert.throws(() => validate(schema, value), reason)

// Shape of a typical coding-client tool (shell / file edit) with strict-mode conventions.
const shell = {
  type: 'object',
  properties: {
    command: { type: 'array', items: { type: 'string' }, minItems: 1 },
    workdir: { type: ['string', 'null'] },
    timeout_ms: { type: 'integer', minimum: 1 },
    mode: { type: 'string', enum: ['run', 'dry'] },
  },
  required: ['command'],
  additionalProperties: false,
}

test('absent, empty and boolean schemas', () => {
  for (const schema of [undefined, null, true, {}]) ok(schema, { anything: [1, { x: null }] })
  bad(false, {}, /Invalid tool arguments: \/ is not allowed/)
  bad({ properties: { a: false } }, { a: 1 }, /\/a is not allowed/)
})

test('typical tool schema accepts valid calls and reports the failing path', () => {
  ok(shell, { command: ['ls', '-la'], workdir: null, timeout_ms: 5, mode: 'dry' })
  bad(shell, {}, /\/ is missing required property "command"/)
  bad(shell, { command: 'ls' }, /\/command must be array/)
  bad(shell, { command: [] }, /\/command has too few items/)
  bad(shell, { command: ['ls', 3] }, /\/command\/1 must be string/)
  bad(shell, { command: ['ls'], timeout_ms: 1.5 }, /\/timeout_ms must be integer/)
  bad(shell, { command: ['ls'], mode: 'fast' }, /\/mode must be one of/)
  bad(shell, { command: ['ls'], 'a/b~': 1 }, /\/a~1b~0 is not an allowed property/)
})

test('inherited object keys are neither properties nor required values', () => {
  bad(shell, { command: ['ls'], constructor: 1 }, /\/constructor is not an allowed property/)
  bad({ type: 'object', required: ['toString'] }, {}, /missing required property "toString"/)
  const args = JSON.parse('{"command":["ls"],"__proto__":{"polluted":true}}')
  bad(shell, args, /\/__proto__ is not an allowed property/)
  const own = JSON.parse('{"properties":{"__proto__":{"type":"string"}}}')
  ok(own, { x: 1 })
  bad(own, JSON.parse('{"__proto__":1}'), /\/__proto__ must be string/)
})

test('unsupported or malformed keywords never reject a call', () => {
  const lenient = {
    type: 'object',
    properties: {
      date: { type: 'string', format: 'date-time' },
      name: { type: 'string', pattern: '(' },
      kind: { type: 'custom-type' },
      inherited: { type: ['hasOwnProperty', '__proto__'] },
      slow: { type: 'string', pattern: '^(a+)+$' }, // Would backtrack for ages if executed.
      other: { $ref: 'https://example.com/schema.json' },
      missing: { $ref: '#/$defs/absent' },
    },
    required: 'name',
    minProperties: '1',
    'x-vendor': { strict: true },
    dependentRequired: { name: ['date'] },
  }
  ok(lenient, { date: 'not a date', name: 'x', kind: 7, inherited: 1, slow: 'a'.repeat(64) + 'b', other: [], missing: false })
  ok(lenient, {})
})

test('local references, including recursive and draft 7 definitions', () => {
  const tree = {
    $defs: { node: { type: 'object', properties: { children: { type: 'array', items: { $ref: '#/$defs/node' } } }, required: ['children'] } },
    $ref: '#/$defs/node',
  }
  ok(tree, { children: [{ children: [] }, { children: [{ children: [] }] }] })
  bad(tree, { children: [{ children: [{}] }] }, /\/children\/0\/children\/0 is missing required property/)
  const legacy = { definitions: { 'a/b': { type: 'string' } }, properties: { v: { $ref: '#/definitions/a~1b' } } }
  ok(legacy, { v: 's' })
  bad(legacy, { v: 1 }, /\/v must be string/)
})

test('combinators and conditional schemas', () => {
  const edit = {
    oneOf: [
      { properties: { op: { const: 'write' }, text: { type: 'string' } }, required: ['op', 'text'] },
      { properties: { op: { const: 'delete' } }, required: ['op'], not: { required: ['text'] } },
    ],
  }
  ok(edit, { op: 'write', text: '' })
  ok(edit, { op: 'delete' })
  bad(edit, { op: 'delete', text: 'x' }, /must match exactly one schema in oneOf/)
  bad({ oneOf: [{ type: 'number' }, { type: 'integer' }] }, 1, /exactly one/)
  ok({ anyOf: [{ type: 'number' }, { type: 'integer' }] }, 1)
  bad({ anyOf: [{ type: 'string' }, { type: 'null' }] }, 0, /anyOf/)
  bad({ allOf: [{ type: 'number' }, { maximum: 3 }] }, 4, /too large/)
  const cond = { if: { properties: { kind: { const: 'file' } } }, then: { required: ['path'] }, else: { required: ['url'] } }
  ok(cond, { kind: 'file', path: 'a' })
  ok(cond, { kind: 'web', url: 'u' })
  bad(cond, { kind: 'file' }, /required property "path"/)
  ok({ type: 'string', nullable: true }, null)
})

test('numeric, string and array constraints follow JSON Schema semantics', () => {
  ok({ multipleOf: 0.1 }, 0.3)
  bad({ multipleOf: 0.1 }, 0.35, /multiple of 0.1/)
  for (const [divisor, value] of [[0.1, 0.7], [0.1, 1.1], [0.01, 19.99], [0.1, 0], [0.2, -0.6], [2, 2 ** 60], [1e-300, 1e300], [5e-324, 1e-323]]) ok({ multipleOf: divisor }, value)
  // Exact decimal semantics: no tolerance, at any magnitude.
  for (const [divisor, value] of [[2, 1_000_000_001], [2, 1e-10], [0.1, 1e-17], [2, 2 ** 53 - 1],
    [1, 1000000000000000.5], [3, 1e21], [0.3, 1e-5]]) {
    bad({ multipleOf: divisor }, value, /multiple of/)
  }
  ok({ type: 'integer' }, 2.0)
  bad({ exclusiveMinimum: 0 }, 0, /too small/)
  bad({ minimum: 0, exclusiveMinimum: true }, 0, /too small/) // Draft 4 form.
  ok({ maximum: 5, exclusiveMaximum: false }, 5)
  ok({ maxLength: 1 }, '😀') // Length counts code points, not UTF-16 units.
  bad({ minLength: 2 }, '😀', /too short/)
  ok({ minLength: 1, maxLength: 4 }, '\ud800x') // A lone surrogate counts as one code point.
  bad({ maxLength: 10 }, 'a'.repeat(1_000_000), /too long/)
  const pair = { prefixItems: [{ type: 'string' }, { type: 'number' }], items: false }
  ok(pair, ['a', 1])
  bad(pair, ['a', 1, 2], /\/2 is not allowed/)
  bad({ items: [{ type: 'string' }], additionalItems: false }, ['a', 'b'], /\/1 is not allowed/)
  bad({ uniqueItems: true }, [{ a: [1] }, { a: [1] }], /duplicate/)
  ok({ uniqueItems: true }, [{ a: 1 }, { a: 2 }, [1], 1])
  // patternProperties is not executed, so additionalProperties cannot reject keys it may cover.
  const vendor = { properties: { a: { type: 'string' } }, patternProperties: { '^x-': { type: 'number' } }, additionalProperties: false }
  ok(vendor, { a: 's', 'x-a': 'unchecked', other: 1 })
  bad(vendor, { a: 1 }, /\/a must be string/)
})

test('repeated comparisons and scans of one large value are charged once or bounded', () => {
  // Each case did roughly a billion units of uncharged work before; the limit is far above the fixed cost.
  const timed = (schema, value, reason) => {
    const start = performance.now()
    bad(schema, value, reason)
    assert.ok(performance.now() - start < 1000, 'took ' + Math.round(performance.now() - start) + 'ms')
  }
  const emptyArrays = Array.from({ length: 10_000 }, () => [])
  timed({ enum: emptyArrays }, Array.from({ length: 100_000 }, () => 0), /one of the allowed values/)
  const smallObjects = Array.from({ length: 10_000 }, () => ({ a: 1 }))
  timed({ enum: smallObjects }, Object.fromEntries(Array.from({ length: 100_000 }, (_, i) => ['k' + i, 0])), /one of the allowed/)
  const deepRef = '#/' + 'x/'.repeat(500_000)
  timed({ items: { $ref: deepRef, type: 'string' } }, Array.from({ length: 10_000 }, () => 0), /\/0 must be string/)
  // Each branch scans 600k units of the same string; the scan is charged, so the call fails closed.
  const scans = Array.from({ length: 200 }, () => ({ maxLength: 600_000 }))
  bad({ anyOf: scans }, 'a'.repeat(1_000_000), /too complex to validate/)
})

test('validation leaves arguments unchanged', () => {
  const args = { command: ['ls'] }
  validate({ ...shell, properties: { ...shell.properties, mode: { type: 'string', default: 'run' } } }, args)
  assert.deepEqual(args, { command: ['ls'] })
})

test('hostile schemas or arguments fail closed within bounded work', () => {
  const tooComplex = /too complex to validate/
  bad({ $ref: '#' }, {}, tooComplex)
  bad({ not: { $ref: '#' } }, {}, tooComplex) // Exhaustion must not be read as "no match".
  const list = { $defs: { l: { anyOf: [{ type: 'null' }, { type: 'array', items: { $ref: '#/$defs/l' } }] } }, $ref: '#/$defs/l' }
  bad(list, JSON.parse('['.repeat(10_000) + ']'.repeat(10_000)), tooComplex)
  const deep = () => JSON.parse('['.repeat(10_000) + ']'.repeat(10_000))
  bad({ const: deep() }, deep(), tooComplex)
  bad({ uniqueItems: true }, Array.from({ length: 5000 }, (_, i) => i), tooComplex)
  const branchy = { $defs: { n: { anyOf: [{ $ref: '#/$defs/n' }, { $ref: '#/$defs/n' }] } }, $ref: '#/$defs/n' }
  bad(branchy, 1, tooComplex)
})
