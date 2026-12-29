import {
  getOnnxManifestByModelKey,
  isKnownOnnxModelKey,
  ONNX_MODEL_KEY,
  type ParsedEmbedding,
  type ParsedTokenVector,
} from './native-embed-client.js'

export const LOCAL_MODEL_KEY = 'local:nl300'
export const FALLBACK_MODEL_KEY = 'fallback:ngram256'

export function base64ToFloat32(b64: string, count: number): Float32Array {
  if (!b64 || count <= 0) return new Float32Array(0)
  const buf = Buffer.from(b64, 'base64')
  const out = new Float32Array(count)
  const maxFloats = Math.min(count, Math.floor(buf.byteLength / 4))
  for (let i = 0; i < maxFloats; i++) {
    out[i] = buf.readFloatLE(i * 4)
  }
  return out
}

export function dotFloat32(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length)
  let sum = 0
  for (let i = 0; i < len; i++) {
    sum += a[i]! * b[i]!
  }
  return sum
}

export function serializeEmbedding(emb: ParsedEmbedding): Buffer {
  const kindByte =
    emb.kind === 'colbert_local' ? 1 : emb.kind === 'cloud_dense' ? 2 : emb.kind === 'onnx_dense' ? 4 : 3
  const dim = emb.dim
  const tokenCount = emb.kind === 'colbert_local' ? emb.tokens.length : 0
  const tokenBufs = tokenCount > 0 ? emb.tokens.map((t) => Buffer.from(t.token, 'utf8')) : []
  const tokenBytesTotal = tokenBufs.reduce((sum, b) => sum + 2 + b.byteLength, 0)
  const totalBytes =
    8 + dim * 4 + (tokenCount > 0 ? tokenCount * 4 + tokenCount + tokenCount * dim * 4 + tokenBytesTotal : 0)

  const buf = Buffer.allocUnsafe(totalBytes)
  buf[0] = 0x41
  buf[1] = 0x45
  buf[2] = 1
  buf[3] = kindByte
  buf.writeUInt16LE(dim, 4)
  buf.writeUInt16LE(tokenCount, 6)

  let offset = 8
  for (let i = 0; i < dim; i++) {
    buf.writeFloatLE(emb.dense[i] ?? 0, offset)
    offset += 4
  }

  if (tokenCount > 0) {
    for (let t = 0; t < tokenCount; t++) {
      buf.writeFloatLE(emb.tokens[t]!.weight, offset)
      offset += 4
    }
    for (let t = 0; t < tokenCount; t++) {
      buf[offset++] = emb.tokens[t]!.lang & 0xff
    }
    for (let t = 0; t < tokenCount; t++) {
      const v = emb.tokens[t]!.vec
      for (let i = 0; i < dim; i++) {
        buf.writeFloatLE(v[i] ?? 0, offset)
        offset += 4
      }
    }
    for (let t = 0; t < tokenCount; t++) {
      const tb = tokenBufs[t]!
      buf.writeUInt16LE(tb.byteLength, offset)
      offset += 2
      tb.copy(buf, offset)
      offset += tb.byteLength
    }
  }

  return buf
}

// Scans can validate a stored vector without allocating every dense and token vector.
function embeddingLayout(
  blob: Buffer | Uint8Array | null | undefined,
  modelKey: string | null,
) {
  if (!(blob instanceof Uint8Array) || blob.byteLength < 12) return null
  const buf = Buffer.isBuffer(blob) ? blob : Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength)
  if (buf[0] !== 0x41 || buf[1] !== 0x45 || buf[2] !== 1) return null
  const kindByte = buf[3]
  const dim = buf.readUInt16LE(4)
  const tokenCount = buf.readUInt16LE(6)
  if (dim < 8 || dim > 8192 || !kindByte || kindByte > 4 || (kindByte !== 1 && tokenCount)) return null
  const expectedKind =
    modelKey === LOCAL_MODEL_KEY ? 1 : modelKey === FALLBACK_MODEL_KEY ? 3 : isKnownOnnxModelKey(modelKey) ? 4 : 2
  if (modelKey !== null && kindByte !== expectedKind) return null
  const onnxManifest = getOnnxManifestByModelKey(modelKey)
  if (onnxManifest && dim !== onnxManifest.dim) return null
  let end = 8 + dim * 4 + tokenCount * (5 + dim * 4)
  for (let i = 0; i < tokenCount; i++) {
    if (end + 2 > buf.byteLength) return null
    end += 2 + buf.readUInt16LE(end)
  }
  return end === buf.byteLength ? { buf, kindByte, dim, tokenCount } : null
}

export function validStoredEmbedding(blob: Buffer | null, modelKey: string) {
  return embeddingLayout(blob, modelKey) !== null
}

export function deserializeEmbedding(
  blob: Buffer | Uint8Array | null | undefined,
  modelKey: string | null,
): ParsedEmbedding | null {
  const layout = embeddingLayout(blob, modelKey)
  if (!layout) return null
  const { buf, kindByte, dim, tokenCount } = layout

  let offset = 8
  const dense = new Float32Array(dim)
  for (let i = 0; i < dim; i++) {
    dense[i] = buf.readFloatLE(offset)
    offset += 4
  }

  const tokens: ParsedTokenVector[] = []
  if (tokenCount > 0 && kindByte === 1) {
    const weights = new Float32Array(tokenCount)
    for (let t = 0; t < tokenCount; t++) {
      weights[t] = buf.readFloatLE(offset)
      offset += 4
    }
    const langs = new Uint8Array(tokenCount)
    for (let t = 0; t < tokenCount; t++) {
      langs[t] = buf[offset++]!
    }
    const allVecs = new Float32Array(tokenCount * dim)
    for (let i = 0; i < tokenCount * dim; i++) {
      allVecs[i] = buf.readFloatLE(offset)
      offset += 4
    }
    for (let t = 0; t < tokenCount; t++) {
      const len = buf.readUInt16LE(offset)
      offset += 2
      const tokenStr = buf.toString('utf8', offset, offset + len)
      offset += len
      tokens.push({
        token: tokenStr,
        weight: weights[t]!,
        lang: langs[t]!,
        vec: allVecs.subarray(t * dim, (t + 1) * dim),
      })
    }
  }

  const kind: ParsedEmbedding['kind'] =
    kindByte === 1 ? 'colbert_local' : kindByte === 2 ? 'cloud_dense' : kindByte === 4 ? 'onnx_dense' : 'ngram_fallback'
  const resolvedKey =
    modelKey ??
    (kind === 'colbert_local'
      ? LOCAL_MODEL_KEY
      : kind === 'onnx_dense'
        ? ONNX_MODEL_KEY
        : kind === 'ngram_fallback'
          ? FALLBACK_MODEL_KEY
          : 'cloud:unknown')

  return {
    kind,
    dim,
    dense,
    tokens,
    modelKey: resolvedKey,
  }
}
