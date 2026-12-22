import { execFileSync } from 'node:child_process'

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8' }).trim()
}

const releaseTag = /^v(\d+)\.(\d+)\.(\d+)(?:-(alpha|beta|rc)\.(\d+))?$/
const stageOrder = ['alpha', 'beta', 'rc', 'stable']

function versionParts(tag) {
  const [, major, minor, patch, stage = 'stable', number = '0'] = releaseTag.exec(tag)
  return [Number(major), Number(minor), Number(patch), stageOrder.indexOf(stage), Number(number)]
}

function newestFirst(left, right) {
  const a = versionParts(left)
  const b = versionParts(right)
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return b[i] - a[i]
  }
  return 0
}

function releaseTarget(head) {
  const localTags = git('tag', '--points-at', head).split('\n')
  const installed = localTags.filter(tag => releaseTag.test(tag)).sort(newestFirst)[0]
  if (!installed) throw new Error('Detached HEAD is not a release tag.')

  const includePrereleases = installed.includes('-')
  const releases = new Map()
  for (const line of git('ls-remote', '--tags', 'origin', 'v*').split('\n')) {
    const [sha, ref] = line.split('\trefs/tags/')
    // Git lists the commit of an annotated tag after the tag object, with a ^{} suffix.
    const tag = ref?.replace(/\^\{\}$/, '')
    if (!releaseTag.test(tag)) continue
    if (!includePrereleases && tag.includes('-')) continue
    releases.set(tag, sha)
  }
  if (releases.get(installed) !== head) throw new Error('The installed tag is missing or changed on origin.')
  const latest = [...releases.keys()].sort(newestFirst)[0]
  return { ref: 'refs/tags/' + latest, sha: releases.get(latest), changed: installed !== latest }
}

export function inspectCheckout() {
  const head = git('rev-parse', 'HEAD')
  const branch = git('branch', '--show-current')
  if (!branch) return { head, branch, ...releaseTarget(head) }
  if (branch !== 'main') throw new Error('Switch to main or a release tag before updating.')

  const ref = 'refs/heads/main'
  const [sha] = git('ls-remote', '--exit-code', 'origin', ref).split(/\s/)
  return { head, branch, ref, sha, changed: head !== sha }
}

export function verifyCheckout({ head, branch }) {
  const moved = git('rev-parse', 'HEAD') !== head || git('branch', '--show-current') !== branch
  if (moved || git('status', '--porcelain', '--untracked-files=normal')) {
    throw new Error('Checkout changed or has local files. Save your work before running make update.')
  }
}

export function fetchTarget(checkout) {
  verifyCheckout(checkout)
  const { changed, head, branch, ref, sha } = checkout
  if (!changed) return
  const refspec = branch ? ref : ref + ':' + ref
  git('fetch', '--no-tags', 'origin', refspec)
  if (git('rev-parse', 'FETCH_HEAD^{commit}') !== sha) throw new Error('Remote changed. Check again.')
  if (branch && git('merge-base', head, sha) !== head) {
    throw new Error('Local main cannot fast-forward to origin/main. Resolve the divergence manually.')
  }
}

export function advanceCheckout(checkout) {
  verifyCheckout(checkout)
  const { head, sha, branch } = checkout
  if (head === sha) return
  if (branch) git('merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', sha)
  else git('checkout', '--detach', '--no-overwrite-ignore', sha)
}

export function integrationFile(sha, name) {
  return execFileSync('git', ['show', sha + ':integrations/' + name])
}
