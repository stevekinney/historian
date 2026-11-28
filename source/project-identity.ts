import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, fsyncSync, linkSync, openSync, readFileSync, readSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

const markerName = 'historian-clone-id'
const gitVariables = /^(GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|GRAFT_FILE|SHALLOW_FILE|REPLACE_REF_BASE|NO_REPLACE_OBJECTS|PREFIX|CONFIG(_COUNT|_PARAMETERS|_KEY_\d+|_VALUE_\d+)?))$/

export class ArchiveError extends Error {}

export type ProjectIdentity = {
  archiveId: string
  kind: 'git' | 'directory'
  projectRoot: string
  worktreeRoot: string
  branch: string | null
  commit: string | null
}

function code(error: unknown) {
  return error instanceof Error && 'code' in error ? error.code : undefined
}

function readMarker(path: string) {
  let descriptor: number
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    if (code(error) === 'ENOENT') return undefined
    throw error
  }
  try {
    const buffer = Buffer.alloc(37)
    const length = readSync(descriptor, buffer, 0, buffer.length, 0)
    const marker = buffer.toString('utf8', 0, length)
    if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(marker)) {
      throw new ArchiveError('historian_invalid_clone_marker')
    }
    return marker
  } finally {
    closeSync(descriptor)
  }
}

function cloneMarker(commonDirectory: string) {
  const path = join(commonDirectory, markerName)
  const existing = readMarker(path)
  if (existing) return existing
  const marker = randomUUID()
  const temporary = join(commonDirectory, markerName + '.' + marker)
  let descriptor: number
  try {
    descriptor = openSync(temporary, 'wx', 0o600)
  } catch (error) {
    if (['EACCES', 'EPERM', 'EROFS'].includes(String(code(error)))) {
      throw new ArchiveError('historian_clone_identity_read_only')
    }
    throw error
  }
  try {
    try {
      writeFileSync(descriptor, marker)
      fsyncSync(descriptor)
    } finally {
      closeSync(descriptor)
    }
    try {
      // The complete marker becomes visible in one operation, and only one writer wins.
      linkSync(temporary, path)
    } catch (error) {
      if (code(error) !== 'EEXIST') throw error
      const winner = readMarker(path)
      if (!winner) throw new ArchiveError('historian_clone_identity_changed')
      return winner
    }
    return marker
  } finally {
    unlinkSync(temporary)
  }
}

/** Resolves the clone's archive ID and the originating worktree and revision. */
export function resolveProject(directory: string): ProjectIdentity {
  if (!isAbsolute(directory)) throw new ArchiveError('historian_invalid_project_directory')
  const projectRoot = realpathSync(directory)
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !gitVariables.test(key)))
  env.LC_ALL = 'C'
  function git(...args: string[]) {
    return spawnSync('git', ['--no-optional-locks', '-C', projectRoot, ...args], {
      env, encoding: 'utf8', timeout: 2000,
    })
  }
  const repository = git(
    'rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel',
    '--absolute-git-dir', '--verify', '--quiet', 'HEAD^{commit}',
  )
  function archiveId(parts: string[]) {
    return createHash('sha256').update(JSON.stringify(['historian-project-v1', ...parts])).digest('hex')
  }
  if (repository.status !== 0 && repository.status !== 1) {
    if (repository.stderr && /^fatal: not a git repository\b/.test(repository.stderr)) {
      return { kind: 'directory', archiveId: archiveId(['directory', projectRoot]), projectRoot, worktreeRoot: projectRoot, branch: null, commit: null }
    }
    throw new ArchiveError('historian_git_identity_unavailable')
  }

  const [commonDirectory, topLevel, gitDirectory, commit, extra] =
    repository.stdout.replace(/\n$/, '').split('\n')
  if (!commonDirectory || !topLevel || !gitDirectory || extra !== undefined ||
      (repository.status === 0 && (!commit || !/^[\da-f]{40}(?:[\da-f]{24})?$/.test(commit)))) {
    throw new ArchiveError('historian_git_identity_unavailable')
  }
  const canonicalCommonDirectory = realpathSync(commonDirectory)
  const worktreeRoot = realpathSync(topLevel)
  const marker = cloneMarker(canonicalCommonDirectory)
  const head = readFileSync(join(gitDirectory, 'HEAD'), 'utf8').trim()
  return {
    kind: 'git',
    archiveId: archiveId(['git', canonicalCommonDirectory, marker]),
    projectRoot,
    worktreeRoot,
    branch: head.startsWith('ref: refs/heads/') ? head.slice('ref: refs/heads/'.length) : null,
    commit: repository.status === 0 ? commit ?? null : null,
  }
}
