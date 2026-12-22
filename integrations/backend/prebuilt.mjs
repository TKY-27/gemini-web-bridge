import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const release = 'v0.1.0-beta.2'
const buildInputsSha256 = 'dcc9bf8a1f191ab8844e7e64e2023bc79d14cf5ff70a3716b6488bb3955c870c'
const archiveHashes = {
  'darwin-amd64': '7c3d68495cf52e905adc583be44415b7fcf89c22f4cb33052be110ee1955366f',
  'darwin-arm64': '3a6281094fb15e79eea2f817dc5bdd99ba1bae1f93d5e7ee286a24419d839a2f',
  'linux-amd64': '76ee92b4b7f46ab471e42b006f9e32d59cdd1e1e266364f4e2e7bfdfbd196013',
  'linux-arm64': '26fec4393092c771780912a80e2bd3a6e10bd0f774da16bc4952161644039838',
}
const platform = process.platform + '-' + (process.arch === 'x64' ? 'amd64' : process.arch)
const sha256 = data => createHash('sha256').update(data).digest('hex')
const inputs = ['build.sh', 'task-thinking.patch'].map(name => readFileSync(join(import.meta.dirname, name)))
if (!archiveHashes[platform] || sha256(Buffer.concat(inputs)) !== buildInputsSha256) {
  throw new Error('No matching prebuilt backend. Omit PREBUILT=1 to build from source.')
}

const bin = join(import.meta.dirname, '../../bin')
mkdirSync(bin, { recursive: true })
const work = mkdtempSync(join(bin, '.download-'))
try {
  const archive = join(work, 'backend.tar.gz')
  const url = 'https://github.com/TKY-27/gemini-web-bridge/releases/download/' + release +
    '/gemini-web2api-' + platform + '.tar.gz'
  console.log('Downloading', url)
  execFileSync('curl', ['-qfsSL', '--proto', '=https', '--max-time', '300', '-o', archive, url], { stdio: 'inherit' })
  if (sha256(readFileSync(archive)) !== archiveHashes[platform]) throw new Error('Backend checksum mismatch.')
  const file = join(work, 'gemini-web2api')
  execFileSync('tar', ['-xzf', archive, '-C', work, 'gemini-web2api'])
  renameSync(file, join(bin, 'gemini-web2api'))
} finally {
  rmSync(work, { recursive: true, force: true })
}
