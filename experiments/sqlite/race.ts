import {fork} from 'node:child_process'
import {once} from 'node:events'
import {fileURLToPath} from 'node:url'
import type {Mode} from './store.js'

export async function race(path:string, mode:Mode) {
  const children = ['A','B'].map(owner=>fork(fileURLToPath(new URL('./runner.ts',import.meta.url)),
    [path,mode,owner],{execArgv:['--import','tsx']}))
  const receive = (p:typeof children[number]) => Promise.race([
    once(p,'message').then(([data])=>data),
    once(p,'exit').then(()=>{throw Error('领取进程异常退出')})
  ])
  try {
    await Promise.all(children.map(receive))
    const result=Promise.all(children.map(receive))
    children.forEach(p=>p.send('start'))
    return await result
  } finally { children.forEach(p=>p.kill()) }
}
