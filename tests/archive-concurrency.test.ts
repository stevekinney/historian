import { expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { openArchive } from '../source/archive'
import { archiveFilename, isBusy } from '../source/archive-storage'
import { resolveProject } from '../source/project-identity'

test('first-open WAL initialization survives a competing SQLite reader', async () => {
  const fixture = realpathSync(mkdtempSync(join(tmpdir(), 'historian-wal-contention-')))
  const archiveId = 'a'.repeat(64)
  const filename = archiveFilename(fixture, archiveId)
  mkdirSync(dirname(filename), { recursive: true })
  try {
    using reader = new Database(filename)
    reader.exec('CREATE TABLE fixture (id INTEGER); BEGIN; SELECT * FROM fixture;')
    const child = Bun.spawn([process.execPath, '-e', String.raw`
      import { writeSync } from 'node:fs'
      import { Database, openArchiveDatabase } from './source/archive-storage'
      const query = Database.prototype.query
      let reported = false
      Database.prototype.query = function(sql) {
        const statement = query.call(this, sql)
        if (sql !== 'PRAGMA journal_mode = WAL;') return statement
        return { get() {
          try {
            return statement.get()
          } catch (error) {
            if (!reported && error.code === 'SQLITE_BUSY') {
              reported = true
              writeSync(1, 'contended\n')
            }
            throw error
          }
        } }
      }
      using archive = openArchiveDatabase(...process.argv.slice(1))
      const mode = archive.query('PRAGMA journal_mode;').get().journal_mode
      const version = archive.query('PRAGMA user_version;').get().user_version
      writeSync(1, mode + ' ' + version + '\n')
    `, fixture, archiveId], { stdout: 'pipe', stderr: 'pipe' })
    const output = child.stdout.pipeThrough(new TextDecoderStream()).getReader()
    const errors = new Response(child.stderr).text()
    try {
      let transcript = ''
      while (!transcript.includes('\n')) {
        const chunk = await output.read()
        if (chunk.done) throw new Error('Writer exited before reporting contention: ' + await errors)
        transcript += chunk.value
      }
      expect(transcript).toBe('contended\n')
      reader.exec('COMMIT')
      while (true) {
        const chunk = await output.read()
        if (chunk.done) break
        transcript += chunk.value
      }
      expect(await child.exited, await errors).toBe(0)
      expect(transcript).toBe('contended\nwal 2\n')
    } finally {
      if (child.exitCode === null) child.kill()
      output.releaseLock()
      await child.exited
    }
  } finally {
    rmSync(fixture, { force: true, recursive: true })
  }
})

test('concurrent checkout and worktree writers share one durable queue while an independent clone stays isolated', async () => {
  const fixture = realpathSync(mkdtempSync(join(tmpdir(), 'historian-concurrency-')))
  const data = join(fixture, 'archives')
  const checkout = join(fixture, 'checkout')
  const worktree = join(fixture, 'worktree')
  const clone = join(fixture, 'clone')
  try {
    function git(...arguments_: string[]) {
      const result = Bun.spawnSync(['git', ...arguments_], {
        env: { ...process.env, GIT_CONFIG_COUNT: '0', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
        stderr: 'pipe', stdout: 'ignore',
      })
      expect(result.exitCode, result.stderr.toString()).toBe(0)
    }
    git('init', '--initial-branch=trunk', checkout)
    git('-C', checkout, '-c', 'user.name=Historian', '-c', 'user.email=historian@example.invalid', 'commit', '--allow-empty', '-m', 'Fixture')
    git('-C', checkout, 'worktree', 'add', '-b', 'experiment', worktree)
    git('clone', checkout, clone)

    const sources = [
      { projectRoot: checkout, toolUseId: 'tool-a' }, { projectRoot: worktree, toolUseId: 'tool-b' },
      { projectRoot: checkout, toolUseId: 'tool-a' }, { projectRoot: worktree, toolUseId: 'tool-b' },
      { projectRoot: worktree, toolUseId: 'tool-c' }, { projectRoot: clone, toolUseId: 'tool-a' },
    ]
    const recorded = await Promise.all(sources.map(async ({ projectRoot, toolUseId }) => {
      const child = Bun.spawn(['bun', '-e', `
        import { openArchive } from './source/archive'
        import { resolveProject } from './source/project-identity'
        const [projectRoot, data, toolUseId] = process.argv.slice(1)
        const archive = openArchive(data, resolveProject(projectRoot))
        const token = archive.bind({ projectRoot, sessionId: 'session', toolUseId, operation: 'record_note' })
        const receipt = archive.record('record_note', token, 'Evidence ' + toolUseId)
        console.log(JSON.stringify({ archiveId: receipt.archiveId, id: receipt.id }))
        archive.close()
      `, projectRoot, data, toolUseId], { stdout: 'pipe', stderr: 'pipe' })
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
      ])
      expect(exitCode, stderr).toBe(0)
      return JSON.parse(stdout)
    }))
    const identity = resolveProject(checkout)
    const cloneIdentity = resolveProject(clone)
    expect(cloneIdentity.archiveId).not.toBe(identity.archiveId)
    expect(recorded.map(receipt => receipt.archiveId)).toEqual([
      identity.archiveId, identity.archiveId, identity.archiveId, identity.archiveId, identity.archiveId, cloneIdentity.archiveId,
    ])
    expect(recorded[0].id).toBe(recorded[2].id)
    expect(recorded[1].id).toBe(recorded[3].id)
    expect(new Set(recorded.map(receipt => receipt.id)).size).toBe(4)

    const archive = openArchive(data, identity)
    const independent = openArchive(data, cloneIdentity)
    try {
      expect(archive.status()).toMatchObject({ observations: 3, pending: 3 })
      expect(independent.history().map(row => row.receipt.id)).toEqual([recorded[5].id])
      expect(archive.history().map(row => row.receipt.worktreeRoot).sort()).toEqual([checkout, worktree, worktree].sort())
      using database = new Database(archiveFilename(data, identity.archiveId))
      database.exec(`
        CREATE TRIGGER fail_enqueue BEFORE INSERT ON synthesis_jobs
        BEGIN SELECT RAISE(ABORT, 'test-failure'); END;
      `)
      const token = archive.bind({ projectRoot: checkout, sessionId: 'session', toolUseId: 'tool-d', operation: 'record_note' })
      expect(() => archive.record('record_note', token, 'Retryable')).toThrow('test-failure')
      expect(archive.status()).toMatchObject({ observations: 3, pending: 3 })
      database.exec('DROP TRIGGER fail_enqueue')
      archive.record('record_note', token, 'Retryable')
      expect(archive.status()).toMatchObject({ observations: 4, pending: 4 })
      expect(independent.status()).toMatchObject({ observations: 1, pending: 1 })
    } finally {
      independent.close()
      archive.close()
    }
  } finally {
    rmSync(fixture, { force: true, recursive: true })
  }
})

test('every busy condition counts as busy, as Bun and Node each report it', () => {
  const failure = (fields: object) => Object.assign(new Error('database is locked'), fields)
  // Three processes creating one new archive: Bun reports the lock held for log recovery under its own name.
  expect(isBusy(failure({ code: 'SQLITE_BUSY_RECOVERY', errno: 261 }))).toBe(true)
  expect(isBusy(failure({ code: 'SQLITE_BUSY', errno: 5 }))).toBe(true)
  expect(isBusy(failure({ code: 'ERR_SQLITE_ERROR', errcode: 261 }))).toBe(true)
  expect(isBusy(failure({ code: 'ERR_SQLITE_ERROR', errcode: 5 }))).toBe(true)
  expect(isBusy(failure({ code: 'SQLITE_CONSTRAINT', errno: 19 }))).toBe(false)
  expect(isBusy(failure({ code: 'ERR_SQLITE_ERROR', errcode: 1 }))).toBe(false)
  expect(isBusy('database is locked')).toBe(false)
})
