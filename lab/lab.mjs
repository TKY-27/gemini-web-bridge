import { execFileSync, fork } from 'node:child_process'
import { once } from 'node:events'
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { parseArgs } from 'node:util'

const [action, directory, ...options] = process.argv.slice(2)
const flags = {
  pi: ['--no-session', '--print'], dsh: [], hermes: ['-Q', '-q'],
  codex: ['exec', '--ephemeral'], opencode: ['run', '--title', 'Schedule merge'],
  vibe: ['-p'], aider: ['--no-auto-commits', 'windows.mjs', 'windows.test.mjs', '--message'],
}
const clients = Object.keys(flags)
const fixture = join(import.meta.dirname, 'fixture')
const base = resolve(directory ?? join(import.meta.dirname, 'runs'))

function run(cwd, command, ...args) {
  execFileSync(command, args, { cwd, stdio: 'inherit', timeout: 15000 })
}

function check(root) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'gwb-grade-')))
  try {
    const source = join(root, 'windows.mjs')
    if (!lstatSync(source).isFile()) throw new Error('Expected a regular windows.mjs')
    copyFileSync(source, join(dir, 'windows.mjs'))
    copyFileSync(join(import.meta.dirname, 'grade.mjs'), join(dir, 'grade.mjs'))
    execFileSync(process.execPath, ['--permission', '--allow-fs-read=' + dir, 'grade.mjs'],
      { cwd: dir, env: {}, stdio: 'inherit', timeout: 15000 })
  } finally {
    rmSync(dir, { recursive: true })
  }
}

function prepare(base, names) {
  if (process.env.GIT_DIR || process.env.GIT_INDEX_FILE || process.env.GIT_WORK_TREE) {
    throw new Error('Prepare workspaces outside an existing Git operation')
  }
  mkdirSync(base) // Refuse to overwrite a previous attempt.
  for (const name of names) {
    const root = join(base, name)
    mkdirSync(root)
    for (const file of ['TASK.md', 'package.json', 'windows.mjs', 'windows.test.mjs.in']) {
      copyFileSync(join(fixture, file), join(root, file.replace(/\.in$/, '')))
    }
    run(root, 'git', 'init', '-q')
    run(root, 'git', 'add', 'TASK.md', 'package.json', 'windows.mjs', 'windows.test.mjs')
    run(root, 'git', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      'commit', '-qm', 'Reproduce nested availability window failure')
    console.log(root)
  }
}

async function trial(cwd, options) {
  const client = basename(cwd)
  const prompt = readFileSync(join(fixture, 'TASK.md'), 'utf8')
  if (!lstatSync(join(cwd, '.git')).isDirectory() || readFileSync(join(cwd, 'TASK.md'), 'utf8') !== prompt) {
    throw new Error('Expected a prepared lab repository')
  }
  const launcher = join(import.meta.dirname, '../integrations/gemini-web.mjs')
  if (options.includes('--')) throw new Error('Client arguments are fixed for the lab task')
  const start = performance.now()
  const child = fork(launcher, [client, ...options, '--', ...flags[client], prompt],
    { cwd, stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      env: { ...process.env, GEMINI_WEB_LAB: '1', GEMINI_WEB_FALLBACK: '0' } })
  let metrics
  child.once('message', report => { metrics = report })
  const [exitCode, signal] = await once(child, 'close')
  const elapsedMs = Number((performance.now() - start).toFixed(3))
  const report = { client, ...metrics, elapsedMs, exitCode, signal, grade: 'skipped' }
  if (exitCode === 0 && metrics?.success > 0) {
    try {
      check(cwd)
      report.grade = 'passed'
    } catch (error) {
      console.error(error.message)
      report.grade = 'failed'
    }
  } else if (exitCode === 0) console.error('No successful request through the gateway for the selected model')
  if (report.grade !== 'passed') process.exitCode = 1
  console.log('\n' + JSON.stringify(report))
  return report
}

async function compare() {
  const { values } = parseArgs({ args: options, options: {
    clients: { type: 'string' }, models: { type: 'string' }, thinking: { type: 'string' },
  } })
  const names = values.clients?.split(',') ?? []
  const models = values.models?.split(',') ?? []
  if (!names.length || !models.length || names.some(name => !clients.includes(name)) ||
      models.some(id => !/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(id)) ||
      new Set(names).size !== names.length || new Set(models).size !== models.length) {
    throw new Error('Choose distinct clients and model IDs with --clients pi,codex --models ID,ID')
  }
  mkdirSync(base)
  for (const [i, model] of models.entries()) {
    const round = join(base, String(i + 1))
    prepare(round, names)
    const args = ['--model', model]
    if (values.thinking !== undefined) args.push('--thinking', values.thinking)
    for (const name of names) {
      const result = await trial(join(round, name), args)
      writeFileSync(join(round, name + '.json'), JSON.stringify({ model, ...result }) + '\n', { flag: 'wx' })
      if (result.grade === 'skipped') throw new Error('Stopping comparison after an ungraded run')
    }
  }
}

try {
  if (action === 'prepare' && !options.length) {
    prepare(base, clients)
  } else if (action === 'compare' && directory) {
    await compare()
  } else if (action === 'run' && directory && clients.includes(basename(base))) {
    await trial(clients.includes(directory) ? join(import.meta.dirname, 'runs', directory) : base, options)
  } else if (action === 'check' && directory && !options.length) {
    check(base)
  } else {
    throw new Error('Usage: node lab/lab.mjs prepare [new-directory] | run ' + clients.join('|') +
      ' [--model ID] [--thinking LEVEL] | check <repository> | compare <new-directory> --clients LIST --models LIST [--thinking LEVEL]')
  }
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
