import {test, expect} from 'vitest'
import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {openStore, seedV1} from './store.js'

for (const mode of ['sql','drizzle'] as const) {
  test(mode + ' 升级和重启保留历史，并拒绝无主或重复的交付', ({onTestFinished}) => {
    const dir = mkdtempSync(join(tmpdir(),'aide-db-'))
    onTestFinished(() => rmSync(dir,{recursive:true,force:true}))
    const path = join(dir,'db')
    seedV1(path)
    openStore(path,mode).close()
    const db = openStore(path,mode)
    try {
      expect(db.inspect()).toMatchObject({version:2, pendingIndex:true, foreignKeys:true})
      expect(db.read(1)).toEqual({id:1,state:'done',owner:null,result:'历史'})
      expect(() => db.record(99,'孤立')).toThrow(/FOREIGN KEY/)
      expect(() => db.record(1,'重复')).toThrow(/UNIQUE/)
    } finally {db.close()}
  })
}

import {race} from './race.js'
for (const mode of ['sql','drizzle'] as const) {
  test(mode+' 两个独立进程争抢时只有一人取得执行权',async ({onTestFinished})=>{
    const dir=mkdtempSync(join(tmpdir(),'aide-race-'))
    onTestFinished(()=>rmSync(dir,{recursive:true,force:true}))
    const path=join(dir,'db')
    seedV1(path)
    const winners=(await race(path,mode)).filter(r=>r.won)
    expect(winners).toHaveLength(1)
    const db=openStore(path,mode)
    try {
      expect(db.read(2)).toMatchObject({state:'running',owner:winners[0].owner})
    } finally {db.close()}
  })
}

for (const mode of ['sql','drizzle'] as const) {
  test(mode+' 拒绝非持有者，写入失败后可以重新提交一次',({onTestFinished})=>{
    const dir=mkdtempSync(join(tmpdir(),'aide-commit-'))
    onTestFinished(()=>rmSync(dir,{recursive:true,force:true}))
    const path=join(dir,'db')
    seedV1(path)
    const db=openStore(path,mode)
    try {
      db.claim(2,'A')
      expect(db.finish(2,'B','过期')).toBe(false)
      expect(()=>db.finish(2,'A','未提交',()=>{throw Error('中断')})).toThrow('中断')
      expect(db.read(2)).toMatchObject({state:'running',owner:'A',result:null})
      expect(db.finish(2,'A','正式')).toBe(true)
      expect(db.finish(2,'A','重复')).toBe(false)
      expect(db.read(2)).toMatchObject({state:'done',result:'正式'})
    } finally {db.close()}
  })
}
