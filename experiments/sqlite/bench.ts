import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setImmediate} from 'node:timers/promises'
import {performance} from 'node:perf_hooks'
import {openStore,seedStore,type Mode} from './store.js'
import {race} from './race.js'
import {strict as assert} from 'node:assert'

async function measure(mode:Mode) {
  const dir=mkdtempSync(join(tmpdir(),'aide-bench-'))
  try {
    const path=join(dir,'db')
    seedStore(path)
    const claimants=await race(path,mode)
    const winners=claimants.filter(item=>item.won)
    assert.equal(winners.length,1)
    const db=openStore(path,mode)
    try {
      const winner=winners[0].owner
      assert(db.finish(2,winner,'正式'))
      const latency:number[]=[], lag:number[]=[]
      for(let i=0;i<100;i++)db.read(1)
      for(let i=0;i<50;i++){
        const start=performance.now()
        const probe=setImmediate().then(()=>lag.push(performance.now()-start))
        const reads=Array.from({length:32},async (_,j)=>{
          await setImmediate()
          const row=db.read(1+j%2)
          latency.push(performance.now()-start)
          assert(row)
        })
        const tail=setImmediate().then(()=>performance.now()-start)
        await Promise.all(reads)
        await probe
        lag[i]=(await tail)-lag[i]!
      }
      const p95=(xs:number[])=>xs.sort((a,b)=>a-b)[Math.ceil(xs.length*0.95)-1]
      return {mode,claimants,reads:latency.length,turns:lag.length,
        readQueueP95ms:p95(latency),loopDelayP95ms:p95(lag)}
    } finally {db.close()}
  } finally {rmSync(dir,{recursive:true,force:true})}
}

const rows=[]
for(const mode of ['sql','drizzle','drizzle','sql','sql','drizzle'] as const) rows.push(await measure(mode))
console.log(JSON.stringify({node:process.version,platform:process.platform,arch:process.arch,rows},null,2))
