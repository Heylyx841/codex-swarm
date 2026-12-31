const {chromium}=require('playwright')
const {spawn}=require('node:child_process')
const {join}=require('node:path')
const {createInterface}=require('node:readline')
const {randomUUID}=require('node:crypto')
const {pathToFileURL}=require('node:url')
const fs=require('node:fs')
const assert=require('node:assert/strict')
if(!process.env.SWARM_TEST_DIR)throw Error('Test directory required')
const dir=process.env.SWARM_TEST_DIR=join(process.env.SWARM_TEST_DIR,randomUUID())
fs.mkdirSync(dir,{recursive:true})
const skill=join(__dirname,'../plugins/swarm-panel/skills/swarm')
const mcp=spawn(process.execPath,[join(__dirname,'../plugins/swarm-panel/panel.mjs')],{windowsHide:true,stdio:['pipe','pipe','inherit']})
let n=0,browser,calls=0,largest=0
const queue=new Map()
createInterface({input:mcp.stdout}).on('line',s=>{
 const msg=JSON.parse(s)
 largest=Math.max(largest,Buffer.byteLength(s))
 queue.get(msg.id)?.(msg.result)
 queue.delete(msg.id)
})
function rpc(method,params){
 const id=++n
 return new Promise((ok,no)=>{
  const timeout=setTimeout(()=>no(Error(method+' timeout')),5000)
  queue.set(id,r=>{clearTimeout(timeout);ok(r)})
  mcp.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n')
 })
}
const root=randomUUID()
const tool=(name,args={})=>rpc('tools/call',{name,arguments:args,_meta:{threadId:root}})
async function test(){
 const store=await import(pathToFileURL(join(skill,'scripts/store.mjs')))
 const id=store.provision(root,'五千条记录测试',false)
 const ch=randomUUID(),ts=Date.now()
 assert(store.publish(id,null,ch))
 const write=store.writer(id,ch,0,0)
 const events=Array.from({length:5000},(_,i)=>({
  from:i%2?'worker':'root',to:i%2?'root':'worker',actor:i%2?'worker':'root',state:'say',
  at:ts-500000+i*100,seq:i+1,text:i===9?'唯一匹配的早期消息':i===4999?'末条记录':('测试消息 '+(i+1)+' '+(i%10===0?'示例'.repeat(335):'检查分页与回放'))
 }))
 const members=[{id:'root',thread:root,state:'run',brief:'协调者',deps:[]},{id:'worker',thread:randomUUID(),state:'run',brief:'示例成员',deps:[],sleeping:true}]
 write({title:'五千条记录测试',last:ts,round:1,closed:false,members,inbox:[],received:[]},events)
 const initial=await tool('swarm_panel')
 assert.equal(initial._meta.view.total,5000);assert.equal(initial._meta.view.events.length,128)
 assert.equal(initial._meta.view.online,false);assert(initial._meta.view.members[1].verify);assert(!initial._meta.view.members[1].sleeping)
 const html=(await rpc('resources/read',{uri:'ui://swarm/panel.html'})).contents[0].text
 browser=await chromium.launchPersistentContext(join(dir,'chrome'),{channel:'chrome',headless:true,viewport:{width:370,height:700},args:['--disable-background-networking','--no-first-run']})
 const page=browser.pages()[0],errors=[]
 page.on('pageerror',e=>errors.push(e.message))
 page.setDefaultTimeout(6000)
 let offset=128
 await page.exposeFunction('refresh',async ({name,arguments:args})=>{
  const r=await tool(name,args)
  if(r._meta.view){
   const v=r._meta.view
   if(v.after!==offset||v.events[0].seq!==offset+1||v.events.length>128)errors.push('invalid page')
   offset+=v.events.length;calls++
  }
  return r
 })
 const start=Date.now()
 await page.evaluate(({html,initial})=>{
  window.addEventListener('message',async e=>{
   const {id,method,params}=e.data
   const send=m=>e.source.postMessage({jsonrpc:'2.0',...m},'*')
   if(method==='ui/initialize')send({id,result:{}})
   if(method==='ui/notifications/initialized')send({method:'ui/notifications/tool-result',params:initial})
   if(method==='tools/call')send({id,result:await window.refresh(params)})
  })
  const frame=document.createElement('iframe')
  frame.style='border:none;width:100%;height:650px';frame.srcdoc=html;document.body.append(frame)
 },{html,initial})
 const ui=page.frameLocator('iframe')
 await ui.locator('#feed').getByText('末条记录',{exact:true}).waitFor({timeout:35000})
 assert.equal(offset,5000);assert.equal(calls,39)
 assert.equal(await ui.locator('article').count(),80)
 assert.equal(await ui.locator('#range').innerText(),'4921–5000 / 5000')
 assert((await ui.locator('#connection').innerText()).includes('离线'))
 console.log('PASS 5000 events, 40 pages, 80 visible, offline correctly marked, mock bridge '+(Date.now()-start)+' ms, max RPC bytes '+largest)
 await ui.locator('#older').click()
 assert.equal(await ui.locator('#range').innerText(),'4841–4920 / 5000')
 await ui.locator('#newer').click()
 await ui.locator('#q').fill('唯一匹配的早期消息')
 assert.equal(await ui.locator('article').count(),1)
 await ui.locator('#q').fill('')
 await ui.locator('button[data-tab=graph]').click()
 assert.equal(await ui.locator('#playhead').innerText(),'5000 / 5000')
 await ui.locator('#prev').click()
 assert.equal(await ui.locator('#playhead').innerText(),'4999 / 5000')
 assert.deepEqual(errors,[])
 console.log('PASS page navigation, full search, graph replay, no browser exceptions')
}
test().catch(e=>{console.error(e);process.exitCode=1}).finally(async()=>{mcp.stdin.end();if(browser)await browser.close()})
