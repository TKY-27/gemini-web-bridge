import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'

function regularFile(path) {
  const stat = lstatSync(path)
  if (!stat.isFile()) throw new Error('Expected a regular file: ' + path)
  return stat
}

function readRequest(folder) {
  const file = join(folder, 'blender-request.json')
  if (regularFile(file).size > 4096) throw new Error('Request exceeds 4 KiB.')
  const request = JSON.parse(readFileSync(file, 'utf8'))
  const { action, scene, frame } = request ?? {}
  if (!['inspect', 'render'].includes(action)) throw new Error('Expected inspect or render.')
  const fields = action === 'render' ? ['action', 'scene', 'frame'] : ['action', 'scene']
  if (Object.keys(request).some(key => !fields.includes(key))) throw new Error('Unexpected request field.')
  if (typeof scene !== 'string' || !/^[\p{L}\p{N}_][\p{L}\p{N}_. -]*\.blend$/iu.test(scene)) {
    throw new Error('Expected a .blend filename in the shared folder.')
  }
  if (action === 'render' && (!Number.isInteger(frame) || frame < 1 || frame > 1048574)) {
    throw new Error('Expected a frame from 1 to 1048574.')
  }
  return request
}

async function main() {
  if (process.argv.length !== 3) throw new Error('Usage: node integrations/blender.mjs <shared-folder>')
  const folder = realpathSync(process.argv[2])
  const { action, scene, frame } = readRequest(folder)
  const source = join(folder, scene)
  regularFile(source)
  console.log('Blender:', action, JSON.stringify(source), frame ? 'frame ' + frame : '')
  const prompt = createInterface({ input: process.stdin, output: process.stdout })
  try {
    if (await prompt.question('Only open trusted scenes. Run once? [y/N] ') !== 'y') return
  } finally {
    prompt.close()
  }

  regularFile(source)
  const output = mkdtempSync(join(folder, 'blender-result-'))
  const mac = '/Applications/Blender.app/Contents/MacOS/blender'
  const blender = process.platform === 'darwin' && existsSync(mac) ? mac : 'blender'
  execFileSync(blender, [
    '--background', '--factory-startup', '--disable-autoexec', '--offline-mode', source,
    '--python-exit-code', '1', '--python', join(import.meta.dirname, 'blender.py'),
    '--', output, ...(frame ? [String(frame)] : []),
  ], { stdio: ['ignore', 'inherit', 'inherit'] })
  regularFile(join(output, 'result.json'))
  console.log('Result:', output)
}

main().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
