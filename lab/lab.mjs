import { execFileSync } from 'node:child_process'
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'

const [action, directory, ...options] = process.argv.slice(2)
const flags = { pi: ['--no-session', '--print'], dsh: [], hermes: ['-Q', '-q'] }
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

try {
  if (action === 'prepare' && !options.length) {
    if (process.env.GIT_DIR || process.env.GIT_INDEX_FILE || process.env.GIT_WORK_TREE) {
      throw new Error('Prepare workspaces outside an existing Git operation')
    }
    mkdirSync(base) // Refuse to overwrite a previous attempt.
    for (const name of clients) {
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
  } else if (action === 'run' && directory && clients.includes(basename(base))) {
    const client = basename(base)
    const cwd = clients.includes(directory) ? join(import.meta.dirname, 'runs', client) : base
    const prompt = readFileSync(join(fixture, 'TASK.md'), 'utf8')
    if (!lstatSync(join(cwd, '.git')).isDirectory() || readFileSync(join(cwd, 'TASK.md'), 'utf8') !== prompt) {
      throw new Error('Expected a prepared lab repository')
    }
    const launcher = join(import.meta.dirname, '../integrations/gemini-web.mjs')
    execFileSync(process.execPath, [launcher, client, ...options, '--', ...flags[client], prompt],
      { cwd, stdio: ['ignore', 'inherit', 'inherit'] })
    check(cwd)
  } else if (action === 'check' && directory && !options.length) {
    check(base)
  } else {
    throw new Error('Usage: node lab/lab.mjs prepare [new-directory] | run pi|dsh|hermes [--model ID] [--thinking LEVEL] | check <repository>')
  }
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
