import { afterEach, beforeEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { PNG } from 'pngjs'
import { openArchive } from '../source/archive'
import { archiveFilename } from '../source/archive-storage'
import { resolveProject } from '../source/project-identity'

let fixture: string
let data: string
const context = { sessionId: 'session-1', toolUseId: 'tool-1', operation: 'record_note' } as const

beforeEach(() => {
  fixture = realpathSync(mkdtempSync(join(tmpdir(), 'historian-archive-')))
  data = join(fixture, 'data')
})
afterEach(() => rmSync(fixture, { force: true, recursive: true }))

function git(directory: string, ...args: string[]) {
  const result = Bun.spawnSync(['git', '-C', directory, ...args], {
    env: { ...process.env, GIT_CONFIG_COUNT: '0', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    stdout: 'pipe', stderr: 'pipe',
  })
  if (result.exitCode !== 0) throw new Error(result.stderr.toString())
  return result.stdout.toString().trim()
}

function repository(path: string) {
  mkdirSync(path, { recursive: true })
  git(path, 'init', '--initial-branch=trunk')
  git(path, '-c', 'user.name=Historian', '-c', 'user.email=historian@example.invalid', 'commit', '--allow-empty', '-m', 'Fixture')
}

function open(directory: string) {
  const archive = openArchive(data, resolveProject(directory, data))
  return { ...archive, [Symbol.dispose]: archive.close }
}

test('git init retains evidence, retry keys, and archive identity after the first commit', () => {
  const checkout = join(fixture, 'checkout')
  const linked = join(fixture, 'linked')
  const clone = join(fixture, 'clone')
  mkdirSync(checkout)
  const previous = note(checkout, 'Pre-Git evidence.')
  repository(checkout)
  expect(note(checkout, 'Pre-Git evidence.')).toEqual(previous)
  const current = note(checkout, 'Git evidence.', 'tool-2')
  expect(current.archiveId).toBe(previous.archiveId)
  expect(current.commit).toBe(git(checkout, 'rev-parse', 'HEAD'))
  expect(previous.commit).toBeNull()
  git(checkout, 'worktree', 'add', '-b', 'linked-branch', linked)
  git(fixture, 'clone', checkout, clone)
  using fromLinked = open(linked)
  using fromClone = open(clone)
  expect(fromLinked.history().map(row => row.receipt)).toEqual([previous, current])
  expect(fromClone.history()).toEqual([])
  expect(fromClone.status().archiveId).not.toBe(previous.archiveId)

  renameSync(checkout, join(fixture, 'old-checkout'))
  git(fixture, 'clone', clone, checkout)
  using replacement = open(checkout)
  expect(replacement.history()).toEqual([])
  expect(replacement.status().archiveId).not.toBe(previous.archiveId)
})

test('cloning into a previously recorded empty directory does not adopt its history', () => {
  const origin = join(fixture, 'origin')
  const checkout = join(fixture, 'checkout')
  repository(origin)
  mkdirSync(checkout)
  const previous = note(checkout, 'Directory-only evidence.')
  git(fixture, 'clone', origin, checkout)
  using fromClone = open(checkout)
  expect(fromClone.status().archiveId).not.toBe(previous.archiveId)
  expect(fromClone.history()).toEqual([])
})

test('a separate Git directory retains lineage for its linked worktrees', () => {
  const checkout = join(fixture, 'checkout')
  const linked = join(fixture, 'linked')
  mkdirSync(checkout)
  const previous = note(checkout, 'Pre-Git evidence.')
  git(checkout, 'init', '--separate-git-dir', join(fixture, 'metadata'))
  git(checkout, '-c', 'user.name=Historian', '-c', 'user.email=historian@example.invalid', 'commit', '--allow-empty', '-m', 'Fixture')
  expect(resolveProject(checkout, data).archiveId).toBe(previous.archiveId)
  git(checkout, 'worktree', 'add', '-b', 'linked-branch', linked)
  using fromLinked = open(linked)
  expect(fromLinked.history().map(row => row.receipt)).toEqual([previous])
})

test('a second Git identity in the same directory cannot adopt an archive already claimed', () => {
  const checkout = join(fixture, 'checkout')
  mkdirSync(checkout)
  const previous = note(checkout, 'Evidence for the original project.')
  git(checkout, 'init')
  expect(resolveProject(checkout, data).archiveId).toBe(previous.archiveId)
  renameSync(join(checkout, '.git'), join(fixture, 'previous-git'))
  git(checkout, 'init')
  using replacement = open(checkout)
  expect(replacement.status().archiveId).not.toBe(previous.archiveId)
  expect(replacement.history()).toEqual([])
})

test('preserves a Git archive that already exists when directory history is separate', () => {
  const checkout = join(fixture, 'checkout')
  mkdirSync(checkout)
  const previous = note(checkout, 'Original directory history.')
  repository(checkout)
  const identity = resolveProject(checkout)
  const legacy = openArchive(data, identity)
  let existing
  try {
    existing = legacy.record('record_note', legacy.bind({ ...context, projectRoot: checkout }), 'Existing Git history.')
  } finally {
    legacy.close()
  }
  using current = open(checkout)
  expect(current.history().map(row => row.receipt.id)).toEqual([existing.id])
  expect(current.status().archiveId).not.toBe(previous.archiveId)
})

function note(directory: string, text: string, toolUseId: string = context.toolUseId) {
  using archive = open(directory)
  const token = archive.bind({ ...context, projectRoot: directory, toolUseId })
  return archive.record('record_note', token, text)
}

test('linked worktrees share events and preserve worktree provenance while same-name clones isolate history', () => {
  const origin = join(fixture, 'origin')
  const checkout = join(fixture, 'one', 'application')
  const clone = join(fixture, 'two', 'application')
  const linked = join(fixture, 'linked')
  repository(origin)
  for (const path of [checkout, clone]) {
    mkdirSync(dirname(path))
    git(fixture, 'clone', origin, path)
  }
  git(checkout, 'worktree', 'add', '-b', 'experiment', linked)
  git(linked, '-c', 'user.name=Historian', '-c', 'user.email=historian@example.invalid', 'commit', '--allow-empty', '-m', 'Experiment')
  const nested = join(linked, 'nested')
  const alias = join(fixture, 'alias')
  mkdirSync(nested)
  symlinkSync(linked, alias)

  const first = note(checkout, 'Original choice.')
  const second = note(nested, 'Experiment.', 'tool-2')
  const independent = note(clone, 'Independent choice.')
  using fromCheckout = open(checkout)
  using fromAlias = open(alias)
  using fromClone = open(clone)
  expect(first.archiveId).toBe(second.archiveId)
  expect(first.archiveId).not.toBe(independent.archiveId)
  expect(first.commit).toBe(independent.commit)
  expect(second).toMatchObject({
    branch: 'experiment', projectRoot: nested, worktreeRoot: linked,
    commit: git(linked, 'rev-parse', 'HEAD'),
  })
  expect(fromCheckout.history()).toEqual(fromAlias.history())
  expect(fromAlias.history().map(row => row.receipt.id)).toEqual([first.id, second.id])
  expect(fromClone.history().map(row => row.receipt.id)).toEqual([independent.id])
  const foreignBinding = fromCheckout.bind({ ...context, projectRoot: checkout })
  expect(() => fromClone.record('record_note', foreignBinding, 'Cross project.')).toThrow('historian_context_unavailable')
  expect(() => fromAlias.record('record_note', foreignBinding, 'Wrong worktree.')).toThrow('historian_context_unavailable')
})

test('handles markers, moved or replaced clones, nested repositories, and unborn or detached HEAD', () => {
  const checkout = join(fixture, 'checkout')
  repository(checkout)
  const original = resolveProject(checkout)
  const moved = join(fixture, 'moved')
  renameSync(checkout, moved)
  expect(resolveProject(moved).archiveId).not.toBe(original.archiveId)
  git(fixture, 'clone', moved, checkout)
  expect(resolveProject(checkout).archiveId).not.toBe(original.archiveId)
  copyFileSync(join(moved, '.git', 'historian-clone-id'), join(checkout, '.git', 'historian-clone-id'))
  expect(resolveProject(checkout).archiveId).not.toBe(resolveProject(moved).archiveId)

  const nested = join(checkout, 'nested')
  mkdirSync(nested)
  git(nested, 'init', '--initial-branch=unborn')
  expect(resolveProject(nested)).toMatchObject({ kind: 'git', branch: 'unborn', commit: null, worktreeRoot: nested })
  expect(resolveProject(nested).archiveId).not.toBe(resolveProject(checkout).archiveId)
  git(checkout, 'switch', '--detach', 'HEAD')
  expect(resolveProject(checkout)).toMatchObject({ branch: null, commit: original.commit })
})

test('a submodule uses its own common directory and unmarked read-only Git metadata fails closed', () => {
  const checkout = join(fixture, 'checkout')
  const origin = join(fixture, 'component-repository')
  repository(checkout)
  repository(origin)
  git(checkout, '-c', 'protocol.file.allow=always', 'submodule', 'add', origin, 'component')
  const submodule = join(checkout, 'component')
  expect(resolveProject(submodule).archiveId).not.toBe(resolveProject(checkout).archiveId)

  const metadata = join(origin, '.git')
  chmodSync(metadata, 0o500)
  try {
    expect(() => resolveProject(origin)).toThrow('historian_clone_identity_read_only')
  } finally {
    chmodSync(metadata, 0o700)
  }

  const marked = resolveProject(origin)
  chmodSync(metadata, 0o500)
  try {
    expect(resolveProject(origin)).toEqual(marked)
  } finally {
    chmodSync(metadata, 0o700)
  }
})

test('directory projects use canonical paths and an explicit Git path cannot redirect discovery', () => {
  const plain = join(fixture, 'plain')
  const other = join(fixture, 'other')
  const alias = join(fixture, 'alias')
  mkdirSync(plain)
  repository(other)
  symlinkSync(plain, alias)
  expect(resolveProject(plain)).toMatchObject({ kind: 'directory', commit: null })
  expect(resolveProject(plain)).toEqual(resolveProject(alias))
  const probe = Bun.spawnSync(['bun', '-e',
    "import {resolveProject} from './source/project-identity'; console.log(resolveProject(process.argv[1]).kind)", plain],
    { env: { ...process.env, GIT_DIR: join(other, '.git') } })
  expect(probe.exitCode).toBe(0)
  expect(probe.stdout.toString().trim()).toBe('directory')
})

test('rejects expired, consumed and wrong-operation tokens and detects conflicting source replays', () => {
  using archive = open(fixture)
  const input = { ...context, projectRoot: fixture }
  const expired = archive.bind(input, 1)
  expect(() => archive.record('record_note', expired, 'Note', { now: 300_001 })).toThrow('historian_context_unavailable')
  const token = archive.bind(input)
  expect(() => archive.record('save_image', token, 'screen.png')).toThrow('historian_context_unavailable')
  const receipt = archive.record('record_note', token, 'Note')
  expect(() => archive.record('record_note', token, 'Note')).toThrow('historian_context_unavailable')
  expect(archive.record('record_note', archive.bind(input), 'Note')).toEqual(receipt)
  expect(() => archive.record('record_note', archive.bind(input), 'Different note')).toThrow('historian_source_conflict')
  expect(archive.status()).toMatchObject({ observations: 1, pending: 1 })
})

test('image bytes deduplicate per archive and pause and confirmed purge isolate other histories', () => {
  const other = join(fixture, 'other')
  mkdirSync(other)
  const pixels = new PNG({ width: 2, height: 1 })
  pixels.data.fill(255)
  const image = PNG.sync.write(pixels)
  writeFileSync(join(fixture, 'screen.png'), image)
  writeFileSync(join(other, 'screen.png'), image)
  const separate = join(tmpdir(), 'historian-outside-' + crypto.randomUUID() + '.png')
  writeFileSync(separate, image)
  try {
    symlinkSync(separate, join(fixture, 'escape.png'))
    using archive = open(fixture)
    using foreign = open(other)
    const input = { ...context, projectRoot: fixture, operation: 'save_image' as const }
    const token = archive.bind(input)
    expect(() => archive.record('save_image', token, 'escape.png')).toThrow('image_outside_project')
    const first = archive.record('save_image', token, 'screen.png')
    archive.record('save_image', archive.bind({ ...input, toolUseId: 'tool-2' }), 'screen.png', { caption: 'Same bytes' })
    foreign.record('save_image', foreign.bind({ ...input, projectRoot: other }), 'screen.png')
    rmSync(join(fixture, 'screen.png'))
    expect(archive.record('save_image', archive.bind(input), 'screen.png')).toEqual(first)
    using database = new Database(archiveFilename(data, first.archiveId), { readonly: true })
    const blobs = database.query<{ bytes: Uint8Array }, []>('SELECT bytes FROM images').all()
    expect(blobs.map(blob => Buffer.from(blob.bytes))).toEqual([Buffer.from(image)])
    const stale = archive.bind({ ...context, projectRoot: fixture, toolUseId: 'stale' })
    archive.setPaused(true)
    expect(() => archive.bind(input)).toThrow('historian_archive_paused')
    archive.setPaused(false)
    expect(() => archive.record('record_note', stale, 'Stale')).toThrow('historian_context_unavailable')
    expect(() => archive.purge(foreign.status().archiveId)).toThrow('historian_purge_confirmation_required')
    archive.purge(first.archiveId)
    expect(archive.status()).toMatchObject({ paused: true, observations: 0, pending: 0 })
    expect(database.query('SELECT count(*) AS count FROM images').get()).toEqual({ count: 0 })
    expect(foreign.history()).toHaveLength(1)
  } finally {
    rmSync(separate)
  }
})


test('local archive management requires the matching ID and persists purge', () => {
  const receipt = note(fixture, 'Owner-managed note.')
  const host = resolve('source/host.ts')
  function manage(...args: string[]) {
    return Bun.spawnSync(['bun', host, 'manage', ...args], {
      cwd: fixture, env: { ...process.env, HISTORIAN_DATA_DIRECTORY: data },
      stdout: 'pipe', stderr: 'pipe',
    })
  }
  expect(manage('purge', 'different-archive').exitCode).not.toBe(0)
  using archive = open(fixture)
  expect(archive.status()).toMatchObject({ paused: false, observations: 1 })
  expect(manage('purge', receipt.archiveId).exitCode).toBe(0)
  expect(archive.status()).toMatchObject({ paused: true, observations: 0, pending: 0 })
})
