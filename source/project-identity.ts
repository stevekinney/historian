import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

const markerName = 'historian-clone-id'
const cloneMarkerPattern = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/
const archivePattern = /^[\da-f]{64}$/
const lineagePattern = /^(\d+:\d+:\d+):([\da-f]{64})$/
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

function readMarker(path: string, pattern: RegExp) {
  let descriptor: number
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    if (code(error) === 'ENOENT') return undefined
    throw error
  }
  try {
    const buffer = Buffer.alloc(257)
    const length = readSync(descriptor, buffer, 0, buffer.length, 0)
    const marker = buffer.toString('utf8', 0, length)
    if (length === buffer.length || !pattern.test(marker)) {
      throw new ArchiveError('historian_invalid_clone_marker')
    }
    return marker
  } finally {
    closeSync(descriptor)
  }
}

function setMarker(path: string, pattern: RegExp, marker: string) {
  const existing = readMarker(path, pattern)
  if (existing) return existing
  const temporary = path + '.' + randomUUID()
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
      const winner = readMarker(path, pattern)
      if (!winner) throw new ArchiveError('historian_clone_identity_changed')
      return winner
    }
    return marker
  } finally {
    unlinkSync(temporary)
  }
}

function archiveId(parts: string[]) {
  return createHash('sha256').update(JSON.stringify(['historian-project-v1', ...parts])).digest('hex')
}

function lineageDirectory(dataDirectory: string) {
  if (!isAbsolute(dataDirectory)) throw new ArchiveError('historian_invalid_archive_location')
  const lineage = join(dataDirectory, 'lineage')
  mkdirSync(lineage, { recursive: true, mode: 0o700 })
  return lineage
}

function lineageArchive(dataDirectory: string, lineage: string, root: string, gitId?: string, canAdopt?: () => boolean) {
  const { dev, ino, birthtimeNs } = statSync(root, { bigint: true })
  const fingerprint = [dev, ino, birthtimeNs].join(':')
  function readOrSet(id: string) {
    const [, owner, archive] = lineagePattern.exec(setMarker(join(lineage, id), lineagePattern, fingerprint + ':' + (gitId ?? id)))!
    return { owner, archive }
  }
  let directoryId = archiveId(['directory', root])
  let selected = readOrSet(directoryId)
  if (selected.owner !== fingerprint) {
    directoryId = archiveId(['directory', root, fingerprint])
    selected = readOrSet(directoryId)
    if (selected.owner !== fingerprint) throw new ArchiveError('historian_directory_identity_changed')
  }
  if (!gitId) return selected.archive
  // An independently opened Git archive already has its own history. A
  // directory archive can be adopted at most once, by this exact Git identity.
  if (selected.archive !== directoryId) return gitId
  const claim = join(lineage, directoryId + '.git')
  const previous = readMarker(claim, archivePattern)
  if (previous) return previous === gitId ? directoryId : gitId
  if (existsSync(join(dataDirectory, 'projects', gitId, 'history.sqlite')) || !canAdopt?.()) return gitId
  return setMarker(claim, archivePattern, gitId) === gitId ? directoryId : gitId
}

function beganWithGitInit(commonDirectory: string, isUnborn: boolean, hasRemote: () => boolean) {
  try {
    const descriptor = openSync(join(commonDirectory, 'logs', 'HEAD'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const buffer = Buffer.alloc(4096)
      const length = readSync(descriptor, buffer, 0, buffer.length, 0)
      const firstEntry = buffer.toString('utf8', 0, length).split('\n', 1)[0]
      const action = firstEntry?.split('\t', 2)[1]
      if (action?.startsWith('clone:')) return false
      if (action?.startsWith('commit (initial):')) return true
    } finally {
      closeSync(descriptor)
    }
  } catch (error) {
    if (code(error) !== 'ENOENT') throw error
  }
  return isUnborn && !hasRemote()
}

/** The environment for asking Git about a directory, without the variables that would point it at another repository. */
export function gitEnvironment() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !gitVariables.test(key)))
  env.LC_ALL = 'C'
  return env
}

/** Resolves the clone's archive ID and the originating worktree and revision. */
export function resolveProject(directory: string, dataDirectory?: string): ProjectIdentity {
  if (!isAbsolute(directory)) throw new ArchiveError('historian_invalid_project_directory')
  const projectRoot = realpathSync(directory)
  const env = gitEnvironment()
  function git(...args: string[]) {
    return spawnSync('git', ['--no-optional-locks', '-C', projectRoot, ...args], {
      env, encoding: 'utf8', timeout: 2000,
    })
  }
  const repository = git(
    'rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel',
    '--absolute-git-dir', '--verify', '--quiet', 'HEAD^{commit}',
  )
  if (repository.status !== 0 && repository.status !== 1) {
    if (repository.stderr && /^fatal: not a git repository\b/.test(repository.stderr)) {
      const id = dataDirectory ? lineageArchive(dataDirectory, lineageDirectory(dataDirectory), projectRoot) : archiveId(['directory', projectRoot])
      return { kind: 'directory', archiveId: id, projectRoot, worktreeRoot: projectRoot, branch: null, commit: null }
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
  const marker = setMarker(join(canonicalCommonDirectory, markerName), cloneMarkerPattern, randomUUID())
  const gitId = archiveId(['git', canonicalCommonDirectory, marker])
  let id = gitId
  if (dataDirectory) {
    const lineage = lineageDirectory(dataDirectory)
    const route = join(lineage, gitId + '.archive')
    const existing = readMarker(route, archivePattern)
    if (existing) id = existing
    else {
      let primaryRoot: string | undefined = worktreeRoot
      if (realpathSync(gitDirectory) !== canonicalCommonDirectory) {
        const roots = git('worktree', 'list', '--porcelain', '-z')
        const primary = roots.stdout.split('\0\0', 1)[0]?.split('\0')
        if (roots.status !== 0 || !primary?.[0]?.startsWith('worktree ')) {
          throw new ArchiveError('historian_git_identity_unavailable')
        }
        primaryRoot = primary.includes('bare') ? undefined : realpathSync(primary[0].slice('worktree '.length))
        if (primaryRoot === canonicalCommonDirectory) primaryRoot = undefined
      }
      const candidate = primaryRoot ? lineageArchive(dataDirectory, lineage, primaryRoot, gitId,
        () => beganWithGitInit(canonicalCommonDirectory, repository.status === 1,
          () => git('config', '--local', '--get-regexp', '^remote\\..*\\.url$').status !== 1)) : gitId
      id = setMarker(route, archivePattern, candidate)
    }
  }
  const head = readFileSync(join(gitDirectory, 'HEAD'), 'utf8').trim()
  return {
    kind: 'git',
    archiveId: id,
    projectRoot,
    worktreeRoot,
    branch: head.startsWith('ref: refs/heads/') ? head.slice('ref: refs/heads/'.length) : null,
    commit: repository.status === 0 ? commit ?? null : null,
  }
}
