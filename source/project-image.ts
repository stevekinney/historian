import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { PNG } from 'pngjs'
import { decode, encode } from 'jpeg-js'
import { ArchiveError } from './project-identity.ts'

export const imageByteLimit = 10 * 1024 * 1024
const imagePixelLimit = 25_000_000
const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex')

function readProjectImage(projectRoot: string, path: string) {
  if (isAbsolute(path)) throw new ArchiveError('image_outside_project')
  const resolvedPath = realpathSync(resolve(projectRoot, path))
  const relativePath = relative(projectRoot, resolvedPath)
  if (!relativePath || relativePath === '..' || relativePath.startsWith('..' + sep) || isAbsolute(relativePath)) {
    throw new ArchiveError('image_outside_project')
  }
  const descriptor = openSync(resolvedPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  let bytes: Buffer
  try {
    const stats = fstatSync(descriptor)
    if (!stats.isFile() || stats.size > imageByteLimit) throw new ArchiveError('invalid_image_size')
    const buffer = Buffer.alloc(stats.size + 1)
    const read = readSync(descriptor, buffer, 0, buffer.length, 0)
    if (read !== stats.size) throw new ArchiveError('image_changed_during_read')
    bytes = buffer.subarray(0, read)
  } finally {
    closeSync(descriptor)
  }
  return bytes
}

export function projectImage(projectRoot: string, input: string, mime?: 'image/png' | 'image/jpeg') {
  let original: Buffer
  if (mime) {
    if (input.length > Math.ceil(imageByteLimit / 3) * 4) throw new ArchiveError('invalid_image_size')
    original = Buffer.from(input, 'base64')
    if (original.toString('base64') !== input) throw new ArchiveError('invalid_image_encoding')
  } else {
    original = readProjectImage(projectRoot, input)
  }
  if (original.length > imageByteLimit) throw new ArchiveError('invalid_image_size')
  const detected: 'image/png' | 'image/jpeg' | undefined = original.subarray(0, 8).equals(pngSignature) ? 'image/png' :
    original[0] === 255 && original[1] === 216 ? 'image/jpeg' : undefined
  if (!detected || (mime && mime !== detected)) throw new ArchiveError('invalid_image_format')
  let bytes: Buffer
  let width: number
  let height: number
  try {
    if (detected === 'image/png') {
      if (original.length < 33 || original.readUInt32BE(8) !== 13 || original.toString('ascii', 12, 16) !== 'IHDR') {
        throw new ArchiveError('invalid_image_format')
      }
      width = original.readUInt32BE(16)
      height = original.readUInt32BE(20)
      if (!width || !height || width * height > imagePixelLimit) throw new ArchiveError('invalid_image_dimensions')
      const pixels = PNG.sync.read(original)
      bytes = PNG.sync.write(pixels)
    } else {
      const decoded = decode(original, { tolerantDecoding: false, maxResolutionInMP: 25, maxMemoryUsageInMB: 192 })
      width = decoded.width
      height = decoded.height
      bytes = encode({ width, height, data: decoded.data }, 95).data
    }
  } catch (error) {
    if (error instanceof ArchiveError) throw error
    throw new ArchiveError('invalid_image_format')
  }
  if (bytes.length > imageByteLimit) throw new ArchiveError('invalid_image_size')
  return {
    bytes,
    metadata: {
      sha256: createHash('sha256').update(bytes).digest('hex'),
      originalSha256: createHash('sha256').update(original).digest('hex'),
      mimeType: detected, width, height, byteCount: bytes.length,
    },
  }
}
