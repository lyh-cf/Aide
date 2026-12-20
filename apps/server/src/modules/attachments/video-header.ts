import type { FileHandle } from 'node:fs/promises'
import { VideoHeader } from '@aide/contracts'

type Range = { start: number; end: number }
type Part = Range & { id: string; data: Buffer }
type Children = (parent: Range) => AsyncGenerator<Part>
const unsupported = Symbol('无法在限额内识别容器')
const unknown = 'unknown'

function mp4Box(data: Buffer, remaining: number) {
  if (data.length < 8) throw unsupported
  let size = data.readUInt32BE(0)
  const header = size === 1 ? 16 : 8
  if (data.length < header) throw unsupported
  if (size === 1) size = Number(data.readBigUInt64BE(8))
  else if (size === 0) size = remaining
  return { id: data.toString('latin1', 4, 8), header, size }
}

function webmElement(data: Buffer, remaining: number) {
  const idBytes = Math.clz32(data[0] ?? 0) - 23
  if (idBytes > 4) throw unsupported
  const sizeBytes = Math.clz32(data[idBytes] ?? 0) - 23
  const header = idBytes + sizeBytes
  if (sizeBytes > 8 || header > data.length) throw unsupported
  const id = data.toString('hex', 0, idBytes)
  const mask = 0xff >>> sizeBytes
  let size = data[idBytes]! & mask
  let unbounded = size === mask
  for (let i = idBytes + 1; i < header; i++) {
    size = size * 256 + data[i]!
    unbounded &&= data[i] === 0xff
  }
  if (unbounded && id !== '18538067') throw unsupported
  return { id, header, size: unbounded ? remaining : header + size }
}

function duration(ms: number) {
  const rounded = Math.round(ms)
  return Number.isSafeInteger(rounded) && rounded > 0 ? rounded : null
}

async function readMp4(movie: Part, children: Children) {
  let durationMs = null
  let dimensions
  for await (const part of children(movie)) {
    const { data } = part
    if (part.id === 'mvhd') {
      const scaleAt = data[0] === 1 ? 20 : 12
      if (data.length < (data[0] === 1 ? 32 : 20) || data[0]! > 1) throw unsupported
      const scale = data.readUInt32BE(scaleAt)
      const ticks = data[0] === 1 ? Number(data.readBigUInt64BE(24)) : data.readUInt32BE(16)
      if (Number.isSafeInteger(ticks) && !(data[0] === 0 && ticks === 0xffffffff))
        durationMs = duration(ticks * 1000 / scale)
    }
    if (part.id !== 'trak' || dimensions) continue
    let video = false
    let size
    for await (const track of children(part)) {
      if (track.id === 'mdia') {
        for await (const field of children(track)) {
          if (field.id === 'hdlr') video = field.data.toString('latin1', 8, 12) === 'vide'
        }
      }
      if (track.id !== 'tkhd') continue
      const at = track.data[0] === 1 ? 88 : 76
      if (track.data.length < at + 8 || track.data[0]! > 1) throw unsupported
      const width = track.data.readUInt32BE(at) / 65536
      const height = track.data.readUInt32BE(at + 4) / 65536
      size = { width, height }
    }
    if (video && size) dimensions = size
  }
  return VideoHeader.safeParse({ type: 'video/mp4', ...dimensions, durationMs }).data ?? unknown
}

function unsigned(data: Buffer) {
  if (!data.length || data.length > 8) throw unsupported
  let value = 0
  for (const byte of data) value = value * 256 + byte
  if (!Number.isSafeInteger(value)) throw unsupported
  return value
}

async function readWebm(segment: Part, children: Children) {
  let scale = 1000000
  let ticks = 0
  let info = false
  let dimensions
  for await (const part of children(segment)) {
    if (part.id === '1549a966') {
      info = true
      for await (const { id, data } of children(part)) {
        if (id === '2ad7b1') scale = unsigned(data)
        if (id === '4489') {
          if (data.length !== 4 && data.length !== 8) throw unsupported
          ticks = data.length === 4 ? data.readFloatBE(0) : data.readDoubleBE(0)
        }
      }
    }
    if (part.id === '1654ae6b' && !dimensions) {
      for await (const entry of children(part)) {
        if (entry.id !== 'ae') continue
        let video = false
        let width, height
        for await (const track of children(entry)) {
          if (track.id === '83') video = unsigned(track.data) === 1
          if (track.id !== 'e0') continue
          for await (const { id, data } of children(track)) {
            if (id === 'b0') width = unsigned(data)
            if (id === 'ba') height = unsigned(data)
          }
        }
        if (video && width && height) {
          dimensions = { width, height }
          break
        }
      }
    }
    if (dimensions && info) break
  }
  const durationMs = duration(ticks * scale / 1000000)
  return VideoHeader.safeParse({ type: 'video/webm', ...dimensions, durationMs }).data ?? unknown
}

export async function readVideoHeader(handle: FileHandle, bytes: number): Promise<typeof VideoHeader._output | 'unknown'> {
  let remainingReads = 256
  let remainingParts = 256
  let webm = false
  let window = Buffer.alloc(0)
  let start = 0

  async function readPrefix(offset: number, length: number) {
    const cached = window.subarray(offset - start)
    if (cached.length >= length) return cached.subarray(0, length)
    window = Buffer.alloc(length)
    window.set(cached)
    start = offset
    let filled = cached.length
    while (filled < length) {
      if (remainingReads-- === 0) throw unsupported
      const { bytesRead } = await handle.read(window, filled, length - filled, start + filled)
      if (!bytesRead) throw unsupported
      filled += bytesRead
    }
    return window
  }

  async function* children(parent: Range) {
    let offset = parent.start
    while (offset < parent.end) {
      if (remainingParts-- === 0) throw unsupported
      const remaining = parent.end - offset
      const prefix = await readPrefix(offset, Math.min(128, remaining))
      if (offset === 0) webm = prefix.toString('hex', 0, 4) === '1a45dfa3'
      const { id, header, size } = webm ? webmElement(prefix, remaining) : mp4Box(prefix, remaining)
      if (size < header || size > remaining) throw unsupported
      yield { id, start: offset + header, end: offset + size, data: prefix.subarray(header, size) }
      offset += size
    }
  }
  try {
    const parts = children({ start: 0, end: bytes })
    const first = await parts.next()
    if (first.done) return unknown
    if (webm) {
      let docType
      for await (const field of children(first.value)) {
        if (field.id === '4282') docType = field.data.toString('latin1')
      }
      if (docType !== 'webm') return unknown
    } else {
      const { id, data } = first.value
      if (id !== 'ftyp' || data.length < 8 || !/^(isom|iso[2-9]|mp4[12]|avc1|M4V |dash|MSNV)$/.test(data.toString('latin1', 0, 4))) return unknown
    }
    for await (const part of parts) {
      if (webm && part.id === '18538067') return await readWebm(part, children)
      if (!webm && part.id === 'moov') return await readMp4(part, children)
    }
  } catch (error) {
    if (error !== unsupported) throw error
  }
  return unknown
}
