# Tool argument validation

The gateway checks each model tool call against the JSON Schema the client sent for that tool, before the call reaches the client. The checker is `validateToolArguments(schema, args)` in [`integrations/schema.mjs`](../integrations/schema.mjs). It returns nothing when the arguments are valid. It throws an `Error` that starts with `Invalid tool arguments:` and names the failing JSON Pointer path, for example `Invalid tool arguments: /command/1 must be string`. Error messages do not include argument values.

## Compatibility limits

The dependency-free checker covers a subset of JSON Schema. Validate the full contract in the client before executing a tool.

- Keywords that the checker does not support are ignored.
- Malformed keyword values are ignored. Examples: an unknown `type` name, a negative `minLength`, or a non-array `required`.
- Annotations such as `description`, `title`, `default`, `examples`, `format`, and `x-*` have no effect. Defaults are not applied, and the arguments are never changed.

## Absent schemas

An absent schema (`undefined` or `null`), `true`, or `{}` accepts any arguments. The schema `false` rejects all arguments. The caller is still responsible for checking that the arguments parse as a JSON object.

## Dialect

The checker targets the validation subset of JSON Schema 2020-12 that OpenAI function tools use. It also accepts these older and vendor forms:

| Form | Behavior |
| --- | --- |
| Draft 7 `definitions` | Resolved through `$ref` the same as `$defs`. |
| Draft 7 array `items` with `additionalItems` | Treated as `prefixItems` with `items`. |
| Draft 4 boolean `exclusiveMinimum` and `exclusiveMaximum` | Make `minimum` and `maximum` exclusive. |
| OpenAPI 3.0 `nullable: true` | Lets `null` pass the `type` check. |

Keywords next to `$ref` also apply, as in 2020-12.

## Supported keywords

| Area | Keywords |
| --- | --- |
| Any value | `type` (a string or an array of strings, including `integer`), `enum`, `const`, boolean schemas |
| Composition | `allOf`, `anyOf`, `oneOf`, `not`, `if`, `then`, `else` |
| References | `$ref` to `#` or a local JSON Pointer such as `#/$defs/name`, with `~0`, `~1`, and percent decoding |
| Objects | `properties`, `required`, `additionalProperties`, `minProperties`, `maxProperties` |
| Arrays | `items`, `prefixItems`, `additionalItems`, `minItems`, `maxItems`, `uniqueItems` |
| Strings | `minLength` and `maxLength` (counted in Unicode code points; a lone surrogate counts as one) |
| Numbers | `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `multipleOf` |

Equality for `enum`, `const`, and `uniqueItems` is JSON equality: object key order does not matter, and `1` equals `1.0`. `multipleOf` uses exact decimal arithmetic on the shortest decimal form of each parsed number, with no tolerance. For example, `0.3` is a multiple of `0.1`, but `1000000000000000.5` is not a multiple of `1`, and `1e-10` is not a multiple of `2`.

Object keys are matched only as own properties. A key such as `constructor` or `__proto__` in the arguments is not matched by an inherited property of the schema, and an inherited property does not satisfy `required`.

## Ignored keywords

The checker does not run regular expressions. JavaScript cannot stop a running regular expression, and a client pattern with catastrophic backtracking could stall the gateway on model output. For this reason:

- `pattern` is ignored.
- `patternProperties` is ignored. When a schema has `patternProperties`, `additionalProperties` is also ignored, because the checker cannot tell which keys the patterns cover. Keys in `properties` are still checked.

The checker also ignores these keywords: `format`, `contains`, `minContains`, `maxContains`, `propertyNames`, `dependentRequired`, `dependentSchemas`, `dependencies`, `unevaluatedProperties`, `unevaluatedItems`, `$dynamicRef`, `$recursiveRef`, `contentMediaType`, and `contentEncoding`.

A `$ref` that is not local, such as a URL or a reference to an `$id`, is treated as unresolved. An unresolved `$ref` accepts any value.

## Limits

The arguments come from the model, so the checker limits how much work one call can cause:

| Limit | Value | Result when exceeded |
| --- | --- | --- |
| Validation steps for each call, including deep-equality steps | 1,000,000 | `Tool arguments too complex to validate` |
| Nesting depth of schemas and of compared values | 128 | `Tool arguments too complex to validate` |

These operations count against the step limit, so loops inside a check are bounded too:

- Each schema check, each deep-equality comparison, each `required` entry, each `type` entry, and each object key is one step.
- The keys of an object are listed at most once per call, at one step per key. Arrays are compared by length first, then by index.
- A `$ref` string is parsed at most once per call, at one step per 8 characters.
- String length counting stops at the schema limit, does not copy the string, and costs one step per 8 UTF-16 units scanned.

Array items count through the checks of their item schemas.

A limit error is a rejection: the call fails closed. Limit errors also pass through `anyOf`, `oneOf`, `not`, and `if`, so that exhausted work never counts as "no match". The checker keeps no state between calls.
