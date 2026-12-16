import {openStore,type Mode} from './store.js'
const db=openStore(process.argv[2]!,process.argv[3] as Mode)
const owner=process.argv[4]!
process.once('message',()=>{
  const won = db.claim(2,owner)
  db.close()
  process.send!({owner,won})
})
process.send!('ready')
