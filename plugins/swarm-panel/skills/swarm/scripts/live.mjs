import * as store from './store.mjs'
import http from 'node:http'
import {fork,execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {randomUUID} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import assert from 'node:assert/strict'

const host='127.0.0.1'
const clean=(s,max=700)=>typeof s==='string' && s.trim() && s.length<=max && !/[\x00-\x1f]/.test(s)
const idOK=s=>typeof s==='string' && /^[a-z][a-z0-9_]{0,31}$/.test(s)
const threadOK=s=>typeof s==='string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(s)
const localThread=()=>threadOK(process.env.CODEX_THREAD_ID)?process.env.CODEX_THREAD_ID.toLowerCase():null
// Metadata only. Dispatch and model selection belong to the host.
const validLabel=value=>typeof value==='string'&&/^[a-zA-Z][a-zA-Z0-9_.-]{0,47}$/.test(value)
const openThread=async id=>{
  assert(threadOK(id)&&process.platform==='win32','当前平台请使用会话链接')
  // URI is constructed from a bound UUID, never from post text or a browser-supplied URL.
  await promisify(execFile)('pwsh.exe',['-NoProfile','-NonInteractive','-Command',
    "$ErrorActionPreference='Stop'; Start-Process -FilePath 'codex://threads/"+id+"'"],
    {windowsHide:true,timeout:8000})
}
const terminal=s=>s==='done'||s==='stop'
const validStates=['wait','run','review','done','blocked','stop']
const template=()=>readFileSync(new URL('../assets/live.html',import.meta.url),'utf8')
const pack=data=>JSON.stringify(data).replaceAll('<','\\u003c')
const offline=(html,data)=>html.replace('/*BOOT*/null',()=>pack({...data,id:undefined,offline:true,
  members:data.members.map(({thread,sleeping,waitMode,...m})=>m)}))

function serve(id,previous){
  const boardId=id
  const {root,state,rev,events}=store.read(id)
  const {title}=state
  const page=template(), view='/'+randomUUID()+'/', control='/'+randomUUID()
  const members=new Map(state.members.map(m=>{
    delete m.sleeping;delete m.waitMode
    if(m.id!=='root'&&!terminal(m.state))m.verify=true
    return [m.id,m]
  }))
  const sleepers=new Map(),inbox=new Map((state.inbox||[]).map(([k,seq])=>[k,seq.map(i=>events[i-1])])),received=new Map(state.received)
  let lastNote=0,lastLaunch=0,round=state.round||1
  let closed=state.closed,last=state.last,origin,ack=0,seenAt=0,save,channel,access=Date.now()
  const subscribers=new Set()
  const pending=()=>[...inbox].filter(([,q])=>q.length).map(([id,q])=>[id,q.map(e=>e.seq)])
  const persist=()=>{
    try{save({pid:process.pid,title,closed,round,last,members:[...members.values()],inbox:pending(),received:[...received]},events)}
    catch(e){halt();throw e}
  }
  const roster=()=>[...members.values()].map(m=>({...m,pending:inbox.get(m.id)?.length||0}))
  const snapshot=()=>({id,title,closed,round,last,members:roster(),events})
  const summary=()=>({id,title,round,handle:id+'@'+round,url:origin+view,closed,clients:subscribers.size,displayed:ack,seenAt,latest:events.length,members:[...members.values()],
    pending:pending().map(([id,seq])=>({id,seq})),stalled:!closed&&Date.now()-last>180000&&[...members.values()].some(m=>m.id!=='root'&&!terminal(m.state))})
  const writeSSE=(r,chunk)=>{
    if(r.destroyed||r.writableEnded){subscribers.delete(r);return}
    // Never queue unbounded snapshots behind a slow reader. EventSource reconnects.
    if(r.writableNeedDrain||r.writableLength>1024*1024){subscribers.delete(r);r.destroy();return}
    try{r.write(chunk)}catch{subscribers.delete(r);r.destroy()}
  }
  const stream=(r,type,body)=>writeSSE(r,'event: '+type+'\ndata: '+JSON.stringify(body)+'\n\n')
  let sent=events.length,batching=false
  function sync(){
    if(batching)return
    persist()
    if(subscribers.size){
      const delta={after:sent,round,last,closed,members:roster(),events:events.slice(sent)}
      const chunk='event: delta\ndata: '+JSON.stringify(delta)+'\n\n'
      for(const r of subscribers)writeSSE(r,chunk)
    }
    sent=events.length
  }
  const assertBound=(id,thread)=>{
    const m=members.get(id)
    assert(m?.thread&&thread===m.thread,'仅对应的原生成员会话可接收或确认')
    return m
  }
  // A waiting tool call returns on delivery. Retain the events until the recipient acknowledges them.
  function suspend(id,ms,res,mode,payload){
    const m=members.get(id)
    if(res.destroyed)return payload('disconnected')
    return new Promise(resolve=>{
      let settled=false
      const timer=setTimeout(()=>finish('timeout'),ms)
      function finish(reason,deferSync=false){
        if(settled)return
        settled=true
        clearTimeout(timer);sleepers.delete(id);m.sleeping=false;delete m.waitMode
        res.off('close',cancel)
        resolve(payload(reason))
        if(!deferSync)sync()
      }
      const cancel=()=>finish('disconnected')
      res.once('close',cancel);sleepers.set(id,{finish,watch:mode==='watch'});m.sleeping=true;m.waitMode=mode;sync()
    })
  }
  function waitFor(id,thread,ms,res){
    const m=assertBound(id,thread)
    assert(!sleepers.has(id),'本成员已在等待')
    assert(Number.isInteger(ms)&&ms>=100&&ms<=300000,'等待时间须在 100–300000 ms 之间')
    const pending=()=>inbox.get(id)??[]
    if(closed||m.state==='stop'||pending().length)return {reason:closed?'closed':m.state==='stop'?'stop':'message',messages:pending()}
    return suspend(id,ms,res,'wait',reason=>({reason,messages:pending()}))
  }
  function watchFor(id,afterStr,ms,thread,res){
    const m=assertBound(id,thread)
    assert(!sleepers.has(id),'本成员已在等待')
    assert(/^\d+$/.test(afterStr)&&Number.isSafeInteger(Number(afterStr)),'序号无效')
    assert(Number.isInteger(ms)&&ms>=100&&ms<=300000,'等待时间须在 100–300000 ms 之间')
    const after=Number(afterStr)
    assert(after<=events.length,'起始序号超出当前最新序号 '+events.length)
    const pending=()=>inbox.get(id)??[]
    const newer=()=>events.filter(e=>e.seq>after&&e.from!==id)
    const build=reason=>({reason,stalled:summary().stalled,latest:events.length,messages:pending(),events:newer()})
    if(closed)return build('closed')
    if(m.state==='stop')return build('stop')
    if(pending().length)return build('message')
    if(newer().length)return build('event')
    return suspend(id,ms,res,'watch',build)
  }
  function record(from,to,state,text,actor=from,notify=false,extra={}) {
    last=Date.now()
    const member=members.get(actor)
    if(state!=='say') member.state=state
    const item={seq:events.length+1,at:last,round,from,to,state,text,actor,...extra}
    events.push(item)
    // Only the native host can distinguish a running turn from an idle agent.
    const dispatch=[]
    if(notify){
      for(const m of members.values()){
        if(m.id===from||m.state==='stop'||(to!=='all'&&to!==m.id))continue
        const q=inbox.get(m.id)??[]
        q.push(item);inbox.set(m.id,q)
        const entry=sleepers.get(m.id)
        dispatch.push({target:'/root'+(m.id==='root'?'':'/'+m.id),
          delivery:entry?'wait':!m.thread?'queued':m.id==='root'?'send_message':'check_status'})
        if(entry){entry.finish('message',true)}
      }
    }
    if(state==='stop'){
      if(inbox.get(actor)?.length)item.cancelled=inbox.get(actor).map(e=>e.seq)
      inbox.delete(actor)
      const entry=sleepers.get(actor)
      if(entry){entry.finish('stop',true)}
    }
    let woken=[]
    if(closed){
      woken=[...sleepers.keys()]
      for(const entry of [...sleepers.values()]){entry.finish('closed',true)}
      inbox.clear()
    }else if(!batching){
      for(const [sid,entry] of [...sleepers]){
        if(entry.watch&&sid!==from&&members.get(sid)?.state!=='stop'){
          entry.finish('event',true)
        }
      }
    }
    sync()
    return {seq:item.seq,clients:subscribers.size,...(dispatch.length?{dispatch}:{}),...(woken.length?{woken}:{}),...(item.cancelled?{cancelled:item.cancelled}:{})}
  }
  function command([action,...values],res) {
    access=Date.now()
    const caller=values.pop()
    assert(/^[a-z]+(?:@[1-9]\d*)?$/.test(action),'无效的操作或轮次')
    const [verb,expected='1']=action.split('@')
    action=verb
    if(!['show','read','snapshot'].includes(action))
      assert(expected===String(round),'轮次已变更，请核实原任务并使用对应的 看板ID@轮次')
    if(['assign','report','close','shutdown','continue','bind','profile','dismiss'].includes(action)||(['signal','post'].includes(action)&&values[0]==='root'))
      assert(caller===root,'仅限主会话')
    if(['post','signal'].includes(action)&&values[0]!=='root')assertBound(values[0],caller)
    if(action==='continue'){
      assert(closed,'当前轮仍在进行')
      assert(store.history(root)[0]?.id===boardId,'历史轮仅供回看')
      assert(values.length<=2&&clean(values[0]),'请提供后续任务')
      const redo=new Set(values[1]?.split(',')||[])
      for(const name of redo)assert(name!=='root'&&members.has(name)&&members.get(name).state!=='stop','返工成员不可用')
      for(const m of members.values())if(m.thread)store.checkBinding(m.thread,boardId)
      // Members are inserted in dependency order. Reopen all affected descendants.
      for(const m of members.values())if(m.state!=='stop'&&m.deps.some(d=>redo.has(d)))redo.add(m.id)
      assert(events.length<4950,'请新建看板')
      closed=false;round++;members.get('root').state='run'
      for(const m of members.values())if(m.id!=='root'&&m.state!=='stop'){
        m.verify=true
        if(redo.has(m.id)){m.state='wait';delete m.reported}
      }
      return {...record('root','all','say','第 '+round+' 轮 · '+values[0],'root',false,{redo:[...redo]}),round,handle:boardId+'@'+round}
    }
    if(action==='bind'||action==='profile'){
      assert(values.length===(action==='bind'?4:3),'绑定参数数目不符')
      assert(!closed,'看板已收尾')
      const [name,role,effort,tid]=values,m=members.get(name)
      assert(m&&name!=='root'&&m.state!=='stop'&&validLabel(role),'无效的成员或角色')
      assert(validLabel(effort)&&(!m.effort||m.effort===effort)&&(!m.role||m.role===role),'角色或档位不匹配')
      if(action==='bind'){
        assert(threadOK(tid)&&tid===tid.toLowerCase()&&(!m.thread||m.thread===tid)&&![...members.values()].some(x=>x.id!==name&&x.thread===tid),'线程冲突')
        store.checkBinding(tid,boardId)
        m.thread=tid
      }
      m.role=role;m.effort=effort;m.profile=role+' · '+effort
      sync();return m
    }
    if(action==='show') return summary()
    if(action==='wait')return waitFor(values[0],values[2],Number(values[1]),res)
    if(action==='watch')return watchFor(values[0],values[1],Number(values[2]),values[3],res)
    if(action==='ack'){
      const [id,seq,thread]=values
      assertBound(id,thread)
      const q=inbox.get(id)??[], n=Number(seq)
      if(received.get(id)===n)return {ack:n,duplicate:true}
      assert(q.some(e=>e.seq===n),'只能确认实际发给本成员的消息')
      inbox.set(id,q.filter(e=>e.seq>n));received.set(id,n);sync()
      return {ack:n}
    }
    if(action==='read'){
      const [who='all',after='0']=values
      assert(values.length<=2&&(who==='all'||members.has(who)) && /^\d+$/.test(after),'成员或序号无效')
      return events.filter(e=>e.seq>Number(after)&&(who==='all'||e.to==='all'||e.to===who||e.from===who))
    }
    if(action==='snapshot')return snapshot()
    if(action==='shutdown'){
      assert(closed,'收尾后才能关闭服务')
      halt()
      return {closed:true}
    }
    assert(!closed,'已收尾，不可继续发帖')
    if(action==='group'){
      assert(caller===root&&values.length===2&&clean(values[1]),'仅主会话可群发')
      const names=[...new Set(values[0].split(','))]
      assert(names.length>0&&names.every(n=>n!=='root'&&members.has(n)&&members.get(n).state!=='stop')&&events.length+names.length<=5000,'目标无效或消息已满')
      batching=true
      let replies
      try{replies=names.map(n=>record('root',n,'say',values[1],'root',true))}
      finally{batching=false}
      for(const [sid,entry] of [...sleepers])if(entry.watch&&sid!=='root')entry.finish('event',true)
      sync()
      return replies
    }
    if(action==='join'){
      const [id,role,thread]=values,m=members.get(id)
      assert(m&&id!=='root'&&m.state!=='stop'&&validLabel(role),'请先登记成员和有效角色')
      assert(threadOK(thread)&&(!m.thread||m.thread===thread)&&![...members.values()].some(x=>x.id!==id&&x.thread===thread),'会话标识无效、重复或不匹配')
      assert(!m.role||role===m.role,'角色已绑定')
      store.checkBinding(thread,boardId)
      m.thread=thread;m.role=role;m.profile??=role;delete m.verify;sync()
      const q=inbox.get(id)??[]
      return {id,thread,role,profile:m.profile,...(q.length?{pending:q.map(e=>e.seq),messages:q}:{})}
    }
    if(action==='dismiss'){
      const [name,through,reason]=values,q=inbox.get(name)||[]
      assert(values.length===3&&name!=='root'&&clean(reason,600)&&/^\d+$/.test(through),'请指定成员、最高待处理序号和作废原因')
      const end=q.findIndex(e=>e.seq===Number(through))
      assert(end>=0,'请选择该成员尚未确认的消息')
      const cancelled=q.slice(0,end+1).map(e=>e.seq)
      inbox.set(name,q.slice(end+1))
      return record('root',name,'say','作废未确认消息至 #'+through+' · '+reason,'root',false,{cancelled})
    }
    if(action==='close'){
      assert(values.length===1&&clean(values[0]),'请提供收尾说明');assert(!pending().length,'仍有未确认的定向消息')
      assert([...members.values()].every(m=>m.id==='root'||terminal(m.state)),'仍有未完成的任务')
      closed=true
      return record('root','all','done',values[0])
    }
    // Allow one terminal transition for each outstanding member even at capacity.
    const closingMember=['report','post'].includes(action)&&terminal(values[2])&&members.has(values[0])&&!terminal(members.get(values[0]).state)
    assert(events.length<5000||closingMember,'消息已满，仅允许确认、完成、停止和收尾')
    if(action==='assign'){
      const [id,brief,needs]=values
      assert(values.length<=3&&idOK(id)&&id!=='all'&&id!=='user'&&!members.has(id)&&clean(brief,260),'成员名称重复或无效，职责须为单行')
      const deps=needs?[...new Set(needs.split(','))]:[]
      assert(deps.every(d=>members.has(d)&&d!=='root'&&members.get(d).state!=='stop'),'先登记依赖项')
      members.set(id,{id,brief,state:'wait',deps})
      return record('root',id,'wait',brief,id)
    }
    assert(['post','report','signal'].includes(action),'未知操作')
    const [id,target,state,text]=values
    assert(values.length===4&&members.has(id)&& (target==='all'||members.has(target)) &&clean(text),'检查发送者、收件人及消息（单行，最多 700 字）')
    const member=members.get(id)
    assert(state==='say'||validStates.includes(state),'未知状态')
    assert(id!=='root'||state==='say','协调者用 say 发消息，结束用 close')
    assert(member.state!=='stop','成员已停止')
    if(action==='signal')assert(state==='say'&&(target==='all'||(members.has(target)&&members.get(target).state!=='stop')),'唤醒仅限未停止的已登记成员，使用 say')
    if(target!=='all'&&target!==id&&action!=='report')assert(members.get(target).state!=='stop','目标已停止')
    if(['run','review','done'].includes(state))
      assert(member.deps.every(d=>members.get(d).state==='done'),'依赖尚未完成')
    if(member.state==='done' && !['done','say'].includes(state))
      assert(![...members.values()].some(m=>m.deps.includes(id)&&['run','review','done'].includes(m.state)),'先暂停受影响的下游任务')
    if(action==='report'){
      assert(id!=='root' && target===id,'代报格式为 report 成员 成员 状态 摘要')
      if(state!=='say')member.reported=true
      return record('root',id,state,text,id,false,{reported:true})
    }
    assert(round===1||!member.verify,'本轮请先 join 重新接手')
    if(state!=='say')delete member.reported
    delete member.verify
    return record(id,target,state,text,id,action==='signal'||(target!=='all'&&target!==id&&state==='say'))
  }
  const server=http.createServer(async(req,res)=>{
    res.setHeader('Cache-Control','no-store')
    res.setHeader('X-Content-Type-Options','nosniff')
    res.setHeader('Referrer-Policy','no-referrer')
    res.setHeader('Cross-Origin-Resource-Policy','same-origin')
    res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
    const send=(code,body='')=>{
      if(res.destroyed||res.writableEnded||res.headersSent)return
      res.writeHead(code,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(body))
    }
    try{
      if(req.headers.host!==origin.slice(7)|| (req.headers.origin && req.headers.origin!==origin)) return send(403)
      if(req.method==='GET' && req.url===view){
        res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'})
        res.end(page);return
      }
      if(req.method==='GET' && req.url===view+'events'){
        if(subscribers.size>=24)return send(429)
        res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','X-Accel-Buffering':'no'})
        subscribers.add(res);res.on('close',()=>subscribers.delete(res));res.on('error',()=>subscribers.delete(res))
        stream(res,'sync',snapshot());return
      }
      if(req.method==='POST' && req.url===view+'seen'&&req.headers.origin===origin){
        const raw=req.headers['x-last-seen']
        const n=/^\d+$/.test(raw??'')?Number(raw):-1
        if(Number.isSafeInteger(n)&&n>=0&&n<=events.length){ack=Math.max(ack,n);seenAt=Date.now()}
        return send(200,true)
      }
      if(req.method==='POST'&&req.url===view+'note'){
        if(req.headers.origin!==origin||req.headers['sec-fetch-site']!=='same-origin'||req.headers['x-swarm-note']!=='1'||req.headers['content-type']!=='application/json')return send(403)
        let body=''
        req.setEncoding('utf8')
        for await(const piece of req){body+=piece;assert(body.length<=4096,'留言过长')}
        const {to,text,round:expected}=JSON.parse(body)
        assert(expected===round,'轮次已变更，请重新确认留言')
        assert(!closed&&events.length<5000&&clean(text,680),'看板已关闭或留言无效')
        assert(to==='all'||(members.has(to)&&members.get(to).state!=='stop'),'收件人不可用')
        assert(Date.now()-lastNote>=600,'请稍后再发')
        lastNote=Date.now()
        return send(200,record('user',to,'say',text,'user',true))
      }
      if(req.method==='POST'&&req.url===view+'open'&&req.headers.origin===origin&&req.headers['sec-fetch-site']==='same-origin'){
        const id=req.headers['x-swarm-member'],m=members.get(id)
        if(!m?.thread||!idOK(id))return send(404)
        if(Date.now()-lastLaunch<900)return send(429)
        lastLaunch=Date.now()
        await openThread(m.thread)
        return send(200,{launched:true})
      }
      if(req.method!=='POST'||req.url!==control||req.headers.origin||req.headers['content-type']!=='application/json')return send(404)
      let body=''
      req.setEncoding('utf8')
      for await(const piece of req){body+=piece;assert(body.length<=8192,'请求过长')}
      const args=JSON.parse(body)
      assert(Array.isArray(args)&&args.every(a=>typeof a==='string'),'无效参数')
      const result=await command(args,res)
      if(!res.destroyed)send(200,result)
    }catch(e){send(400,{error:e.message})}
  })
  let ending=false
  function halt(){
    if(ending)return
    ending=true;store.publish(id,channel,null)
    for(const entry of [...sleepers.values()])entry.finish('closed',true)
    clearInterval(timer);server.close()
    setTimeout(()=>server.closeAllConnections(),50).unref()
  }
  // A failed test suite may exit before its detached fixture receives shutdown.
  const testOwner=process.env.SWARM_TEST_DIR&&Number(process.env.SWARM_TEST_OWNER)
  if(Number.isSafeInteger(testOwner)&&testOwner>0)setInterval(()=>{
    try{process.kill(testOwner,0)}catch(e){if(e.code==='ESRCH')halt()}
  },1000).unref()
  const timer=setInterval(()=>{
    if(store.endpoint(id)!==channel||(!subscribers.size&&!sleepers.size&&Date.now()-access>(closed?15:120)*60000))return halt()
    for(const r of [...subscribers])writeSSE(r,': heartbeat\n\n')
  },15000)
  server.listen(0,host,()=>{
    const port=server.address().port
    origin='http://'+host+':'+port
    channel=port+':'+control.slice(1)
    if(!store.publish(id,previous||null,channel,rev)){server.close();process.send({retry:true});process.disconnect();return}
    save=store.writer(id,channel,rev,events.length)
    persist()
    process.send({id,url:origin+view,channel})
    process.disconnect()
  })
}

const postControl=(port,path,payload,timeout)=>new Promise((resolve,reject)=>{
  const body=JSON.stringify(payload)
  const req=http.request({host,port,path,method:'POST',agent:false,headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)},signal:AbortSignal.timeout(timeout)},res=>{
    let text=''
    res.setEncoding('utf8')
    res.on('data',chunk=>text+=chunk)
    res.on('end',()=>{
      try{resolve({ok:res.statusCode>=200&&res.statusCode<300,data:JSON.parse(text)})}
      catch{reject(Error('无效的通道'))}
    })
    res.on('error',reject)
  })
  req.on('error',reject)
  req.end(body)
})

async function connect(id){
  for(let n=0;n<4;n++){
    const previous=store.endpoint(id)
    let alive=true
    if(previous){
      const pid=store.serverPid(id)
      if(pid)try{process.kill(pid,0)}catch(e){if(e.code==='ESRCH')alive=false}
    }
    if(previous&&alive){
      const [port,key]=previous.split(':')
      try{
        const r=await postControl(+port,'/'+key,['show',localThread()||''],4000)
        if(r.ok&&r.data.id===id)return {channel:previous,...r.data}
        throw Error('原服务响应异常')
      }catch(e){if(!['ECONNREFUSED','ECONNRESET'].includes(e.code))throw e}
    }
    const child=fork(fileURLToPath(import.meta.url),['serve',id,previous||''],{detached:true,windowsHide:true,stdio:['ignore','ignore','ignore','ipc'],execArgv:[]})
    const r=await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{child.kill();reject(Error('启动超时'))},10000)
      child.once('error',reject)
      child.once('exit',()=>{clearTimeout(timer);reject(Error('看板服务启动失败'))})
      child.once('message',m=>{clearTimeout(timer);child.unref();resolve(m)})
    })
    if(r.retry)await new Promise(done=>setTimeout(done,40))
  }
  throw Error('看板连接冲突，请稍后重试')
}
// A cold native agent tree can omit idle threads. Only suggest IDs for the
// coordinator to check. The CLI cannot decide whether a native turn is active.
function assertResumable(id,caller){
  const latest=store.history(caller)[0]
  assert(latest?.root===caller,'仅主会话可续接，请用 open 查看')
  assert(latest.id===id,'历史轮仅供回看，请用 open 查看')
}
function resumePlan(board,caller){
  assertResumable(board.id,caller)
  const members=new Map(board.members.map(m=>[m.id,m]))
  assert(members.get('root')?.thread===caller,'主会话绑定不匹配')
  const targets=[],skipped=[]
  for(const m of members.values()){
    if(m.id==='root')continue
    let reason
    if(m.state==='stop')reason='stop'
    else if(board.closed)reason='closed'
    else if(!threadOK(m.thread))reason='unbound'
    else if(!validLabel(m.role)||!validLabel(m.effort))reason='check-profile'
    else if(m.sleeping)reason='waiting-for-message'
    else if(m.state==='blocked'||m.deps.some(id=>members.get(id)?.state!=='done'))reason='blocked'
    if(reason)skipped.push({id:m.id,reason})
    else targets.push({id:m.id,target:m.thread,role:m.role,effort:m.effort,state:m.state})
  }
  return {needsContinue:board.closed,targets,skipped}
}
async function backendGeneration(){
  assert(process.platform==='win32','自动恢复需要 Windows 桌面后端，请使用手动 resume')
  const script=`$p=Get-Process -Id ${process.pid}
    while($p -and $p.Name -ne 'codex'){$p=$p.Parent}
    if(!$p -or $p.Parent.Name -ne 'ChatGPT'){throw '未找到 Codex 桌面后端'}
    "$($p.Id)-$($p.StartTime.ToFileTimeUtc())"`
  const {stdout}=await promisify(execFile)('pwsh.exe',['-NoProfile','-NonInteractive','-Command',script],
    {windowsHide:true,timeout:8000})
  assert(/^\d+-\d+$/.test(stdout.trim()),'未取得后端标识')
  return stdout.trim()
}
async function main([action,key,...args]){
  const caller=localThread()
  if(['checkpoint','arm','wake','confirm','disarm','recovery'].includes(action)){
    const round=Number(args.shift())
    const backend=['arm','wake','confirm'].includes(action)?await backendGeneration():null
    return console.log(JSON.stringify(store.recovery(caller,key,round,action,args,backend)))
  }
  if(action==='serve'&&process.send)return serve(key,args[0])
  if(action==='history')return console.log(JSON.stringify(store.history(caller)))
  if(action==='start'||action==='new'){
    assert(clean(key,160)&&!args.length,'start "任务标题"')
    const {id,reused}=store.provision(caller,key,action==='new',true)
    const r=await connect(id)
    return console.log(JSON.stringify({...r,reused}))
  }
  assert(/^[a-z]+$/.test(action||''),'无效的操作')
  const qualified=/^([0-9a-f-]{36}|current)@([1-9]\d*)$/i.exec(key||'')
  if(qualified)key=qualified[1]
  if(action==='open'||action==='resume'){
    const id=store.resolve(caller,key==='current'?null:key)
    if(action==='resume')assertResumable(id,caller)
    const board=await connect(id)
    if(qualified)assert(String(board.round)===qualified[2],'轮次已变更')
    if(action==='resume')board.resumePlan=resumePlan(board,caller)
    return console.log(JSON.stringify(board))
  }
  if(action==='bind'&&threadOK(args[3]))args[3]=args[3].toLowerCase()
  if(action==='join'&&store.uuid(key))key=(await connect(key)).channel
  else if(key==='current'||store.uuid(key))key=(await connect(store.resolve(caller,key==='current'?null:key))).channel
  const match=/^([0-9]{1,5}):([a-f0-9-]{36})$/.exec(key??'')
  assert(match,'请传入 current、看板 id 或本轮 channel')
  let timeout=12000
  if(['wait','watch','ack','join'].includes(action)){
    const thread=localThread()
    assert(thread,'当前进程未获得原生 CODEX_THREAD_ID')
    const usage={
      join:'join <board> <member> <role>，不要追加推理强度或线程 ID',
      ack:'ack <board> <member> <seq>',
      wait:'wait <board> <member> [milliseconds]',
      watch:'watch <board> <member> [after] [milliseconds]'
    }[action]
    assert(args.length>=1,usage)
    if(action==='wait'){args[1]??='120000';timeout=306000}
    if(action==='watch'){args[1]??='0';args[2]??='120000';timeout=306000}
    assert(args.length===(action==='watch'?3:2),usage)
    args.push(thread)
  }
  const {ok,data}=await postControl(Number(match[1]),'/'+match[2],[qualified?action+'@'+qualified[2]:action,...args,caller||''],timeout)
  if(!ok)throw Error(data.error||'无效的通道')
  if(action==='snapshot')process.stdout.write(offline(template(),data))
  else console.log(JSON.stringify(data))
}
main(process.argv.slice(2)).catch(e=>{console.error(e.message);process.exitCode=1})
