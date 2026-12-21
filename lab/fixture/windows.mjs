// Merge overlapping or touching half-open availability windows [start, end).
export function mergeWindows(windows) {
  const merged = []
  for (const current of windows.toSorted((a, b) => a[0] - b[0])) {
    const last = merged.at(-1)
    if (last && current[0] <= last[1]) {
      last[1] = current[1]
    } else {
      merged.push(current)
    }
  }
  return merged
}
