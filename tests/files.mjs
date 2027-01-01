import {spawnSync} from 'node:child_process'
import {mkdtempSync,readFileSync,statSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import assert from 'node:assert/strict'

if(!process.env.SWARM_TEST_DIR)throw Error('Use tests/run.mjs')
const dir=mkdtempSync(join(process.env.SWARM_TEST_DIR,'file-'))
const skill=join(import.meta.dirname,'../plugins/swarm-panel/skills/swarm')
function cli(TZ,...args){
 const p=spawnSync(process.execPath,[join(skill,'scripts/board.mjs'),...args],{windowsHide:true,cwd:dir,env:{...process.env,TZ},encoding:'utf8',timeout:10000})
 if(p.error)throw p.error
 if(p.status!==0)throw Error(p.stderr)
 return args[0]==='new'?p.stdout.trim():JSON.parse(p.stdout)
}
const run=(...args)=>cli('UTC',...args)
const path=run('new','时区 </script> <测试>')
run('post',path,'a','run','work')
assert.equal(cli('America/New_York','show',path).members[0].state,'run')
run('post',path,'a','stop','cancel')
assert.throws(()=>run('post',path,'b','wait','will block','a'),/上游已停止/)
const initial=statSync(path).size
for(let i=0;i<20;i++)run('post',path,'b','run','样本'.repeat(100))
const growth=statSync(path).size-initial
assert(growth<20000)
run('post',path,'b','done','finished')
assert(run('close',path,'finished').closed)
assert(!readFileSync(path,'utf8').includes('时区 </script>'))
const fixture=()=>join(dir,'swarm-'+randomUUID()+'.html')
const altered=fixture()
writeFileSync(altered,readFileSync(path,'utf8').replace('work','oops'),{flag:'wx'})
assert.throws(()=>run('show',altered),/外部变化/)
const old=fixture()
const header=readFileSync(join(skill,'assets/board.html'),'utf8').split('<!--SWARM/2-->')[0]
const tag=b=>'\n<!--SWARM/1:'+Buffer.from(JSON.stringify(b)).toString('base64')+'-->\n'
const shell='<main class="live"><header>SWARM　 /　协调者更新 · 每 5 秒刷新</header><h1>old</h1><label>已完成 0 / 0</label><progress max="1" value="0"></progress><section></section><h2>事件记录</h2><ol></ol></main>'
writeFileSync(old,header+shell+tag({title:'old',members:{},events:[],closed:false}),{flag:'wx'})
run('post',old,'a','done','verified')
assert.equal(cli('Asia/Shanghai','show',old).members[0].state,'done')
assert(cli('America/New_York','close',old,'complete').closed)
assert(run('show',old).closed)
console.log('PASS append-only HTML, fixed per-event growth, timezones, old format, tampering, stopped dependency. 20 posts added',growth,'bytes')
