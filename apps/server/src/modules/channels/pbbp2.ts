import { gunzipSync } from 'node:zlib'

export const PBBP2_METHOD_CONTROL = 0
export const PBBP2_METHOD_DATA = 1

export type Pbbp2Header = {
  key: string
  value: string
}

export type Pbbp2Frame = {
  seqId: bigint
  logId: bigint
  service: number
  method: number
  headers: Pbbp2Header[]
  payloadEncoding?: string
  payloadType?: string
  payload?: Uint8Array
  logIdNew?: string
}

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

function writeVarint(out: number[], raw: bigint): void {
  let value = BigInt.asUintN(64, raw)
  while (value >= 0x80n) {
    out.push(Number(value & 0x7fn) | 0x80)
    value >>= 7n
  }
  out.push(Number(value))
}

function writeTag(out: number[], fieldNumber: number, wireType: number): void {
  writeVarint(out, BigInt((fieldNumber << 3) | wireType))
}

function writeBytesField(out: number[], fieldNumber: number, bytes: Uint8Array): void {
  writeTag(out, fieldNumber, 2)
  writeVarint(out, BigInt(bytes.byteLength))
  for (let i = 0; i < bytes.byteLength; i++) {
    out.push(bytes[i]!)
  }
}

function writeStringField(out: number[], fieldNumber: number, text: string): void {
  writeBytesField(out, fieldNumber, textEncoder.encode(text))
}

function encodeHeader(header: Pbbp2Header): Uint8Array {
  const out: number[] = []
  writeStringField(out, 1, header.key)
  writeStringField(out, 2, header.value)
  return Uint8Array.from(out)
}

export function encodePbbp2Frame(input: {
  seqId: bigint | number
  logId: bigint | number
  service: number
  method: number
  headers?: readonly Pbbp2Header[]
  payloadEncoding?: string
  payloadType?: string
  payload?: Uint8Array
  logIdNew?: string
}): Uint8Array {
  const out: number[] = []
  writeTag(out, 1, 0)
  writeVarint(out, BigInt(input.seqId))
  writeTag(out, 2, 0)
  writeVarint(out, BigInt(input.logId))
  writeTag(out, 3, 0)
  writeVarint(out, BigInt(Math.trunc(input.service)))
  writeTag(out, 4, 0)
  writeVarint(out, BigInt(Math.trunc(input.method)))
  for (const header of input.headers ?? []) {
    writeBytesField(out, 5, encodeHeader(header))
  }
  if (input.payloadEncoding !== undefined) {
    writeStringField(out, 6, input.payloadEncoding)
  }
  if (input.payloadType !== undefined) {
    writeStringField(out, 7, input.payloadType)
  }
  if (input.payload !== undefined) {
    writeBytesField(out, 8, input.payload)
  }
  if (input.logIdNew !== undefined) {
    writeStringField(out, 9, input.logIdNew)
  }
  return Uint8Array.from(out)
}

function readVarint(buf: Uint8Array, start: number): { value: bigint; offset: number } {
  let result = 0n
  let shift = 0n
  let offset = start
  while (offset < buf.byteLength) {
    const byte = buf[offset]!
    offset += 1
    result |= BigInt(byte & 0x7f) << shift
    if ((byte & 0x80) === 0) {
      return { value: result, offset }
    }
    shift += 7n
    if (shift > 70n) {
      throw Error('Invalid protobuf varint')
    }
  }
  throw Error('Truncated protobuf varint')
}

function skipWireValue(buf: Uint8Array, offset: number, wireType: number): number {
  if (wireType === 0) {
    return readVarint(buf, offset).offset
  }
  if (wireType === 1) {
    if (offset + 8 > buf.byteLength) throw Error('Truncated protobuf fixed64')
    return offset + 8
  }
  if (wireType === 2) {
    const len = readVarint(buf, offset)
    const size = Number(len.value)
    if (!Number.isSafeInteger(size) || size < 0 || len.offset + size > buf.byteLength) {
      throw Error('Truncated protobuf length-delimited field')
    }
    return len.offset + size
  }
  if (wireType === 5) {
    if (offset + 4 > buf.byteLength) throw Error('Truncated protobuf fixed32')
    return offset + 4
  }
  throw Error(`Unsupported protobuf wire type: ${wireType}`)
}

function decodeHeader(buf: Uint8Array): Pbbp2Header {
  let offset = 0
  let key = ''
  let value = ''
  while (offset < buf.byteLength) {
    const tag = readVarint(buf, offset)
    offset = tag.offset
    const fieldNumber = Number(tag.value >> 3n)
    const wireType = Number(tag.value & 7n)
    if (wireType === 2 && (fieldNumber === 1 || fieldNumber === 2)) {
      const len = readVarint(buf, offset)
      const size = Number(len.value)
      if (!Number.isSafeInteger(size) || size < 0 || len.offset + size > buf.byteLength) {
        throw Error('Truncated protobuf header string')
      }
      const text = textDecoder.decode(buf.subarray(len.offset, len.offset + size))
      if (fieldNumber === 1) key = text
      else value = text
      offset = len.offset + size
    } else {
      offset = skipWireValue(buf, offset, wireType)
    }
  }
  return { key, value }
}

export function decodePbbp2Frame(buf: Uint8Array): Pbbp2Frame {
  let offset = 0
  let seqId = 0n
  let logId = 0n
  let service = 0
  let method = 0
  const headers: Pbbp2Header[] = []
  let payloadEncoding: string | undefined
  let payloadType: string | undefined
  let payload: Uint8Array | undefined
  let logIdNew: string | undefined

  while (offset < buf.byteLength) {
    const tag = readVarint(buf, offset)
    offset = tag.offset
    const fieldNumber = Number(tag.value >> 3n)
    const wireType = Number(tag.value & 7n)
    if (wireType === 0 && (fieldNumber >= 1 && fieldNumber <= 4)) {
      const parsed = readVarint(buf, offset)
      offset = parsed.offset
      if (fieldNumber === 1) seqId = BigInt.asUintN(64, parsed.value)
      else if (fieldNumber === 2) logId = BigInt.asUintN(64, parsed.value)
      else if (fieldNumber === 3) service = Number(BigInt.asIntN(32, parsed.value))
      else if (fieldNumber === 4) method = Number(BigInt.asIntN(32, parsed.value))
      continue
    }
    if (wireType === 2 && fieldNumber >= 5 && fieldNumber <= 9) {
      const len = readVarint(buf, offset)
      const size = Number(len.value)
      if (!Number.isSafeInteger(size) || size < 0 || len.offset + size > buf.byteLength) {
        throw Error('Truncated protobuf frame field')
      }
      const slice = buf.subarray(len.offset, len.offset + size)
      offset = len.offset + size
      if (fieldNumber === 5) headers.push(decodeHeader(slice))
      else if (fieldNumber === 6) payloadEncoding = textDecoder.decode(slice)
      else if (fieldNumber === 7) payloadType = textDecoder.decode(slice)
      else if (fieldNumber === 8) payload = new Uint8Array(slice)
      else if (fieldNumber === 9) logIdNew = textDecoder.decode(slice)
      continue
    }
    offset = skipWireValue(buf, offset, wireType)
  }

  return {
    seqId,
    logId,
    service,
    method,
    headers,
    ...(payloadEncoding !== undefined ? { payloadEncoding } : {}),
    ...(payloadType !== undefined ? { payloadType } : {}),
    ...(payload !== undefined ? { payload } : {}),
    ...(logIdNew !== undefined ? { logIdNew } : {}),
  }
}

export function getPbbp2Header(headers: readonly Pbbp2Header[], key: string): string | undefined {
  const target = key.toLowerCase()
  return headers.find((item) => item.key.toLowerCase() === target)?.value
}

export function decodePbbp2PayloadText(frame: Pbbp2Frame): string {
  if (!frame.payload || frame.payload.byteLength === 0) return ''
  const headerEncoding = getPbbp2Header(frame.headers, 'content-encoding')?.toLowerCase()
  const isGzip =
    frame.payloadEncoding?.toLowerCase() === 'gzip' ||
    headerEncoding === 'gzip' ||
    (frame.payload.byteLength >= 2 && frame.payload[0] === 0x1f && frame.payload[1] === 0x8b)
  const raw = isGzip ? gunzipSync(frame.payload) : frame.payload
  return textDecoder.decode(raw)
}

export function decodePbbp2PayloadJson<T = unknown>(frame: Pbbp2Frame): T | null {
  try {
    const text = decodePbbp2PayloadText(frame).trim()
    if (!text) return null
    return JSON.parse(text) as T
  } catch {
    return null
  }
}

export function createPbbp2Assembler<T>() {
  const assemblies = new Map<string, { total: number; parts: Map<number, Uint8Array>; createdAt: number }>()
  return (frame: Pbbp2Frame): T | null => {
    const total = Number(getPbbp2Header(frame.headers, 'sum') ?? '1')
    const seq = Number(getPbbp2Header(frame.headers, 'seq') ?? '0')
    const key = getPbbp2Header(frame.headers, 'message_id')
    if (total === 1) return decodePbbp2PayloadJson<T>(frame)
    if (!key || !frame.payload || !Number.isSafeInteger(total) || total < 2 ||
        !Number.isSafeInteger(seq) || seq < 0 || seq >= total) return null
    const now = Date.now()
    for (const [id, entry] of assemblies) if (now - entry.createdAt > 30_000) assemblies.delete(id)
    let bucket = assemblies.get(key)
    if (!bucket || bucket.total !== total) {
      bucket = { total, parts: new Map(), createdAt: now }
      assemblies.set(key, bucket)
    }
    // Count received positions, never allocate an array from the untrusted sum header.
    const { parts } = bucket
    parts.set(seq, frame.payload)
    if (parts.size !== total) return null
    assemblies.delete(key)
    const payload = Buffer.concat(Array.from({ length: total }, (_, i) => parts.get(i)!))
    return decodePbbp2PayloadJson<T>({ ...frame, payload })
  }
}
