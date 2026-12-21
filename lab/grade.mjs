import assert from 'node:assert/strict'
import { mergeWindows } from './windows.mjs'

for (const [input, expected] of [
  [[], []],
  [[[4, 8]], [[4, 8]]],
  [[[3, 9], [2, 12], [6, 7], [11, 15]], [[2, 15]]],
  [[[2, 5], [-1, 2], [8, 12], [8, 9]], [[-1, 5], [8, 12]]],
  [[[5, 10], [1, 4], [2, 5], [1, 4]], [[1, 10]]],
]) {
  const original = structuredClone(input)
  const result = mergeWindows(input)
  assert.deepEqual(result, expected)
  for (const window of result) window[0] = -99
  assert.deepEqual(input, original, 'input changed or output aliases an input window')
}
console.log('Independent merge checks passed')
