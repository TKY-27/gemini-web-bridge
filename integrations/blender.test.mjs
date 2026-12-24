import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const script = join(import.meta.dirname, 'blender.mjs')

function fixture(t) {
  const folder = mkdtempSync(join(tmpdir(), 'blender test-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const run = (request, input = 'n\n') => {
    writeFileSync(join(folder, 'blender-request.json'), JSON.stringify(request))
    return spawnSync(process.execPath, [script, folder], { input, encoding: 'utf8', timeout: 30000 })
  }
  return { folder, run }
}

test('Blender accepts only a local scene and a fixed action, and cancellation produces no output', t => {
  const { folder, run } = fixture(t)
  const scene = 'Scene 1.blend'
  writeFileSync(join(folder, scene), 'fixture')
  symlinkSync(scene, join(folder, 'link.blend'))
  for (const [request, message] of [
    [{ action: 'inspect', scene: '../test.blend' }, /filename/],
    [{ action: 'inspect', scene: 'link.blend' }, /regular file/],
    [{ action: 'inspect', scene, python: 'print(1)' }, /Unexpected/],
    [{ action: 'render', scene, frame: '1' }, /frame/],
    [{ action: 'exec', scene }, /inspect or render/],
  ]) {
    const result = run(request)
    assert.equal(result.status, 1)
    assert.match(result.stderr, message)
  }
  const result = run({ action: 'inspect', scene })
  assert.equal(result.status, 0)
  assert.match(result.stdout, /Run once/)
  assert.ok(!readdirSync(folder).some(name => name.startsWith('blender-result-')))
})

test('headless Blender renders a selected frame to a new folder', { skip: process.env.RUN_BLENDER !== '1' }, t => {
  const { folder, run } = fixture(t)
  const scene = 'Scene 1.blend'
  const setup = spawnSync('blender', ['-b', '--factory-startup', '--offline-mode', '--python-exit-code', '1',
    '--python-expr', `import bpy
s = bpy.context.scene
s.render.engine = "CYCLES"
s.cycles.samples = 1
s.render.resolution_x = s.render.resolution_y = 64
bpy.ops.wm.save_as_mainfile(filepath=${JSON.stringify(join(folder, scene))})`], { encoding: 'utf8' })
  assert.equal(setup.status, 0, setup.stderr)
  const result = run({ action: 'render', scene, frame: 3 }, 'y\n')
  assert.equal(result.status, 0, result.stdout + result.stderr)
  const output = join(folder, readdirSync(folder).find(name => name.startsWith('blender-result-')))
  const data = JSON.parse(readFileSync(join(output, 'result.json')))
  assert.equal(data.frame, 3)
  assert.ok(data.objects.some(obj => obj.name === 'Cube'))
  assert.equal(readFileSync(join(output, 'preview.png')).toString('hex', 0, 8), '89504e470d0a1a0a')
})
