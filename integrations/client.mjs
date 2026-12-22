import { existsSync, readFileSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'

// Launch npm's JS entry directly. Passing a prompt through cmd.exe would interpret shell syntax.
export function windowsClient(name, path = process.env.PATH) {
  const pkg = { pi: '@earendil-works/pi-coding-agent', dsh: '@deepseek-ai/dsh', codex: '@openai/codex', opencode: 'opencode-ai' }[name]
  for (const entry of path.split(delimiter)) {
    const dir = entry.replace(/^"|"$/g, '')
    if (!isAbsolute(dir)) continue
    const exe = join(dir, name + '.exe')
    if (existsSync(exe)) return [exe]
    if (!pkg || !existsSync(join(dir, name + '.cmd'))) continue
    const root = join(dir, 'node_modules', pkg)
    const manifest = join(root, 'package.json')
    if (!existsSync(manifest)) continue
    const { bin } = JSON.parse(readFileSync(manifest, 'utf8'))
    const script = typeof bin === 'string' ? bin : bin?.[name]
    if (script && existsSync(join(root, script))) return [process.execPath, join(root, script)]
  }
}

export function clientCommand(name) {
  if (process.platform !== 'win32') return [name]
  const command = windowsClient(name)
  if (!command) throw new Error('Install ' + name + ' and make sure it is on PATH.')
  return command
}
