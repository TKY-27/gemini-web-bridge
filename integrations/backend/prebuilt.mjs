import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const release = 'v0.4.0'
const buildInputsSha256 = '88d78f3341478168bfffa04e5ec0bc4d7c7da2a71224208dc4945af9126f938d'
const archiveHashes = {
  'darwin-amd64': 'bf6dcb4d78c7f07435776057685e4d47df83ad5e30dcd55afc3d097d4f1ad89e',
  'darwin-arm64': 'b230730bcb4b2ae4757277de8cb3b76a3e6ba1ccf8164764b3b54948df4d1564',
  'linux-amd64': '4f799251bbeb6cf293137688a69d0365483024f8a36851b8262ba23c1b6d7158',
  'linux-arm64': '6a19c566eaedac0a2c9a5da482be22277cfc62cb31f4206c487888e624ff7ed5',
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
