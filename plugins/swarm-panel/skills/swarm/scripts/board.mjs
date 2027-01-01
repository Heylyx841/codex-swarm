// One local file per run. Only the coordinator appends events. No daemon or network.
import { readFileSync, writeFileSync, lstatSync } from 'node:fs'
import { randomUUID, createHash } from 'node:crypto'
import { basename, resolve } from 'node:path'
import assert from 'node:assert/strict'

const states = ['wait','run','review','done','blocked','stop']
const labels = ['待开始','进行中','待复核','已完成','受阻','已停止']
const finished = s => ['done','stop'].includes(s)
const valid = s => typeof s === 'string' && s.trim() && s.length <= 300 && !/[\x00-\x1f]/.test(s)
const esc = s => s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;')
const tag = 'SWARM/1:'
const digest = data => createHash('sha256').update(data).digest('hex')
const safeId = /^[a-z][a-z0-9_]{0,31}$/
const template = readFileSync(new URL('../assets/board.html',import.meta.url),'utf8')

const legacy=template.slice(0,template.indexOf('<!--SWARM/2-->'))
function encode(value,previous=''){
  const json=JSON.stringify(value).replaceAll('<','\\u003c')
  const hash=digest(previous+'\n'+json)
  return {line:'<script type="application/json" data-hash="'+hash+'">'+json+'</script>\n',hash}
}
function readLog(raw){
  const lines=raw.slice(template.length).split('\n')
  assert(lines.pop()===''&&lines.length,'写入中断')
  let board,hash=''
  for(const line of lines){
    const match=/^<script type="application\/json" data-hash="[a-f0-9]{64}">(.*)<\/script>$/s.exec(line)
    assert(match,'格式不符或写入中断')
    const value=JSON.parse(match[1]),record=encode(value,hash)
    assert(record.line===line+'\n','看板发生外部变化')
    hash=record.hash
    if(!board){
      assert(valid(value.title),'无效标题')
      board={title:value.title,members:{},events:[],closed:false}
    }else{
      assert(!value.title&&Number.isSafeInteger(value.at)&&(value.state!=='close'||value.id==='root'),'无效事件')
      apply(board,value)
    }
  }
  return {board,raw,hash}
}

function apply(board,event,legacyRead=false) {
  const {id,state,note,deps=[]} = event
  assert(!board.closed,'本轮已关闭')
  assert(valid(note),'请填写不超过 300 字的单行摘要')
  if (state === 'close') {
    const list = Object.values(board.members)
    assert(list.length && list.every(m=>finished(m.state)),'仍有未结束的任务')
    board.closed = true
  } else {
    assert(safeId.test(id) && states.includes(state),'任务名或状态无效')
    const old = Object.hasOwn(board.members,id) ? board.members[id] : undefined
    assert(!old || old.state !== 'stop','已停止的任务不能重启，请换新名称')
    assert(!old || !deps.length,'只在首次登记时指明依赖')
    const needs = old?.deps ?? deps
    assert(needs.every(d=>Object.hasOwn(board.members,d) && d!==id),'先登记上游任务')
    if(!old&&!legacyRead)assert(needs.every(d=>board.members[d].state!=='stop'),'上游已停止，请更换依赖')
    if (['run','review','done'].includes(state))
      assert(needs.every(d=>board.members[d].state==='done'),'依赖尚未完成')
    if (old?.state==='done' && state!=='done')
      assert(!Object.values(board.members).some(m=>m.deps.includes(id) && ['run','review','done'].includes(m.state)), '先将受影响的下游退回等待或阻塞状态')
    board.members[id] = {id,state,note,deps:needs,brief:old?.brief??note}
  }
  board.events.push(event)
}

function render(board) {
  const members = Object.values(board.members)
  const done = members.filter(m=>m.state==='done').length
  const cards = members.map(m=>'<article class="'+m.state+'"><div><b>@'+m.id+'</b><span>'+labels[states.indexOf(m.state)]+'</span></div><p>'+esc(m.brief)+'</p>'+
    (m.note!==m.brief?'<small>'+esc(m.note)+'</small>':'')+
    (m.deps.length?'<footer>依赖　@'+m.deps.join(' · @')+'</footer>':'')+'</article>').join('')
  const log = board.events.slice().reverse().map(e=>'<li><time>'+esc(new Date(e.at).toLocaleTimeString('zh-CN',{hour12:false}))+'</time><strong>@'+e.id+'</strong><em>'+(e.state==='close'?'已收尾':labels[states.indexOf(e.state)])+'</em><span>'+esc(e.note)+'</span></li>').join('')
  const data = Buffer.from(JSON.stringify(board),'utf8').toString('base64')
  return '<main class="'+(board.closed?'closed':'live')+'"><header>SWARM　 /　'+(board.closed?'已收尾':'协调者更新 · 每 5 秒刷新')+'</header><h1>'+esc(board.title)+'</h1><label>已完成 '+done+' / '+members.length+'</label><progress max="'+(members.length||1)+'" value="'+done+'"></progress><section>'+cards+'</section><h2>事件记录</h2><ol>'+log+'</ol></main>\n<!--'+tag+data+'-->\n'
}

function read(path) {
  assert(/^swarm-[0-9a-f-]{36}\.html$/.test(basename(path)),'仅支持本工具生成的看板')
  const st=lstatSync(path)
  assert(st.isFile() && st.nlink===1 && !st.isSymbolicLink() && st.size<16*1024*1024,'文件类型或大小异常')
  const raw=readFileSync(path,'utf8')
  if(raw.startsWith(template))return readLog(raw)
  assert(raw.startsWith(legacy) && raw.endsWith('-->\n'),'格式不符或写入中断')
  const chunks=raw.slice(legacy.length).split(/<!--SWARM\/1:([A-Za-z0-9+/=]+)-->\n/)
  const last=JSON.parse(Buffer.from(chunks.at(-2),'base64').toString('utf8'))
  const board={title:last.title,members:{},events:[],closed:false}
  assert(valid(board.title),'无效标题')
  // Rebuild from validated events. Refuse files changed outside the coordinator.
  let expected=legacy+render(board)
  for(const event of last.events){
    assert(event.state!=='close'||event.id==='root')
    apply(board,event,true)
    expected+=render(board)
  }
  // Legacy files included locale-dependent display times in each snapshot.
  // Compare canonical timestamps in the embedded events and all non-time markup.
  const canonical=s=>s.replace(/<time>(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d<\/time>/g,'<time></time>')
  assert(digest(canonical(raw))===digest(canonical(expected)),'看板发生外部变化，请保留原文件并改用聊天看板')
  return {board,raw}
}

function run([action,arg,...args]){
  if(action==='new'){
    assert(valid(arg) && !args.length,'new "任务标题"')
    const path=resolve('swarm-'+randomUUID()+'.html')
    writeFileSync(path,template+encode({title:arg}).line,{flag:'wx'})
    console.log(path)
    return
  }
  assert(['post','show','close'].includes(action) && arg,'使用 new、post、show 或 close')
  const path=resolve(arg)
  const {board,raw,hash}=read(path)
  if(action!=='show'){
    const [id,state,note,dependencies]=action==='close'?['root','close',...args]:args
    assert(action==='close'?args.length===1:args.length>=3 && args.length<=4 && state!=='close','参数错误')
    apply(board,{id,state,note,deps:dependencies?dependencies.split(','):[],at:Date.now()})
    const chunk=hash?encode(board.events.at(-1),hash).line:render(board)
    assert(Buffer.byteLength(raw+chunk)<16*1024*1024,'看板过大，请改用聊天看板')
    assert(readFileSync(path,'utf8')===raw,'文件被并发更改')
    writeFileSync(path,chunk,{flag:'a'})
  }
  console.log(JSON.stringify({closed:board.closed,members:Object.values(board.members),last:board.events.at(-1)}))
}
try{run(process.argv.slice(2))}catch(e){console.error(e.message);process.exitCode=1}
