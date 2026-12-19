import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { openMaterials } from '../apps/server/src/modules/materials/index.js'
import { materialRoutes } from '../apps/server/src/routes/materials.js'

const input = { name: '样本', text: '原文', source: '合成', purpose: '验证', allowModel: false }

for (const declared of [true, false]) {
  test(`个人资料${declared ? '声明长度' : '分块传输'}时超限即停止读取，不写入资料或版本`, async () => {
    const home = mkdtempSync(join(tmpdir(), 'aide-material-limit-'))
    const db = openDatabase(home)
    try {
      const materials = openMaterials(db, home)
      const id = materials.create(input)
      const api = materialRoutes(materials)
      const before = materials.list()
      const originalFiles = readdirSync(join(home, 'materials'))
      for (const path of ['/', `/${id}/versions`]) {
        const chunk = new Uint8Array(65536).fill(32)
        let pulls = 0
        const body = new ReadableStream({
          pull(controller) {
            if (++pulls > 65) throw Error('已超过读取预算')
            controller.enqueue(chunk)
          },
        }, { highWaterMark: 0 })
        const headers = new Headers({ 'content-type': 'application/json' })
        if (declared) headers.set('content-length', String(100 * 1024 * 1024))
        const options = { method: 'POST', body, headers, duplex: 'half' }
        const response = await api.request(path, options)
        expect({ status: response.status, pulls }).toEqual({ status: 413, pulls: declared ? 0 : 65 })
      }
      expect(materials.list()).toEqual(before)
      expect(readdirSync(join(home, 'materials'))).toEqual(originalFiles)
    } finally {
      db.close()
      rmSync(home, { recursive: true, force: true })
    }
  })
}

test('正文达到上限且全文使用 JSON 转义时仍能按原文保存', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-material-escaped-'))
  const db = openDatabase(home)
  try {
    const materials = openMaterials(db, home)
    const api = materialRoutes(materials)
    const json = JSON.stringify(input).replace('原文', '\\u4e2d'.repeat(524288))
    const body = json.padEnd(4 * 1024 * 1024 - (Buffer.byteLength(json) - json.length))
    expect(Buffer.byteLength(body)).toBe(4 * 1024 * 1024)
    const response = await api.request('/', { method: 'POST', body })
    expect(response.status).toBe(201)
    const version = materials.list()[0]!.current!
    expect(materials.readVersion(version.id)?.text).toBe('中'.repeat(524288))
    const rejected = await api.request('/', { method: 'POST', body: body + ' ' })
    expect(rejected.status).toBe(413)
    expect(materials.list()).toHaveLength(1)
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})
