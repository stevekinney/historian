import assert from 'node:assert/strict'
import { Database } from 'bun:sqlite'
import { closeSync, mkdirSync, mkdtempSync, openSync, realpathSync, rmSync, statfsSync, statSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { openArchive } from '../source/archive'
import { archiveFilename } from '../source/archive-storage'
import { resolveProject } from '../source/project-identity'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'historian-full-volume-')))
const project = join(root, 'project')
const volume = join(root, 'volume')
const image = join(root, 'fixture.dmg')
const bytesRequired = 4 * 1024 * 1024
mkdirSync(project)
mkdirSync(volume)

function imageCommand(...args: string[]) {
  const result = Bun.spawnSync(['/usr/bin/hdiutil', ...args], { stdout: 'pipe', stderr: 'pipe', timeout: 45_000 })
  assert.equal(result.exitCode, 0, result.stdout.toString() + result.stderr.toString())
}

function fill(path: string) {
  const chunk = Buffer.alloc(64 * 1024)
  const descriptor = openSync(path, 'wx')
  let wrote = 0
  let full = false
  try {
    // The image has a fixed 32 MiB capacity. Bound writes even if the mount is wrong.
    while (wrote < 32 * 1024 * 1024) {
      try {
        const written = writeSync(descriptor, chunk)
        assert(written > 0)
        wrote += written
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOSPC')) throw error
        full = true
        break
      }
    }
  } finally {
    closeSync(descriptor)
  }
  const space = statfsSync(volume)
  assert(full && wrote > 0 && space.bsize * space.bavail < bytesRequired, 'Fixture volume did not reach ENOSPC')
}

const originalDevice = statSync(volume).dev
try {
  imageCommand('create', '-size', '32m', '-fs', 'Journaled HFS+', '-volname', 'HistorianFull', image)
  imageCommand('attach', '-noautoopen', '-mountpoint', volume, image)
  assert.notEqual(statSync(volume).dev, originalDevice, 'Fixture image did not mount at its disposable path')
  const data = join(volume, 'data')
  const identity = resolveProject(project)
  const archive = openArchive(data, identity)
  try {
    using database = new Database(archiveFilename(data, identity.archiveId))
    database.exec(`CREATE TABLE volume_pressure (bytes BLOB);
      CREATE TRIGGER pressure BEFORE INSERT ON synthesis_jobs BEGIN
        INSERT INTO volume_pressure VALUES (zeroblob(${bytesRequired}));
      END;`)
    const filler = join(volume, 'filler')
    fill(filler)
    const event = {
      projectRoot: project, sessionId: 'disk-fixture', sourceId: 'witness', sequence: 1,
      kind: 'turn.complete', actor: 'model', outcome: 'completed', text: 'Synthetic decision.', observedAt: Date.now(),
    }
    const payload = Buffer.from(JSON.stringify({ events: [event] }))
    const writer = resolve('plugin/dist/historian')
    function write() {
      return Bun.spawnSync([writer, 'capture'], {
        env: { ...process.env, HISTORIAN_DATA_DIRECTORY: data }, stdin: payload,
        stdout: 'pipe', stderr: 'pipe',
      })
    }
    const refused = write()
    assert.equal(refused.exitCode, 1)
    assert.equal(refused.stdout.toString(), '')
    assert.equal(refused.stderr.toString().trim(), 'historian_capture_write_failed')
    assert.equal(archive.status().observations, 0)
    assert.equal(archive.status().pending, 0)
    rmSync(filler)
    const recovered = write()
    assert.equal(recovered.exitCode, 0, recovered.stderr.toString())
    assert.equal(archive.status().observations, 1)
    assert.equal(archive.status().pending, 1)
    console.log('ENOSPC on a disposable 32 MiB volume. The packaged writer preserved atomicity and recovered after freeing space.')
  } finally {
    archive.close()
  }
} finally {
  if (statSync(volume).dev !== originalDevice) imageCommand('detach', volume)
  rmSync(root, { recursive: true, force: true })
}
