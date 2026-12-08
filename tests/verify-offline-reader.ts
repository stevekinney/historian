import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { exportFixture } from './export-fixture'

const fixture = exportFixture()
try {
  // A limit includes records of every kind, so the session that nothing cites gets a lane of its own to render.
  const result = z.object({ path: z.string() }).parse(fixture.export({ kind: 'decision-map', includeImages: true, limit: 20 }))
  const executable = process.env.HISTORIAN_CHROMIUM ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  const child = Bun.spawn(['node', '--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import { chromium } from 'playwright-core'
    const [executablePath, url] = process.argv.slice(1)
    const browser = await chromium.launch({ executablePath })
    try {
      const context = await browser.newContext({ offline: true })
      const page = await context.newPage()
      const outsideRequests = []
      page.on('request', request => { if (!request.url().startsWith('file:')) outsideRequests.push(request.url()) })
      await page.goto(url, { waitUntil: 'load' })
      assert.equal(await page.title(), 'Historian decision map')
      assert.equal(await page.locator('#timeline .lanes section').count(), 2)
      assert.equal(await page.locator('#graph svg[aria-label*="supersedes"]').count(), 1)
      assert.equal(await page.getByRole('table', { name: 'Directed relationships and supporting evidence' }).locator('tbody tr').count(), 1)
      assert.equal(await page.locator('script').count(), 0)
      assert.equal(await page.locator('img').evaluate(image => image.naturalWidth), 2)
      assert.deepEqual(await page.locator('a[href^="#"]').evaluateAll(links => links
        .map(link => link.getAttribute('href'))
        .filter(href => !document.getElementById(href.slice(1)))), [])
      await page.keyboard.press('Tab')
      assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Narrative')
      await page.keyboard.press('Tab')
      assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Timeline')
      assert.deepEqual(outsideRequests, [])
    } finally {
      await browser.close()
    }
  `, executable, pathToFileURL(join(result.path, 'index.html')).href], {
    stdout: 'inherit', stderr: 'inherit', signal: AbortSignal.timeout(30_000),
  })
  assert.equal(await child.exited, 0)
  console.log('Offline Chromium resolved all evidence links, rendered the archived image and graph, and followed keyboard navigation')
} finally {
  fixture.close()
}
