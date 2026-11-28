import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { z } from 'zod'
import { openArchive } from '../source/archive'
import { resolveProject } from '../source/project-identity'

const project = realpathSync(mkdtempSync(join(tmpdir(), 'historian-browser-')))
const executable = process.env.HISTORIAN_CHROMIUM ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const archive = openArchive(join(project, 'data'), resolveProject(project))
const image = join(project, 'browser.jpg')
try {
  const capture = Bun.spawn(['node', '--input-type=module', '-e', `
    import { chromium } from 'playwright-core'
    const [executablePath, path] = process.argv.slice(1)
    const browser = await chromium.launch({ executablePath })
    try {
      const page = await browser.newPage({ viewport: { width: 480, height: 240 }, offline: true })
      await page.setContent('<h1>Historian offline evidence</h1>')
      await page.screenshot({ path, quality: 90 })
    } finally {
      await browser.close()
    }
  `, executable, image], { stdout: 'inherit', stderr: 'inherit', signal: AbortSignal.timeout(30_000) })
  assert.equal(await capture.exited, 0)
  const originalHash = createHash('sha256').update(readFileSync(image)).digest('hex')
  const source = { projectRoot: project, sessionId: 'browser-fixture' }
  const token = archive.bind({ ...source, toolUseId: 'image', operation: 'save_image' })
  const saved = archive.record('save_image', token, basename(image), { metadata: { sourceKind: 'screenshot' } })
  assert(saved.image)
  assert.equal(saved.image.originalSha256, originalHash)
  assert.equal(saved.image.mimeType, 'image/jpeg')
  assert.deepEqual([saved.image.width, saved.image.height], [480, 240])
  rmSync(image)
  const read = archive.bind({ ...source, toolUseId: 'lookup', operation: 'get_history' })
  const response = archive.read('get_history', read, { id: saved.id, includeImage: true })
  assert('imageContent' in response && response.imageContent)
  assert.equal(createHash('sha256').update(Buffer.from(response.imageContent.data, 'base64')).digest('hex'), saved.image.sha256)
  const exportBinding = archive.bind({ ...source, toolUseId: 'bundle', operation: 'generate_artifact' })
  const bundle = z.object({ path: z.string() }).parse(archive.artifact(exportBinding, { includeImages: true }))
  const archivedImage = readFileSync(join(bundle.path, 'media', saved.image.sha256 + '.jpg'))
  assert.equal(createHash('sha256').update(archivedImage).digest('hex'), saved.image.sha256)
  console.log('Offline Chromium JPEG survived removal of its original and export with verified archived bytes')
} finally {
  archive.close()
  rmSync(project, { recursive: true, force: true })
}
