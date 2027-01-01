// Opt-in integration check against the user's installed Codex. No model turn or board command.
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {createInterface} from 'node:readline'

const {version}=JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8'))
const expected=process.argv[2]||'swarm-panel:swarm'
const child=spawn(process.platform==='win32'?'codex.exe':'codex',['app-server','--stdio'],{
 windowsHide:true,stdio:['pipe','pipe','ignore']
})
let seq=0
const pending=new Map()
const lines=createInterface({input:child.stdout})
function fail(error){
 for(const complete of pending.values())complete({error})
 pending.clear()
}
child.on('error',fail)
child.stdin.on('error',fail)
lines.on('close',()=>fail(Error('App Server disconnected')))
lines.on('line',line=>{
 const message=JSON.parse(line)
 if(pending.has(message.id)){
  pending.get(message.id)(message)
  pending.delete(message.id)
 }
})
function send(message){child.stdin.write(JSON.stringify({jsonrpc:'2.0',...message})+'\n')}
function rpc(method,params){
 return new Promise((resolve,reject)=>{
  const id=++seq
  const timer=setTimeout(()=>{pending.delete(id);reject(Error(method+' timed out'))},35000)
  pending.set(id,response=>{
   clearTimeout(timer)
   if(response.error)reject(Error(method+' failed: '+response.error.message))
   else resolve(response.result)
  })
  send({id,method,params})
 })
}

try{
 await rpc('initialize',{clientInfo:{name:'swarm_smoke',title:'Swarm Smoke',version},capabilities:{experimentalApi:true}})
 send({method:'initialized',params:{}})
 const list=await rpc('skills/list',{cwds:[process.cwd()],forceReload:true})
 const skills=list.data.flatMap(x=>x.skills)
 assert(skills.some(s=>s.name===expected&&s.enabled), 'Missing enabled skill '+expected)
 const servers=await rpc('mcpServerStatus/list',{serverName:'swarm-local',limit:100})
 const server=servers.data.find(s=>s.name==='swarm-local')
 assert(server?.tools.swarm_panel&&server.tools.swarm_refresh,'Missing Swarm MCP tools')
 const uri='ui://swarm/panel.html'
 assert(server.resources.some(r=>r.uri===uri))
 const resource=await rpc('mcpServer/resource/read',{server:server.name,uri})
 const page=resource.contents[0].text
 const boot=JSON.parse(page.match(/const boot=(\{.*\})/)[1])
 assert.deepEqual(boot,{panel:true,version,skill:'$'+expected})
 console.log('PASS installed Codex App Server, enabled skill, tools and matching panel',expected,version)
}finally{
 child.stdin.end()
 setTimeout(()=>{if(child.exitCode===null)child.kill()},2000).unref()
}
