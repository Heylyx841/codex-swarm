import {spawnSync, fork} from 'node:child_process'
import {once} from 'node:events'
import {randomUUID as uuid} from 'node:crypto'
import {mkdtempSync} from 'node:fs'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import assert from 'node:assert/strict'

if(!process.env.SWARM_TEST_DIR)throw Error('Use tests/run.mjs')
process.env.SWARM_TEST_DIR=mkdtempSync(join(process.env.SWARM_TEST_DIR,'regression-'))
const scripts=join(import.meta.dirname,'../plugins/swarm-panel/skills/swarm/scripts')
const live=join(scripts,'live.mjs'),store=await import(pathToFileURL(join(scripts,'store.mjs')))
const root=uuid(),other=uuid(),a=uuid(),b=uuid()
function run(thread,...args){
 const result=spawnSync(process.execPath,[live,...args],{windowsHide:true,env:{...process.env,CODEX_THREAD_ID:thread},encoding:'utf8',timeout:15000})
 if(result.error)throw result.error
 if(result.status)throw Error(result.stderr)
 return JSON.parse(result.stdout)
}
async function serve(id,fn){
 const child=fork(live,['serve',id,''],{windowsHide:true,stdio:['ignore','ignore','inherit','ipc']})
 try{
  const [started]=await once(child,'message',{signal:AbortSignal.timeout(10000)})
  await fn(started.url)
 }finally{
  if(child.exitCode===null){
   const gone=once(child,'exit');child.kill();await gone
  }
 }
}

const one=store.provision(root,'first'),two=store.provision(other,'second')
await serve(one,async url=>await serve(two,async()=>{
 const cmd=(op,...args)=>run(root,op,one,...args)
 cmd('assign','a','upstream');cmd('assign','b','downstream','a')
 cmd('bind','a','worker','medium',a);cmd('bind','b','worker','medium',b)
 run(other,'assign',two,'a','other assignment')
 for(const attempt of [
  ()=>run(other,'bind',two,'a','worker','medium',a),
  ()=>run(a,'join',two,'a','worker'),
  ()=>run(other,'bind',two,'a','worker','medium',root)
 ])assert.throws(attempt,/其他活动看板/)
 assert.equal(store.resolve(a),one)
 run(a,'post',one,'a','all','run','begin')
 assert.equal(run(a,'checkpoint',one,'1','work','verified','finish').member,'a')
 run(a,'post',one,'a','all','done','ok')
 run(b,'post',one,'b','all','done','ok')
 cmd('close','done')
 const handle=cmd('continue','recheck','a').handle
 assert.equal(handle,one+'@2')
 assert.deepEqual(cmd('show').members.map(m=>m.state),['run','wait','wait'])
 for(const state of ['run','done','stop'])assert.throws(()=>run(b,'post',one,'b','all',state,'late'),/轮次/)
 assert.throws(()=>cmd('report','b','b','stop','late'),/轮次/)
 assert.throws(()=>run(root,'close',one+'@1','late'),/轮次/)
 assert.throws(()=>run(root,'close',handle,'early'),/未完成/)
 assert.throws(()=>run(a,'post',handle,'a','all','run','early'),/join/)
 const response=await fetch(url+'note',{method:'POST',headers:{Origin:new URL(url).origin,'Sec-Fetch-Site':'same-origin','X-Swarm-Note':'1','Content-Type':'application/json'},body:JSON.stringify({to:'a',text:'old',round:1})})
 assert.equal(response.status,400)
 assert.match((await response.json()).error,/轮次/)
 run(a,'join',handle,'a','worker')
 run(a,'post',handle,'a','all','done','rechecked')
 const sent=run(root,'post',handle,'root','b','say','confirm')
 assert.deepEqual(run(root,'report',handle,'b','b','stop','cancel').cancelled,[sent.seq])
 assert.equal(cmd('read').at(-1).round,2)
 assert.equal(cmd('read').at(-1).reported,true)
 run(root,'close',handle,'done')
 run(other,'bind',two,'a','worker','medium',a)
 assert.throws(()=>run(root,'continue',handle,'old'),/其他活动看板/)
 assert.equal(store.resolve(a),two)
}))
console.log('PASS binding exclusivity, reuse after close, guarded rounds, dependent rework, cancellations')
const now=Date.now
let id
try{Date.now=()=>now()-3600000;id=store.provision(root,'rollback')}finally{Date.now=now}
assert.equal(store.resolve(root),id)
const ts=Date.now(),ch=uuid()
assert(store.publish(id,null,ch))
const events=Array.from({length:4997},(_,i)=>({seq:i+1,from:'root',to:'all',actor:'root',state:'say',at:ts,text:'样本'.repeat(100)}))
const members=[{id:'root',thread:root,state:'run',deps:[]},{id:'c',state:'done',deps:[]},{id:'d',state:'done',deps:[]}]
store.writer(id,ch,0,0)({title:'rollback',last:ts,closed:false,round:1,members},events)
assert(store.publish(id,ch,null))
await serve(id,async url=>{
 const cmd=(op,...args)=>run(root,op,id,...args)
 const stream=await fetch(url+'events',{signal:AbortSignal.timeout(30000)})
 const reader=stream.body.getReader()
 let remaining=''
 const decoder=new TextDecoder()
 async function frame(type){
  while(!remaining.includes('\n\n')){
   const {done,value}=await reader.read()
   assert(!done)
   remaining+=decoder.decode(value,{stream:true})
  }
  const n=remaining.indexOf('\n\n')+2,chunk=remaining.slice(0,n)
  remaining=remaining.slice(n)
  assert(chunk.startsWith('event: '+type+'\n'))
  if(type==='delta')assert(Buffer.byteLength(chunk)<4096)
  return {data:JSON.parse(chunk.split('data: ')[1]),bytes:Buffer.byteLength(chunk)}
 }
 try{
  const initial=await frame('sync')
  assert.equal(initial.data.events.length,4997)
  const before=store.read(id,0,0).rev
  cmd('group','c,d','hi')
  const group=await frame('delta')
  assert.equal(group.data.events.length,2)
  assert.equal(store.read(id,0,0).rev,before+1)
  cmd('post','root','c','say','final')
  const direct=await frame('delta')
  assert.equal(direct.data.members[1].pending,2)
  assert.throws(()=>cmd('close','blocked'),/未确认/)
  assert.throws(()=>run(other,'dismiss',id,'c','5000','x'))
  assert.throws(()=>cmd('dismiss','c','4999','wrong'),/尚未确认/)
  assert.deepEqual(cmd('dismiss','c','4998','partial').cancelled,[4998])
  const partial=await frame('delta')
  assert.equal(partial.data.members[1].pending,1)
  assert.throws(()=>cmd('dismiss','c','4998','duplicate'),/尚未确认/)
  cmd('dismiss','c','5000','unavailable');cmd('dismiss','d','4999','offline')
  cmd('close','completed')
  assert.equal(cmd('show').closed,true)
  assert.equal(store.read(id,5000).events.length,4)
  console.log('PASS clock rollback, full board recovery, SSE bytes initial/group/direct/dismiss',initial.bytes,group.bytes,direct.bytes,partial.bytes)
 }finally{await reader.cancel()}
})
assert.notEqual(store.provision(root,'next',true),id)
