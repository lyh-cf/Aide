import type { FileHandle } from 'node:fs/promises'
import { crc32 } from 'node:zlib'
import { ImageHeader } from '@aide/contracts'

const pngHeader = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')

function jpeg(data: Buffer) {
  let offset = 2
  while (offset < data.length && data[offset] === 0xff) {
    while (data[offset] === 0xff) offset++
    if (offset + 3 > data.length) break
    const marker = data[offset++]!
    const length = data.readUInt16BE(offset)
    if (length < 2 || offset + length > data.length) break
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (length < 11 || length !== 8 + 3 * data[offset + 7]!) break
      return { type: 'image/jpeg', width: data.readUInt16BE(offset + 5), height: data.readUInt16BE(offset + 3) }
    }
    if (!(marker >= 0xe0 && marker <= 0xef) && ![0xfe, 0xdb, 0xc4, 0xdd].includes(marker)) break
    offset += length
  }
  return null
}

function webp(data: Buffer, bytes: number) {
  if (data.length < 20 || data.toString('latin1', 0, 4) !== 'RIFF' || data.toString('latin1', 8, 12) !== 'WEBP') return null
  const length = data.readUInt32LE(16)
  if (data.readUInt32LE(4) + 8 !== bytes || 20 + length + length % 2 > bytes || data.length < 20 + Math.min(length, 10)) return null
  const type = 'image/webp'
  switch (data.toString('latin1', 12, 16)) {
    case 'VP8 ':
      if (length < 10 || (data[20]! & 1) || data.readUIntBE(23, 3) !== 0x9d012a) return null
      return { type, width: data.readUInt16LE(26) & 0x3fff, height: data.readUInt16LE(28) & 0x3fff }
    case 'VP8L': {
      if (length < 5 || data[20] !== 0x2f) return null
      const bits = data.readUInt32LE(21)
      if (bits >>> 29) return null
      return { type, width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
    }
    case 'VP8X': {
      if (length !== 10) return null
      const width = data.readUIntLE(24, 3) + 1
      const height = data.readUIntLE(27, 3) + 1
      return width * height <= 0xffffffff ? { type, width, height } : null
    }
    default: return null
  }
}

async function fill(handle: FileHandle, data: Buffer, offset: number) {
  while (offset < data.length) {
    const { bytesRead } = await handle.read(data, offset, data.length - offset, offset)
    if (!bytesRead) return false
    offset += bytesRead
  }
  return true
}

export async function readImageHeader(handle: FileHandle, bytes: number) {
  const data = Buffer.alloc(Math.min(bytes, 33))
  if (!await fill(handle, data, 0)) return null
  let header
  if (data.length >= 33 && data.subarray(0, 16).equals(pngHeader)) {
    if (crc32(data.subarray(12, 29)) !== data.readUInt32BE(29)) return 'unknown' as const
    header = { type: 'image/png', width: data.readUInt32BE(16), height: data.readUInt32BE(20) }
  } else if (data[0] === 0xff && data[1] === 0xd8) {
    const prefix = Buffer.alloc(Math.min(bytes, 64 * 1024))
    prefix.set(data)
    if (!await fill(handle, prefix, data.length)) return null
    header = jpeg(prefix)
  } else {
    header = webp(data, bytes)
  }
  return ImageHeader.safeParse(header).data ?? 'unknown' as const
}
