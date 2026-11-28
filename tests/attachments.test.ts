import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { decode, encode } from 'jpeg-js'
import { projectImage, imageByteLimit } from '../source/project-image'

test('JPEG payloads validate in both transport modes and drop metadata', () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'historian-jpeg-')))
  try {
    const jpeg = encode({ width: 1, height: 1, data: Buffer.from([210, 20, 30, 255]), comments: ['private-comment'] }, 95).data
    const file = join(directory, 'evidence.jpg')
    writeFileSync(file, jpeg)
    const pathImage = projectImage(directory, 'evidence.jpg')
    const base64Image = projectImage(directory, jpeg.toString('base64'), 'image/jpeg')
    expect(pathImage.metadata).toEqual(base64Image.metadata)
    expect(pathImage.metadata).toMatchObject({
      mimeType: 'image/jpeg', width: 1, height: 1,
      originalSha256: createHash('sha256').update(jpeg).digest('hex'),
    })
    expect(pathImage.metadata.sha256).not.toBe(pathImage.metadata.originalSha256)
    expect(decode(pathImage.bytes).comments ?? []).toEqual([])
    expect(() => projectImage(directory, jpeg.toString('base64'), 'image/png')).toThrow('invalid_image_format')
    expect(() => projectImage(directory, 'non-canonical!', 'image/jpeg')).toThrow('invalid_image_encoding')
    expect(() => projectImage(directory, Buffer.from([255, 216, 0]).toString('base64'), 'image/jpeg')).toThrow('invalid_image_format')
    expect(() => projectImage(directory, 'A'.repeat(Math.ceil(imageByteLimit / 3) * 4 + 1), 'image/jpeg')).toThrow('invalid_image_size')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
