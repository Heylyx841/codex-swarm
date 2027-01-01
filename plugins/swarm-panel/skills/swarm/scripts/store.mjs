import {DatabaseSync} from 'node:sqlite'
import {randomUUID,createHash} from 'node:crypto'
import {homedir} from 'node:os'
import {mkdirSync} from 'node:fs'
import {join,isAbsolute} from 'node:path'
import assert from 'node:assert/strict'

export const uuid=s=>typeof s==='string'&&/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(s)
const dir=process.env.SWARM_TEST_DIR||process.env.SWARM_DATA_DIR||join(homedir(),'.codex-swarm')
assert(isAbsolute(dir),'Use an absolute Swarm data directory')
const path=join(dir,'swarm.db')
let connection
function db(){
 if(connection)return connection
 mkdirSync(dir,{recursive:true,mode:0o700})
 const c=new DatabaseSync(path)
 c.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;'+
 'CREATE TABLE IF NOT EXISTS boards(id TEXT PRIMARY KEY, root TEXT NOT NULL, created INTEGER, rev INTEGER, state TEXT, endpoint TEXT);'+
 'CREATE INDEX IF NOT EXISTS roots ON boards(root,created);'+
 'CREATE TABLE IF NOT EXISTS posts(board TEXT, seq INTEGER, event TEXT, PRIMARY KEY(board,seq));'+
 'CREATE TABLE IF NOT EXISTS bindings(thread TEXT, board TEXT, PRIMARY KEY(thread,board));'+
 'CREATE TABLE IF NOT EXISTS panels(session TEXT PRIMARY KEY, board TEXT);')
 connection=c
 return c
}
const stmt=s=>db().prepare(s)
function txn(fn,write=true){
 const c=db()
 c.exec(write?'BEGIN IMMEDIATE':'BEGIN')
 try{const r=fn();c.exec('COMMIT');return r}catch(e){c.exec('ROLLBACK');throw e}
}
export function dataVersion(){return stmt('PRAGMA data_version').get().data_version}
export function history(thread){
 assert(uuid(thread),'当前环境没有可绑定的 CODEX_THREAD_ID')
 return stmt('SELECT id,created,root, json_extract(state,\'$.title\') title, json_extract(state,\'$.closed\') closed FROM boards JOIN bindings ON board=id WHERE thread=? ORDER BY closed ASC,boards.rowid DESC LIMIT 100').all(thread)
}
export function resolve(thread,id){
 const found=id?stmt('SELECT id,root FROM boards JOIN bindings ON board=id WHERE thread=? AND id=?').get(thread,id):history(thread)[0]
 assert(found,'当前会话没有该 Swarm 记录')
 return found.id
}
export function provision(thread,title,force,details=false){
 assert(uuid(thread),'启动需要主会话 CODEX_THREAD_ID')
 return txn(()=>{
  const last=history(thread)[0]
  assert(!last||last.root===thread,'成员不能另建团队')
  if(last&&!last.closed){
   if(!force)return details?{id:last.id,reused:true}:last.id
   throw Error('请先完成或停止当前团队')
  }
  const id=randomUUID(),now=Date.now()
  stmt('INSERT INTO boards VALUES(?,?,?,0,?,NULL)').run(id,thread,now,JSON.stringify({title,closed:false,last:now,members:[{id:'root',brief:'协调与验收',state:'run',deps:[],thread}]}))
  stmt('INSERT INTO bindings VALUES(?,?)').run(thread,id)
  return details?{id,reused:false}:id
 })
}
export function read(id,after=0,limit=-1){
 assert(uuid(id),'无效看板')
 return txn(()=>{
  const b=stmt('SELECT * FROM boards WHERE id=?').get(id)
  assert(b,'看板不存在')
  const total=stmt('SELECT COALESCE(MAX(seq),0) n FROM posts WHERE board=?').get(id).n
  if(after>total)after=0
  const events=stmt('SELECT event FROM posts WHERE board=? AND seq>? ORDER BY seq LIMIT ?').all(id,after,limit).map(r=>JSON.parse(r.event))
  return {...b,state:JSON.parse(b.state),events,total,after}
 },false)
}
export function serverPid(id){return stmt("SELECT json_extract(state,'$.pid') AS pid FROM boards WHERE id=?").get(id)?.pid}
export function publish(id,previous,endpoint,rev=null){
 if(rev!==null)return stmt("UPDATE boards SET endpoint=?,state=json_set(state,'$.pid',?) WHERE id=? AND endpoint IS ? AND rev=?").run(endpoint,process.pid,id,previous,rev).changes===1
 return stmt('UPDATE boards SET endpoint=? WHERE id=? AND endpoint IS ?').run(endpoint,id,previous).changes===1
}
export function endpoint(id){return stmt('SELECT endpoint FROM boards WHERE id=?').get(id)?.endpoint}
// rowid is the database insertion order. Wall clocks can go backwards.
export function checkBinding(thread,id){
 const other=stmt("SELECT 1 FROM bindings JOIN boards ON board=id WHERE thread=? AND board<>? AND json_extract(state,'$.closed')=0 LIMIT 1").get(thread,id)
 assert(!other,'该线程已绑定其他活动看板')
}
export function writer(id,channel,rev,offset){
 const bound=new Set()
 let wasClosed=true
 return (state,events)=>{
  txn(()=>{
   // Recheck ownership under the same transaction as reopening a closed round.
   if(!state.closed){
    const current=stmt('SELECT id FROM boards WHERE root=(SELECT root FROM boards WHERE id=?) ORDER BY rowid DESC LIMIT 1').get(id)
    assert(current?.id===id,'已有新看板，历史轮仅供回看')
    for(const m of state.members)if(m.thread&&(wasClosed||!bound.has(m.thread)))checkBinding(m.thread,id)
   }
   const ok=stmt('UPDATE boards SET state=?,rev=rev+1 WHERE id=? AND endpoint=? AND rev=?').run(JSON.stringify(state),id,channel,rev)
   assert(ok.changes===1,'服务已被替换，请重新打开')
   const add=stmt('INSERT INTO posts VALUES(?,?,?)')
   for(let i=offset;i<events.length;i++)add.run(id,i+1,JSON.stringify(events[i]))
   for(const m of state.members)if(m.thread&&!bound.has(m.thread))stmt('INSERT OR IGNORE INTO bindings VALUES(?,?)').run(m.thread,id)
  })
  for(const m of state.members)if(m.thread)bound.add(m.thread)
  wasClosed=state.closed
  rev++;offset=events.length
 }
}
export function panelBinding(session,id){
 if(!session)return
 const key=createHash('sha256').update(session).digest('hex')
 if(id)stmt('INSERT OR REPLACE INTO panels VALUES(?,?)').run(key,id)
 return stmt('SELECT board FROM panels WHERE session=?').get(key)?.board
}

// The board service can die between any two steps. Commit each receipt and
// claim each new backend generation in the same SQLite file as the roster.
export function recovery(caller,id,round,action,args=[],backend=null){
 assert(uuid(caller)&&uuid(id)&&Number.isSafeInteger(round)&&round>0,'请指定原看板 ID 和轮次')
 return txn(()=>{
  const latest=stmt('SELECT id FROM boards JOIN bindings ON board=id WHERE thread=? AND id=?').get(caller,id)
  assert(latest&&stmt('SELECT id FROM boards WHERE root=(SELECT root FROM boards WHERE id=?) ORDER BY rowid DESC LIMIT 1').get(id)?.id===id,'历史或未绑定看板')
  const {root,state}=stmt('SELECT root,state FROM boards WHERE id=?').get(id)
  const b=JSON.parse(state)
  assert((b.round||1)===round,'轮次已变更')
  const member=b.members.find(m=>m.thread===caller)
  assert(member&&(action==='checkpoint'||root===caller),'仅主会话可管理续接')
  db().exec(`CREATE TABLE IF NOT EXISTS steps(
   board TEXT,round INTEGER,thread TEXT,step TEXT,proof TEXT,next TEXT,at INTEGER,
   PRIMARY KEY(board,round,thread,step));
   CREATE TABLE IF NOT EXISTS wakes(
   board TEXT,round INTEGER,backend TEXT,enabled INTEGER,claimed INTEGER,confirmed INTEGER,
   PRIMARY KEY(board,round));`)
  if(action==='checkpoint'){
   assert(!b.closed&&['run','review'].includes(member.state),'仅执行中的成员可记录断点')
   const [step,proof,next]=args
   assert(args.length===3&&/^[a-zA-Z0-9_.-]{1,64}$/.test(step)&&[proof,next].every(v=>v.trim()&&v.length<=400&&!/[\x00-\x1f]/.test(v)),'断点需要步骤名、验证依据和下一步')
   const key=[id,round,caller,step]
   const old=stmt('SELECT proof,next FROM steps WHERE board=? AND round=? AND thread=? AND step=?').get(...key)
   if(old)assert(old.proof===proof&&old.next===next,'同一步骤已有不同凭据，先核实实际产物')
   else stmt('INSERT INTO steps VALUES(?,?,?,?,?,?,?)').run(...key,proof,next,Date.now())
   return {member:member.id,step,duplicate:!!old}
  }
  assert(!args.length&&['arm','wake','confirm','disarm','recovery'].includes(action),'无效恢复命令')
  const steps=stmt('SELECT thread,step,proof,next,at FROM steps WHERE board=? AND round=? ORDER BY rowid').all(id,round)
  const watch=stmt('SELECT * FROM wakes WHERE board=? AND round=?').get(id,round)
  const summary={id,round,closed:b.closed,armed:!b.closed&&!!watch?.enabled,claimed:watch?.claimed||null,confirmed:!!watch?.confirmed}
  if(action==='recovery')return {...summary,steps}
  if(action==='disarm'){
   stmt('UPDATE wakes SET enabled=0 WHERE board=? AND round=?').run(id,round)
   return {...summary,armed:false}
  }
  assert(/^\d+-\d+$/.test(backend),'无法确定 Codex 后端')
  const born=key=>BigInt(key.split('-')[1])
  const newer=!watch||born(backend)>born(watch.backend)
  if(action==='arm'){
   assert(!b.closed&&steps.some(s=>s.thread===root),'请先记录主会话断点')
   assert(newer||watch.backend===backend,'后端已过期')
   assert(!watch?.enabled||watch.backend===backend,'请先核查原有唤醒')
   if(!watch?.enabled)stmt('INSERT OR REPLACE INTO wakes VALUES(?,?,?,1,NULL,0)').run(id,round,backend)
   return {...summary,armed:true,claimed:watch?.enabled?summary.claimed:null,confirmed:!!watch?.enabled&&summary.confirmed}
  }
  if(action==='confirm'){
   assert(summary.armed&&watch.backend===backend&&watch.claimed,'当前后端没有待确认续接')
   stmt('UPDATE wakes SET confirmed=1 WHERE board=? AND round=?').run(id,round)
   return {...summary,confirmed:true}
  }
  const retry=!!(watch?.backend===backend&&watch.claimed&&!watch.confirmed&&Date.now()-watch.claimed>=300000)
  if(!summary.armed||(!newer&&!retry))return {...summary,resume:false}
  const claimed=Date.now()
  stmt('UPDATE wakes SET backend=?,claimed=?,confirmed=0 WHERE board=? AND round=?').run(backend,claimed,id,round)
  return {...summary,claimed,confirmed:false,resume:true,retry,steps}
 })
}
function alive(pid){
 if(!pid)return false
 try{process.kill(pid,0);return true}catch(e){return e.code!=='ESRCH'}
}
export function unchanged(id,after,revision){
 if(!Number.isSafeInteger(revision))return
 const row=stmt("SELECT endpoint IS NOT NULL AS connected,json_extract(state,'$.pid') pid FROM boards WHERE id=? AND rev=? AND (SELECT COALESCE(MAX(seq),0) FROM posts WHERE board=?)=?").get(id,revision,id,after)
 if(row)return {online:!!row.connected&&alive(row.pid)}
}
export function view(id,after=0){
 const b=read(id,after,128)
 const online=!!b.endpoint&&alive(b.state.pid)
 if(!online)for(const m of b.state.members){
  delete m.sleeping;delete m.waitMode
  if(m.id!=='root'&&!['done','stop'].includes(m.state))m.verify=true
 }
 const {title,members,closed,last,round=1,inbox=[]}=b.state
 const counts=new Map(inbox.map(([name,q])=>[name,q.length]))
 return {id,title,closed,round,last,rev:b.rev,members:members.map(m=>({...m,pending:counts.get(m.id)||0})),events:b.events,after:b.after,total:b.total,online}
}
