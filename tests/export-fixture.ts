import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PNG } from 'pngjs'
import { z } from 'zod'
import { openArchive } from '../source/archive'
import { captureBatch } from '../source/capture-record'
import { resolveProject } from '../source/project-identity'

export function exportFixture() {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'historian-exports-fixture-')))
  const projectRoot = join(directory, 'project')
  mkdirSync(projectRoot)
  const archive = openArchive(join(directory, 'archive'), resolveProject(projectRoot))
  archive.configure({ automaticRequestsPerDay: 2 })
  const now = Date.now()
  const oldText = 'We chose SQLite for offline storage.'
  const newText = 'We switched to PostgreSQL after starting shared hosting. <script>fixture()</script> /Users/example/secret'
  const context = { projectRoot, actor: 'user', sessionId: 'storage-session' }
  archive.capture(captureBatch.parse({ events: [
    { ...context, sourceId: 'one', kind: 'turn.start', text: oldText, observedAt: now - 1000, sequence: 1 },
  ] }).events, 0, now - 1000)
  archive.capture(captureBatch.parse({ events: [
    { ...context, sourceId: 'two', kind: 'turn.complete', text: newText, observedAt: now, sequence: 2, outcome: 'completed' },
    { ...context, sessionId: 'parallel-session', sourceId: 'three', kind: 'turn.start', text: 'Independent build work.', observedAt: now, sequence: 1 },
  ] }).events, 1, now)
  const previous = archive.history().find(row => 'sourceId' in row.receipt && row.receipt.sourceId === 'one')?.receipt.id
  const current = archive.history().find(row => 'sourceId' in row.receipt && row.receipt.sourceId === 'two')?.receipt.id
  assert(previous && current)
  const protocol = z.object({ state: z.string(), token: z.uuid() })
  const leased = protocol.parse(archive.synthesize({ action: 'acquire' }))
  const completion = protocol.parse(archive.synthesize({ action: 'classify', token: leased.token, label: 'decision activity' }))
  const previousCitation = { evidenceId: previous, quote: 'We chose SQLite for offline storage.' }
  const currentCitation = { evidenceId: current, quote: 'We switched to PostgreSQL after starting shared hosting.' }
  const claims = [
    { key: 'sqlite', topic: 'Storage', statement: 'Adopted SQLite.', status: 'adopted', attribution: 'user', confidence: 'explicit', evidence: [previousCitation], rationale: null },
    { key: 'postgres', topic: 'Storage', statement: 'Adopted PostgreSQL.', status: 'adopted', attribution: 'user', confidence: 'explicit', evidence: [currentCitation], rationale: { text: 'Shared hosting started.', evidence: [currentCitation] } },
  ]
  assert.deepEqual(archive.synthesize({
    action: 'finish', token: completion.token, text: JSON.stringify({
      claims, relationships: [{ from: 'postgres', to: 'sqlite', type: 'supersedes', evidence: [currentCitation] }],
    }),
  }), { state: 'done', claims: 2 })
  function binding(operation: 'record_note' | 'save_image' | 'generate_artifact' | 'get_history') {
    return archive.bind({ projectRoot, sessionId: context.sessionId, toolUseId: crypto.randomUUID(), operation })
  }
  const correction = archive.record('record_note', binding('record_note'), 'Clarification. PostgreSQL is for shared hosting only.', {
    now: now + 1000, metadata: { kind: 'correction', amends: current + ':postgres', evidenceIds: [current] },
  })
  const png = new PNG({ width: 2, height: 1 })
  png.data.fill(255)
  const imagePath = join(projectRoot, 'figure.png')
  writeFileSync(imagePath, PNG.sync.write(png))
  const image = archive.record('save_image', binding('save_image'), 'figure.png', { metadata: { anchor: current + ':postgres' } })
  rmSync(imagePath)
  return {
    projectRoot, previous, current, now, image, correction,
    export(selection: Record<string, unknown>) {
      return archive.artifact(binding('generate_artifact'), selection)
    },
    read(selection: Record<string, unknown>) {
      return archive.read('get_history', binding('get_history'), selection)
    },
    close() {
      archive.close()
      rmSync(directory, { recursive: true, force: true })
    },
  }
}
