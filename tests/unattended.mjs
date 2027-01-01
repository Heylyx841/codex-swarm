import {spawn,spawnSync} from 'node:child_process'
import {mkdirSync} from 'node:fs'
import {randomUUID} from 'node:crypto'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import assert from 'node:assert/strict'
const dir=process.env.SWARM_TEST_DIR
if(!dir)throw Error('Set SWARM_TEST_DIR')
const scripts=join(join(import.meta.dirname,'../plugins/swarm-panel/skills/swarm'),'scripts')
const url=pathToFileURL(join(scripts,'store.mjs')).href
process.env.SWARM_TEST_DIR=join(dir,randomUUID())
mkdirSync(process.env.SWARM_TEST_DIR,{recursive:true})
const store=await import(url)
const root=randomUUID(),worker=randomUUID()
function run(thread,...args){
 const p=spawnSync(process.execPath,[join(scripts,'live.mjs'),...args],{windowsHide:true,encoding:'utf8',env:{...process.env,CODEX_THREAD_ID:thread}})
 if(p.status!==0)throw Error(p.stderr)
 return JSON.parse(p.stdout)
}
const cmd=(...args)=>run(root,...args)
const {id}=cmd('start','无人值守隔离测试')
function claim(){
 return new Promise((resolve,reject)=>{
  const src='import {recovery} from '+JSON.stringify(url)+';console.log(JSON.stringify(recovery(...process.argv.slice(1),1,"wake",[],"2-102")))'
  const p=spawn(process.execPath,['--input-type=module','-e',src,root,id],{windowsHide:true})
  let out='',err=''
  p.stdout.on('data',s=>out+=s);p.stderr.on('data',s=>err+=s)
  p.on('error',reject);p.on('close',n=>n?reject(Error(err)):resolve(JSON.parse(out)))
 })
}
try{
 cmd('assign',id,'worker','独立步骤')
 cmd('bind',id,'worker','worker','medium',worker)
 assert.throws(()=>store.recovery(root,id,1,'arm',[],'1-101'),/主会话断点/)
 const step=['checkpoint',id,'1','part-1','receipt 1','part 2']
 assert.equal(cmd(...step).duplicate,false)
 assert.equal(cmd(...step).duplicate,true)
 assert.throws(()=>cmd(...step.slice(0,-1),'other'),/不同凭据/)
 assert.throws(()=>run(worker,...step),/执行中/)
 run(worker,'post',id,'worker','all','run','执行')
 assert.equal(run(worker,...step).member,'worker')
 assert.throws(()=>store.recovery(worker,id,1,'arm',[],'1-101'),/仅主会话/)
 assert.throws(()=>store.recovery(randomUUID(),id,1,'recovery'),/未绑定/)
 assert.equal(store.recovery(root,id,1,'arm',[],'1-101').armed,true)
 assert.equal(store.recovery(root,id,1,'wake',[],'1-101').resume,false)
 const claims=await Promise.all([claim(),claim(),claim(),claim()])
 assert.equal(claims.filter(c=>c.resume).length,1)
 assert.equal(claims.find(c=>c.resume).steps.length,2)
 const wake=epoch=>store.recovery(root,id,1,'wake',[],epoch)
 assert.equal(wake('1-101').resume,false)
 assert.equal(wake('2-102').resume,false)
 assert.throws(()=>store.recovery(root,id,1,'confirm',[],'1-101'),/没有待确认/)
 const now=Date.now
 try{
  Date.now=()=>now()+310000
  assert.equal(wake('1-101').resume,false)
  assert.equal(wake('2-102').retry,true)
  assert.equal(store.recovery(root,id,1,'confirm',[],'2-102').confirmed,true)
  Date.now=()=>now()+650000
  assert.equal(wake('2-102').resume,false)
 }finally{Date.now=now}
 assert.equal(cmd('recovery',id,'1').steps.length,2)
 assert.equal(cmd('disarm',id,'1').armed,false)
 assert.equal(store.recovery(root,id,1,'wake',[],'3-103').resume,false)
 store.recovery(root,id,1,'arm',[],'3-103')
 cmd('report',id,'worker','worker','stop','停止')
 assert.throws(()=>run(worker,...step),/执行中/)
 cmd('close',id,'结束')
 assert.equal(store.recovery(root,id,1,'wake',[],'4-104').resume,false)
 cmd('continue',id,'第二轮')
 assert.throws(()=>store.recovery(root,id,1,'wake',[],'4-104'),/轮次/)
 assert.deepEqual(cmd('recovery',id,'2').steps,[])
 cmd('close',id+'@2','验收')
 console.log('PASS receipts, thread isolation, duplicate/conflict, one of four concurrent claims, disarm, stop, closed, stale round')
}finally{if(cmd('show',id).closed)cmd('shutdown',cmd('show',id).handle)}
