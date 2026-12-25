import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { deflateSync } from 'node:zlib'
import { createBlenderTools, findBlenderCommand } from './tools-blender.mjs'
import { loadCustomTools, parseManifest, scaffoldToolManifest, trustWorkspaceTools } from './tools-plugin.mjs'
import { createWorkspaceTools } from './tools-workspace.mjs'

const posix = process.platform !== 'win32'

function tempDir(t, prefix = 'gwb-tools-') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function crc32(buffer) {
  let crc = ~0
  for (const byte of buffer) {
    crc ^= byte
    for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1))
  }
  return ~crc >>> 0
}

function png(width = 2, height = 2) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data])
    const out = Buffer.alloc(body.length + 8)
    out.writeUInt32BE(data.length, 0)
    body.copy(out, 4)
    out.writeUInt32BE(crc32(body), body.length + 4)
    return out
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header.set([8, 2, 0, 0, 0], 8)
  const rows = Buffer.alloc((width * 3 + 1) * height, 0x7f)
  for (let y = 0; y < height; y++) rows[y * (width * 3 + 1)] = 0
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))])
}

const value = result => result.content.find(part => part.type === 'json')?.value
const text = result => result.content.filter(part => part.type === 'text').map(part => part.text).join('\n')
const toolMap = tools => Object.fromEntries(tools.map(tool => [tool.name, tool]))
const alive = pid => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function workspace(t) {
  const root = tempDir(t)
  const suite = createWorkspaceTools({ root })
  t.after(() => suite.close())
  return { root, suite, tools: toolMap(suite.tools) }
}

// ---------------------------------------------------------------------------
// Workspace tools

test('every tool definition follows the shared contract', async t => {
  const { tools } = workspace(t)
  const all = [...Object.values(tools), ...createBlenderTools({ root: tempDir(t) }).tools]
  for (const tool of all) {
    assert.match(tool.name, /^[a-z][a-z0-9_]{0,63}$/)
    assert.ok(['workspace', 'cli', 'plugin', 'blender'].includes(tool.category), tool.name)
    assert.equal(typeof tool.description, 'string')
    assert.equal(tool.parameters.type, 'object')
    assert.equal(typeof tool.readOnly, 'boolean')
    assert.equal(typeof tool.destructive, 'boolean')
    assert.equal(typeof tool.gate, 'string')
    assert.equal(typeof tool.execute, 'function')
  }
  const invalid = await tools.fs_read_file.execute({ path: 3 })
  assert.equal(invalid.isError, true)
  assert.match(value(invalid).error, /Invalid tool arguments/)
})

test('paths cannot escape the workspace by traversal or symlinks', async t => {
  const { root, tools } = workspace(t)
  const outside = tempDir(t, 'gwb-outside-')
  writeFileSync(join(outside, 'secret.txt'), 'secret')
  symlinkSync(outside, join(root, 'escape'))
  symlinkSync(join(outside, 'missing.txt'), join(root, 'dangling.txt'))
  for (const [tool, args] of [
    ['fs_read_file', { path: '../secret.txt' }],
    ['fs_read_file', { path: join(outside, 'secret.txt') }],
    ['fs_read_file', { path: 'escape/secret.txt' }],
    ['fs_write_file', { path: 'escape/new.txt', content: 'x' }],
    ['fs_write_file', { path: 'dangling.txt', content: 'x' }],
    ['fs_list_dir', { path: 'escape' }],
    ['cli_exec', { command: 'ls', cwd: '..' }],
  ]) {
    const result = await tools[tool].execute(args)
    assert.equal(result.isError, true, `${tool} ${JSON.stringify(args)}`)
    assert.match(value(result).error, /escapes the workspace|dangling symlink/)
  }
  assert.throws(() => statSync(join(outside, 'new.txt')))
  assert.throws(() => statSync(join(outside, 'missing.txt')))
})

test('ctx.policy overrides the built-in policy', async t => {
  const { tools } = workspace(t)
  const policy = { resolvePath: () => { throw new Error('denied by policy') }, childEnv: env => env }
  const result = await tools.fs_list_dir.execute({}, { policy })
  assert.equal(result.isError, true)
  assert.equal(value(result).error, 'denied by policy')
})

test('fs_write_file, fs_list_dir and fs_read_file round-trip text with line ranges', async t => {
  const { root, tools } = workspace(t)
  const body = Array.from({ length: 30 }, (_, i) => 'line ' + (i + 1)).join('\n') + '\n'
  const written = await tools.fs_write_file.execute({ path: 'src/deep/notes.txt', content: body })
  assert.equal(written.isError, false)
  assert.equal(value(written).created, true)
  assert.equal(readFileSync(join(root, 'src/deep/notes.txt'), 'utf8'), body)
  const refused = await tools.fs_write_file.execute({ path: 'src/deep/notes.txt', content: 'x', overwrite: false })
  assert.equal(refused.isError, true)
  assert.equal(readFileSync(join(root, 'src/deep/notes.txt'), 'utf8'), body)

  writeFileSync(join(root, 'src/a.bin'), Buffer.from([1, 2, 3]))
  symlinkSync('a.bin', join(root, 'src/link'))
  const listing = value(await tools.fs_list_dir.execute({ path: 'src' }))
  assert.deepEqual(listing.entries, [
    { name: 'a.bin', type: 'file', size: 3 }, { name: 'deep', type: 'dir' }, { name: 'link', type: 'symlink' },
  ])

  const range = await tools.fs_read_file.execute({ path: 'src/deep/notes.txt', start_line: 10, end_line: 12 })
  assert.equal(range.isError, false)
  assert.equal(value(range).total_lines, 30)
  assert.equal(value(range).end_line, 12)
  assert.equal(text(range), '10\tline 10\n11\tline 11\n12\tline 12')
})

test('fs_read_file attaches verified images and documents', async t => {
  const { root, tools } = workspace(t)
  const image = png(4, 3)
  writeFileSync(join(root, 'pixel.png'), image)
  writeFileSync(join(root, 'fake.png'), 'not really an image')
  writeFileSync(join(root, 'doc.pdf'), Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.from([0, 0xff, 0xfe])]))

  const result = await tools.fs_read_file.execute({ path: 'pixel.png' })
  assert.equal(result.isError, false)
  const part = result.content.find(item => item.type === 'image')
  assert.equal(part.mimeType, 'image/png')
  assert.ok(Buffer.isBuffer(part.data))
  assert.ok(part.data.equals(image))
  assert.equal(part.path, join(root, 'pixel.png'))
  assert.equal(value(result).kind, 'image')

  const fake = await tools.fs_read_file.execute({ path: 'fake.png' })
  assert.ok(!fake.content.some(item => item.type === 'image'))
  assert.equal(value(fake).kind, 'text')

  const pdf = await tools.fs_read_file.execute({ path: 'doc.pdf' })
  const file = pdf.content.find(item => item.type === 'file')
  assert.equal(file.mimeType, 'application/pdf')
  assert.equal(file.filename, 'doc.pdf')
  assert.equal(file.data.length, 12)
})

test('fs_edit_file replaces exactly, tolerates whitespace and line endings, and hints on a miss', async t => {
  const { root, tools } = workspace(t)
  const file = join(root, 'code.js')
  writeFileSync(file, 'function a() {\n  return 1\n}\nconst x = 1\nconst x = 1\n')
  const edit = args => tools.fs_edit_file.execute({ path: 'code.js', ...args })

  const exact = await edit({ old_string: 'return 1', new_string: 'return 2' })
  assert.equal(exact.isError, false)
  assert.equal(value(exact).normalized, false)
  assert.match(readFileSync(file, 'utf8'), /return 2/)

  const ambiguous = await edit({ old_string: 'const x = 1', new_string: 'const y = 2' })
  assert.equal(ambiguous.isError, true)
  assert.match(value(ambiguous).error, /matches 2 times \(lines 4, 5\)/)
  const all = await edit({ old_string: 'const x = 1', new_string: 'const y = 2', replace_all: true })
  assert.equal(value(all).replacements, 2)

  writeFileSync(file, 'alpha   \r\nbeta\t\r\ngamma\r\n')
  const tolerant = await edit({ old_string: 'alpha\nbeta', new_string: 'ALPHA\nBETA' })
  assert.equal(tolerant.isError, false)
  assert.equal(value(tolerant).normalized, true)
  assert.equal(readFileSync(file, 'utf8'), 'ALPHA\r\nBETA\t\r\ngamma\r\n')

  const before = readFileSync(file, 'utf8')
  const miss = await edit({ old_string: 'gamma ray', new_string: 'x' })
  assert.equal(miss.isError, true)
  assert.equal(value(miss).nearest_line, 3)
  assert.match(value(miss).hint, /line 3/)
  assert.equal(readFileSync(file, 'utf8'), before)
})

test('fs_search matches globs and literal text, skipping node_modules, .git and binaries', async t => {
  const { root, tools } = workspace(t)
  for (const dir of ['src/lib', 'node_modules/pkg', '.git']) mkdirSync(join(root, dir), { recursive: true })
  writeFileSync(join(root, 'src/lib/util.mjs'), 'export const needle = 1\n')
  writeFileSync(join(root, 'src/main.mjs'), 'import { NEEDLE } from "./lib/util.mjs"\n')
  writeFileSync(join(root, 'node_modules/pkg/index.mjs'), 'needle\n')
  writeFileSync(join(root, '.git/config'), 'needle\n')
  writeFileSync(join(root, 'blob.bin'), Buffer.from('needle\0binary'))

  const globbed = value(await tools.fs_search.execute({ pattern: '*.mjs' }))
  assert.deepEqual(globbed.matches.map(match => match.file).sort(), ['src/lib/util.mjs', 'src/main.mjs'])
  const nested = value(await tools.fs_search.execute({ pattern: 'src/lib/**' }))
  assert.deepEqual(nested.matches, [{ file: 'src/lib/util.mjs' }])

  const found = value(await tools.fs_search.execute({ query: 'needle' }))
  assert.deepEqual(found.matches.map(match => [match.file, match.line]).sort(), [['src/lib/util.mjs', 1], ['src/main.mjs', 1]])
  const exact = value(await tools.fs_search.execute({ query: 'NEEDLE', case_sensitive: true }))
  assert.deepEqual(exact.matches.map(match => match.file), ['src/main.mjs'])
  assert.equal((await tools.fs_search.execute({})).isError, true)
})

test('cli_exec runs commands without a shell and sanitizes the environment', async t => {
  const { root, tools } = workspace(t)
  process.env.GWB_TEST_SECRET = 'leak'
  t.after(() => delete process.env.GWB_TEST_SECRET)
  const result = await tools.cli_exec.execute({
    command: process.execPath, args: ['-e', 'console.log(process.cwd(), process.env.GWB_TEST_SECRET ?? "clean", process.argv[1])', '$HOME;rm'],
  })
  assert.equal(result.isError, false)
  assert.equal(value(result).exitCode, 0)
  assert.equal(value(result).stdout.trim(), `${root} clean $HOME;rm`)

  const failed = await tools.cli_exec.execute({ command: process.execPath, args: ['-e', 'console.error("boom"); process.exit(3)'] })
  assert.equal(failed.isError, true)
  assert.equal(value(failed).exitCode, 3)
  assert.match(value(failed).stderr, /boom/)

  const missing = await tools.cli_exec.execute({ command: 'gwb-no-such-command-xyz' })
  assert.equal(missing.isError, true)
  assert.match(value(missing).error, /not found/)

  const piped = await tools.cli_exec.execute({ command: process.execPath, args: ['-e', 'process.stdin.pipe(process.stdout)'], stdin: 'hello' })
  assert.equal(value(piped).stdout, 'hello')

  if (posix) {
    const shell = await tools.cli_exec.execute({ shell_command: 'echo one && echo two | tr a-z A-Z' })
    assert.equal(value(shell).stdout, 'one\nTWO\n')
  }

  const slow = await tools.cli_exec.execute({ command: process.execPath, args: ['-e', 'setTimeout(() => {}, 60000)'], wait_ms: 200 })
  assert.equal(slow.isError, true)
  assert.match(value(slow).error, /stopped/)
})

test('background processes support status, stdin, termination and close() cleanup', async t => {
  const { tools, suite } = workspace(t)
  const echo = 'process.stdin.setEncoding("utf8"); console.log("ready"); process.stdin.on("data", d => console.log("got:" + d.trim())); process.stdin.on("end", () => { console.log("bye"); process.exit(0) })'
  const started = value(await tools.cli_exec.execute({ command: process.execPath, args: ['-e', echo], wait_ms: 300, background: true }))
  assert.equal(started.running, true)
  assert.match(started.process_id, /^p[0-9a-f]{8}$/)
  assert.match(started.stdout, /ready/)

  const listed = value(await tools.cli_status.execute({}))
  assert.ok(listed.processes.some(item => item.process_id === started.process_id && item.running))

  const sent = value(await tools.cli_input.execute({ process_id: started.process_id, input: 'ping\n', wait_ms: 500 }))
  assert.match(sent.stdout, /got:ping/)
  assert.doesNotMatch(sent.stdout, /ready/) // Output is incremental.
  const closed = value(await tools.cli_input.execute({ process_id: started.process_id, close_stdin: true, wait_ms: 2000 }))
  assert.equal(closed.running, false)
  assert.equal(closed.exitCode, 0)
  assert.match(closed.stdout, /bye/)
  assert.equal((await tools.cli_status.execute({ process_id: started.process_id })).isError, true)

  const sleeper = value(await tools.cli_exec.execute({ command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], wait_ms: 100, background: true }))
  const status = value(await tools.cli_status.execute({ process_id: sleeper.process_id, wait_ms: 50 }))
  assert.equal(status.running, true)
  const killed = value(await tools.cli_input.execute({ process_id: sleeper.process_id, terminate: true }))
  assert.equal(killed.running, false)
  assert.equal(alive(sleeper.pid), false)

  const orphan = value(await tools.cli_exec.execute({ command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], wait_ms: 100, background: true }))
  assert.equal(alive(orphan.pid), true)
  await suite.close()
  assert.equal(alive(orphan.pid), false)
})

test('python_exec runs code in the workspace and attaches return_files', async t => {
  const { root, tools } = workspace(t)
  const code = String.raw`
import os, struct, zlib
def chunk(kind, data):
    body = kind + data
    return struct.pack('>I', len(data)) + body + struct.pack('>I', zlib.crc32(body) & 0xffffffff)
rows = b''.join(b'\x00' + b'\xff\x00\x00' * 4 for _ in range(4))
png = b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', 4, 4, 8, 2, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(rows)) + chunk(b'IEND', b'')
os.makedirs('out', exist_ok=True)
open('out/chart.png', 'wb').write(png)
open('out/data.csv', 'w').write('a,b\n1,2\n')
print('cwd', os.getcwd())
print('secret', os.environ.get('GWB_TEST_SECRET', 'clean'))
`
  process.env.GWB_TEST_SECRET = 'leak'
  t.after(() => delete process.env.GWB_TEST_SECRET)
  const result = await tools.python_exec.execute({ code, return_files: ['out/chart.png', 'out/data.csv', 'out/missing.txt'] })
  assert.equal(result.isError, false, JSON.stringify(value(result)))
  assert.match(value(result).stdout, new RegExp('cwd ' + root))
  assert.match(value(result).stdout, /secret clean/)
  const image = result.content.find(part => part.type === 'image')
  assert.equal(image.mimeType, 'image/png')
  assert.equal(image.data.toString('hex', 0, 8), '89504e470d0a1a0a')
  const csv = result.content.find(part => part.type === 'file')
  assert.equal(csv.mimeType, 'text/csv')
  assert.equal(csv.data.toString(), 'a,b\n1,2\n')
  assert.deepEqual(value(result).missing.map(item => item.file), ['out/missing.txt'])

  const failed = await tools.python_exec.execute({ code: 'raise ValueError("bad input")' })
  assert.equal(failed.isError, true)
  assert.match(value(failed).stderr, /ValueError: bad input/)
  assert.equal((await tools.python_exec.execute({ code: 'print(1)', return_files: ['../x.png'] })).isError, true)
})

test('app_launch rejects option-like app names and paths outside the workspace', async t => {
  const { tools } = workspace(t)
  assert.match(value(await tools.app_launch.execute({ app: '-n' })).error, /Invalid application/)
  assert.match(value(await tools.app_launch.execute({ path: '../outside.txt' })).error, /escapes/)
  assert.equal((await tools.app_launch.execute({ path: 'missing.txt' })).isError, true)
  assert.equal((await tools.app_launch.execute({})).isError, true)
})

// ---------------------------------------------------------------------------
// Plugin manifests

function pluginFixture(t) {
  const root = tempDir(t, 'gwb-plugin-ws-')
  const home = tempDir(t, 'gwb-plugin-home-')
  const userToolsDir = join(home, 'tools')
  mkdirSync(userToolsDir, { mode: 0o700 })
  chmodSync(userToolsDir, 0o700)
  const trustFile = join(home, 'trust.json')
  const helper = join(home, 'helper.mjs')
  writeFileSync(helper, `import { writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
const out = args.indexOf('--png')
if (out !== -1) writeFileSync(args[out + 1], Buffer.from(${JSON.stringify(png(3, 3).toString('base64'))}, 'base64'))
const txt = args.indexOf('--txt')
if (txt !== -1) writeFileSync(args[txt + 1], 'plain text')
console.log(JSON.stringify(args))
`)
  const load = (options = {}) => loadCustomTools({ root, userToolsDir, trustFile, ...options })
  const writeUser = manifest => writeFileSync(join(userToolsDir, manifest.name + '.json'), JSON.stringify(manifest))
  return { root, home, userToolsDir, trustFile, helper, load, writeUser }
}

test('manifest args expand params, spreads and conditionals without a shell', async t => {
  const { helper, load, writeUser } = pluginFixture(t)
  writeUser({
    name: 'echo_args',
    description: 'Echo arguments.',
    command: process.execPath,
    args: [helper, '--name', '{{name}}', '{{files...}}', { if: 'verbose', args: ['--verbose', '--level={{level}}'] }, '{{note}}'],
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string' }, files: { type: 'array', items: { type: 'string' } }, verbose: { type: 'boolean' },
        level: { type: 'integer' }, note: { type: 'string' },
      },
      required: ['name'],
    },
    readOnly: true,
  })
  const { tools, skipped } = await load()
  assert.deepEqual(skipped, [])
  const tool = tools[0]
  assert.equal(tool.category, 'plugin')
  assert.equal(tool.gate, 'plugin_exec')
  assert.equal(tool.readOnly, true)
  const run = async args => JSON.parse(value(await tool.execute(args)).stdout)
  assert.deepEqual(await run({ name: 'a b; rm -rf /', files: ['x', 'y z'], verbose: true, level: 2 }),
    ['--name', 'a b; rm -rf /', 'x', 'y z', '--verbose', '--level=2'])
  assert.deepEqual(await run({ name: '$(whoami)', verbose: false, level: 2, note: '`id`' }), ['--name', '$(whoami)', '`id`'])
  assert.match(tool.describeCall({ name: 'n' }), /--name n$/)

  const missing = await tool.execute({})
  assert.equal(missing.isError, true)
  assert.match(value(missing).error, /Invalid tool arguments/)
})

test('manifest values starting with "-" are rejected unless allowLeadingDash lists the param', async t => {
  const { helper, load, writeUser } = pluginFixture(t)
  const base = { command: process.execPath, parameters: { type: 'object', properties: { q: { type: 'string' }, list: { type: 'array' } } } }
  writeUser({ ...base, name: 'strict', description: 'Strict.', args: [helper, '{{q}}', '{{list...}}'] })
  writeUser({ ...base, name: 'lenient', description: 'Lenient.', args: [helper, '{{q}}'], allowLeadingDash: ['q'] })
  const tools = toolMap((await load()).tools)
  for (const args of [{ q: '--exec=evil' }, { q: 'ok', list: ['fine', '-rf'] }]) {
    const result = await tools.strict.execute(args)
    assert.equal(result.isError, true)
    assert.match(value(result).error, /starts with "-"/)
  }
  assert.deepEqual(JSON.parse(value(await tools.lenient.execute({ q: '-v' })).stdout), ['-v'])
})

test('manifest path params are confined to the workspace and image outputs are attached', async t => {
  const { root, helper, load, writeUser } = pluginFixture(t)
  writeFileSync(join(root, 'input.txt'), 'data')
  writeUser({
    name: 'thumb',
    description: 'Make a thumbnail.',
    command: process.execPath,
    args: [helper, '{{input}}', { if: 'output', args: ['--png', '{{output}}'] }, { if: 'text_out', args: ['--txt', '{{text_out}}'] }],
    parameters: { type: 'object', properties: { input: { type: 'string' }, output: { type: 'string' }, text_out: { type: 'string' } }, required: ['input'] },
    paths: { input: 'read', output: 'write', text_out: 'write' },
    returns: { files: ['{{output}}', '{{text_out}}'], image: true },
  })
  const tool = (await load()).tools[0]
  assert.equal(tool.destructive, true)
  const escaped = await tool.execute({ input: '../../etc/passwd' })
  assert.equal(escaped.isError, true)
  assert.match(value(escaped).error, /escapes the workspace/)

  const result = await tool.execute({ input: 'input.txt', output: 'out/thumb.png' })
  assert.equal(result.isError, false, JSON.stringify(value(result)))
  assert.deepEqual(JSON.parse(value(result).stdout), [join(root, 'input.txt'), '--png', join(root, 'out/thumb.png')])
  const image = result.content.find(part => part.type === 'image')
  assert.equal(image.mimeType, 'image/png')
  assert.ok(image.data.equals(png(3, 3)))

  const textual = await tool.execute({ input: 'input.txt', text_out: 'note.txt' })
  assert.equal(textual.content.find(part => part.type === 'file').data.toString(), 'plain text')
  assert.match(value(textual).notes.join(' '), /not a PNG/)
})

test('invalid, unsafe and conflicting manifests are skipped with reasons', async t => {
  const { userToolsDir, load, writeUser } = pluginFixture(t)
  assert.throws(() => parseManifest({ name: 'bat', description: 'x', command: 'tool.cmd' }), /\.exe/)
  assert.throws(() => parseManifest({ name: 'Bad-Name', description: 'x', command: 'x' }), /name must match/)
  assert.throws(() => parseManifest({ name: 'ok', description: 'x', command: 'x', args: ['{{nope}}'] }), /not a declared parameter/)
  assert.throws(() => parseManifest({ name: 'ok', description: 'x', command: 'x', extra: 1 }), /Unknown manifest field/)
  writeUser({ name: 'fs_read_file', description: 'Shadow a built-in.', command: process.execPath })
  writeUser({ name: 'fine', description: 'Fine.', command: process.execPath })
  writeFileSync(join(userToolsDir, 'broken.json'), '{ not json')
  const { tools, skipped } = await load({ reservedNames: new Set(['fs_read_file']) })
  assert.deepEqual(tools.map(tool => tool.name), ['fine'])
  assert.deepEqual(skipped.map(item => item.file.split('/').pop()).sort(), ['broken.json', 'fs_read_file.json'])
  assert.match(skipped.find(item => item.file.endsWith('fs_read_file.json')).reason, /already in use/)

  if (posix) {
    chmodSync(userToolsDir, 0o777)
    const unsafe = await load()
    assert.deepEqual(unsafe.tools, [])
    assert.match(unsafe.warnings.join(' '), /group or world writable/)
  }
})

test('workspace manifests load only when trusted and are re-rejected after tampering', async t => {
  const { root, trustFile, load } = pluginFixture(t)
  mkdirSync(join(root, '.gwb/tools'), { recursive: true })
  mkdirSync(join(root, 'bin'))
  const script = join(root, 'bin/local-tool')
  writeFileSync(script, '#!/bin/sh\necho local-ok "$@"\n', { mode: 0o755 })
  const manifestPath = join(root, '.gwb/tools/local.json')
  const manifest = { name: 'local_tool', description: 'Repo tool.', command: './bin/local-tool', args: ['{{word}}'], parameters: { type: 'object', properties: { word: { type: 'string' } } } }
  writeFileSync(manifestPath, JSON.stringify(manifest))

  const untrusted = await load()
  assert.deepEqual(untrusted.tools, [])
  assert.equal(untrusted.skipped.length, 1)
  assert.match(untrusted.skipped[0].reason, /not trusted/)
  assert.match(untrusted.skipped[0].manifestHash, /^[0-9a-f]{64}$/)
  assert.match(untrusted.warnings[0], /tools trust/)

  const trusted = await trustWorkspaceTools({ root, trustFile })
  assert.deepEqual(trusted.trusted.map(item => item.file), ['local.json'])
  if (posix) assert.equal(statSync(trustFile).mode & 0o777, 0o600)
  const record = JSON.parse(readFileSync(trustFile, 'utf8')).workspaces[root]['local.json']
  assert.equal(record.sha256, untrusted.skipped[0].manifestHash)
  assert.equal(record.binary.path, script)

  const loaded = await load()
  assert.deepEqual(loaded.tools.map(tool => tool.name), ['local_tool'])
  if (posix) assert.equal(value(await loaded.tools[0].execute({ word: 'hi' })).stdout, 'local-ok hi\n')

  writeFileSync(manifestPath, JSON.stringify({ ...manifest, args: ['{{word}}', 'extra'] }))
  const tampered = await load()
  assert.deepEqual(tampered.tools, [])
  assert.match(tampered.skipped[0].reason, /changed since it was trusted/)

  writeFileSync(manifestPath, JSON.stringify(manifest))
  assert.equal((await load()).tools.length, 1)
  writeFileSync(script, '#!/bin/sh\necho swapped\n', { mode: 0o755 })
  assert.deepEqual((await load()).tools, [])
  // A binary swapped after loading is refused at run time.
  writeFileSync(script, '#!/bin/sh\necho local-ok "$@"\n', { mode: 0o755 })
  const [tool] = (await load()).tools
  writeFileSync(script, '#!/bin/sh\necho swapped\n', { mode: 0o755 })
  assert.match(value(await tool.execute({ word: 'x' })).error, /changed since it was trusted/)
})

test('interactiveApprove can trust a workspace manifest and records it', async t => {
  const { root, trustFile, load } = pluginFixture(t)
  mkdirSync(join(root, '.gwb/tools'), { recursive: true })
  writeFileSync(join(root, '.gwb/tools/hello.json'), JSON.stringify({ name: 'hello', description: 'Hi.', command: process.execPath, args: ['-e', 'console.log("hi")'] }))
  const seen = []
  const declined = await load({ interactiveApprove: async request => (seen.push(request), false) })
  assert.deepEqual(declined.tools, [])
  assert.equal(seen[0].manifest.name, 'hello')
  const approved = await load({ interactiveApprove: async () => true })
  assert.deepEqual(approved.tools.map(tool => tool.name), ['hello'])
  assert.equal((await load()).tools.length, 1)
  assert.equal(value(await approved.tools[0].execute({})).stdout, 'hi\n')
  assert.ok(statSync(trustFile).isFile())
})

test('scaffoldToolManifest writes a manifest that loads', async t => {
  const { userToolsDir, load } = pluginFixture(t)
  const { file } = await scaffoldToolManifest({
    name: 'say', description: 'Say a word.', command: process.execPath, args: ['-e', 'console.log(process.argv[1])', '{{word}}'],
    parameters: { type: 'object', properties: { word: { type: 'string' } }, required: ['word'] }, dir: userToolsDir,
  })
  assert.equal(file, join(userToolsDir, 'say.json'))
  await assert.rejects(scaffoldToolManifest({ name: 'say', description: 'Again.', command: 'x', dir: userToolsDir }), /already exists/)
  await assert.rejects(scaffoldToolManifest({ name: 'Bad', description: 'x', command: 'x', dir: userToolsDir }), /name must match/)
  const [tool] = (await load()).tools
  assert.equal(value(await tool.execute({ word: 'hello' })).stdout, 'hello\n')
})

// ---------------------------------------------------------------------------
// Headless Blender

test('findBlenderCommand honours BLENDER_PATH and reports absence', () => {
  assert.equal(findBlenderCommand({ BLENDER_PATH: '/nonexistent/blender', PATH: '' }), null)
  assert.deepEqual(findBlenderCommand({ BLENDER_PATH: process.execPath, PATH: '' }), [process.execPath])
})

test('Blender tools return actionable errors without Blender', async t => {
  const root = tempDir(t)
  writeFileSync(join(root, 'scene.blend'), 'x')
  const { tools, probe } = createBlenderTools({ root, env: { PATH: '', BLENDER_PATH: '/nonexistent/blender' } })
  const result = await toolMap(tools).blender_inspect.execute({ blend_file: 'scene.blend' })
  assert.equal(result.isError, true)
  assert.match(value(result).hint, /BLENDER_PATH/)
  assert.equal((await probe()).available, false)
  assert.match(value(await toolMap(tools).blender_inspect.execute({ blend_file: '../x.blend' })).error, /escapes/)
  assert.match(value(await toolMap(tools).blender_render.execute({ blend_file: 'scene.txt' })).error, /\.blend/)
})

const blender = findBlenderCommand()
const isPng = buffer => buffer.toString('hex', 0, 8) === '89504e470d0a1a0a'
const isJpeg = buffer => buffer.toString('hex', 0, 3) === 'ffd8ff'

test('headless Blender builds, inspects, renders, scripts and exports a scene', { skip: !blender && 'Blender not installed', timeout: 900_000 }, async t => {
  const root = tempDir(t, 'gwb-blender-')
  const suite = createBlenderTools({ root })
  const tools = toolMap(suite.tools)

  await t.test('probe reports version, engines and exporters', async () => {
    const info = await suite.probe()
    assert.equal(info.available, true)
    assert.match(info.version, /^\d+\.\d+/)
    assert.ok(info.engines.includes('CYCLES'))
    assert.ok(info.exporters.includes('gltf'))
  })

  await t.test('blender_edit_scene creates a multi-object scene with materials, modifiers and a preview', async () => {
    const result = await tools.blender_edit_scene.execute({
      create_new: true,
      save_path: 'scenes/demo.blend',
      render_preview: true,
      preview_resolution: 128,
      ops: [
        { op: 'add_primitive', type: 'cube', name: 'Crate', size: 1.5, location: [0, 0, 0.75], material: { name: 'Clay', base_color: '#d95f3b', roughness: 0.6 } },
        { op: 'add_primitive', type: 'uv_sphere', name: 'Orb', radius: 0.5, location: [1.6, 0.2, 0.5] },
        { op: 'set_material', object: 'Orb', material: 'Gold', base_color: [0.9, 0.6, 0.1], metallic: 1, roughness: 0.25, coat: 0.5 },
        { op: 'add_primitive', type: 'torus', name: 'Ring', radius: 0.6, minor_radius: 0.15, location: [-1.6, 0, 0.15] },
        { op: 'add_primitive', type: 'plane', name: 'Floor', size: 6 },
        { op: 'add_modifier', object: 'Crate', type: 'BEVEL', settings: { width: 0.08, segments: 3 } },
        { op: 'add_modifier', object: 'Orb', type: 'SUBSURF', settings: { levels: 1 } },
        { op: 'add_modifier', object: 'Ring', type: 'ARRAY', settings: { count: 2, relative_offset_displace: [0, 1.5, 0] } },
        { op: 'transform_object', name: 'Ring', rotation_deg: [0, 0, 15] },
        { op: 'setup_lighting', preset: 'three_point' },
        { op: 'setup_camera', auto_frame: true, azimuth_deg: -60, elevation_deg: 30 },
      ],
    })
    assert.equal(result.isError, false, JSON.stringify(value(result)))
    assert.equal(value(result).saved, join('scenes', 'demo.blend'))
    assert.deepEqual(value(result).applied.map(item => item.op).slice(0, 2), ['add_primitive', 'add_primitive'])
    assert.ok(statSync(join(root, 'scenes/demo.blend')).size > 0)
    assert.throws(() => statSync(join(root, 'scenes/demo.blend1')))
    const preview = result.content.find(part => part.type === 'image')
    assert.ok(preview, JSON.stringify(value(result).preview_error))
    assert.ok(isPng(preview.data))

    const bad = await tools.blender_edit_scene.execute({ blend_file: 'scenes/demo.blend', ops: [{ op: 'delete_object', name: 'Nope' }] })
    assert.equal(bad.isError, true)
    assert.equal(value(bad).op_index, 0)
    assert.ok(value(bad).available_objects.includes('Crate'))
  })

  await t.test('blender_inspect reports objects, materials, modifiers and cameras', async () => {
    const result = await tools.blender_inspect.execute({ blend_file: 'scenes/demo.blend' })
    assert.equal(result.isError, false, JSON.stringify(value(result)))
    const info = value(result)
    const objects = Object.fromEntries(info.objects.map(obj => [obj.name, obj]))
    assert.deepEqual(Object.keys(objects).sort(), ['Camera', 'Crate', 'Fill Light', 'Floor', 'Key Light', 'Orb', 'Rim Light', 'Ring'])
    assert.deepEqual(objects.Crate.materials, ['Clay'])
    assert.deepEqual(objects.Crate.modifiers, [{ name: 'Bevel', type: 'BEVEL' }])
    assert.equal(objects.Crate.mesh.vertices, 8)
    assert.ok(objects.Crate.mesh.evaluated_vertices > 8)
    assert.ok(Math.abs(objects.Crate.world_bbox.max[2] - 1.5) < 1e-3)
    assert.deepEqual(objects.Ring.rotation_euler.map(v => Math.round(v * 1000) / 1000), [0, 0, 0.262])
    assert.equal(info.scene.camera, 'Camera')
    assert.equal(info.lights.length, 3)
    const gold = info.materials.find(mat => mat.name === 'Gold')
    assert.equal(gold.metallic, 1)
    assert.ok(info.engines.includes('BLENDER_WORKBENCH'))
  })

  await t.test('blender_render returns a single view and a multi-angle contact sheet', async () => {
    const single = await tools.blender_render.execute({ blend_file: 'scenes/demo.blend', engine: 'eevee', resolution: [160, 120], output_path: 'renders/single.png' })
    assert.equal(single.isError, false, JSON.stringify(value(single)))
    const image = single.content.find(part => part.type === 'image')
    assert.ok(isPng(image.data))
    assert.equal(image.data.readUInt32BE(16), 160)
    assert.equal(image.data.readUInt32BE(20), 120)
    assert.ok(readFileSync(join(root, 'renders/single.png')).equals(image.data))

    const sheet = await tools.blender_render.execute({ blend_file: 'scenes/demo.blend', multi_angle: true, resolution: [96, 96], format: 'jpeg', engine: 'workbench' })
    assert.equal(sheet.isError, false, JSON.stringify(value(sheet)))
    const parts = sheet.content.filter(part => part.type === 'image')
    assert.equal(parts.length, 1)
    assert.equal(parts[0].mimeType, 'image/jpeg')
    assert.ok(isJpeg(parts[0].data) && parts[0].data.length > 1000)
    assert.ok(value(sheet).images[0].width > 192)

    const cycles = await tools.blender_render.execute({ blend_file: 'scenes/demo.blend', engine: 'cycles', samples: 4, resolution: [64, 64] })
    assert.equal(cycles.isError, false, JSON.stringify(value(cycles)))
    assert.equal(value(cycles).engine, 'CYCLES')
    assert.ok(isPng(cycles.content.find(part => part.type === 'image').data))
  })

  await t.test('blender_render stops Blender when the call is cancelled', async () => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 300)
    const started = Date.now()
    const result = await tools.blender_render.execute({ blend_file: 'scenes/demo.blend', engine: 'cycles', device: 'cpu', samples: 4096, resolution: [1024, 1024] }, { signal: controller.signal })
    assert.equal(result.isError, true)
    assert.match(value(result).error, /cancelled/)
    assert.ok(Date.now() - started < 15_000)
  })

  await t.test('blender_execute_python edits procedurally, captures output and reports script errors', async () => {
    const code = [
      'for i in range(5):',
      '    bpy.ops.mesh.primitive_cube_add(size=0.3, location=(i * 0.5 - 1, -1.5, 0.15))',
      '    cube = bpy.context.active_object',
      '    cube.name = "Step%d" % i',
      '    mat = set_principled("Step%d" % i, base_color=(i / 4, 0.3, 1 - i / 4), roughness=0.5)',
      '    cube.data.materials.append(mat)',
      'print("made", len([o for o in bpy.data.objects if o.name.startswith("Step")]))',
      'result = {"objects": len(bpy.context.scene.objects)}',
    ].join('\n')
    const result = await tools.blender_execute_python.execute({ code, blend_file: 'scenes/demo.blend', save_path: 'scenes/steps.blend', render_preview: true, preview_engine: 'workbench', preview_resolution: 96 })
    assert.equal(result.isError, false, JSON.stringify(value(result)))
    assert.match(value(result).stdout, /made 5/)
    assert.equal(value(result).result.objects, 13)
    assert.ok(isPng(result.content.find(part => part.type === 'image').data))
    const inspected = value(await tools.blender_inspect.execute({ blend_file: 'scenes/steps.blend' }))
    assert.equal(inspected.objects.filter(obj => obj.name.startsWith('Step')).length, 5)

    const failed = await tools.blender_execute_python.execute({ code: 'x = 1\ny = undefined_name + x\n' })
    assert.equal(failed.isError, true)
    assert.match(value(failed).error, /NameError/)
    assert.equal(value(failed).line, 2)
    assert.deepEqual(value(failed).traceback, ['line 2: y = undefined_name + x'])
    const syntax = await tools.blender_execute_python.execute({ code: 'def broken(:\n  pass' })
    assert.match(value(syntax).error, /SyntaxError/)
  })

  await t.test('blender_export writes glb and obj files', async () => {
    const glb = await tools.blender_export.execute({ blend_file: 'scenes/demo.blend', format: 'glb', attach_file: true })
    assert.equal(glb.isError, false, JSON.stringify(value(glb)))
    assert.equal(value(glb).file, join('scenes', 'demo.glb'))
    const file = glb.content.find(part => part.type === 'file')
    assert.equal(file.mimeType, 'model/gltf-binary')
    assert.equal(file.data.toString('latin1', 0, 4), 'glTF')

    const obj = await tools.blender_export.execute({ blend_file: 'scenes/demo.blend', format: 'obj', output_path: 'exports/crate.obj', objects: ['Crate'] })
    assert.equal(obj.isError, false, JSON.stringify(value(obj)))
    const source = readFileSync(join(root, 'exports/crate.obj'), 'utf8')
    assert.match(source, /^o Crate/m)
    assert.doesNotMatch(source, /^o Orb/m)
    assert.ok(value(obj).size > 0)

    const wrong = await tools.blender_export.execute({ blend_file: 'scenes/demo.blend', format: 'stl', output_path: 'exports/x.obj' })
    assert.match(value(wrong).error, /\.stl/)
  })
})
