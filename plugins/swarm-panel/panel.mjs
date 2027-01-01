// Local MCP panel for explicit Swarm requests.
import {createInterface} from 'node:readline'
import {readFileSync} from 'node:fs'
import * as store from './skills/swarm/scripts/store.mjs'
const uri='ui://swarm/panel.html'
const resource={name:'Swarm',uri,mimeType:'text/html;profile=mcp-app'}
const capabilities={resources:{},tools:{},extensions:{'io.modelcontextprotocol/ui':{mimeTypes:[resource.mimeType]}}}
const serverInfo={name:'swarm-local',version:'1.5.0',title:'Swarm'}
const id={type:'string',format:'uuid',description:'Exact board id returned by the local Swarm start or open command in this conversation.'}
const tool=(name,description,props,meta)=>({name,title:'Swarm',description,inputSchema:{type:'object',properties:props,additionalProperties:false},annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false},_meta:meta})
const tools=[
 tool('swarm_panel','Open the Swarm panel for the current chat. For explicit Swarm requests only. Pass its exact board id if available.',{id},{ui:{resourceUri:uri},'openai/ui':{entrypoints:[{type:'thread'}]},'openai/outputTemplate':uri,'openai/widgetAccessible':true}),
 tool('swarm_refresh','Refresh the current local board.',{id,after:{type:'integer',minimum:0},revision:{type:'integer'}},{ui:{visibility:['app']},'openai/visibility':'private','openai/widgetAccessible':true})
]
let lastVersion
const indexes=new Map()
function indexFor(thread){
 const version=store.dataVersion()
 if(version!==lastVersion){indexes.clear();lastVersion=version}
 if(!indexes.has(thread)){
  if(indexes.size>=32)indexes.delete(indexes.keys().next().value)
  indexes.set(thread,store.history(thread))
 }
 return indexes.get(thread)
}
function call({name,arguments:a={},_meta:meta={}}){
 if(!tools.some(t=>t.name===name))throw Error('Unknown tool')
 const explicit=name==='swarm_panel'
 const thread=[meta.threadId,meta['codex/threadId']].find(store.uuid)?.toLowerCase()
 const session=meta['openai/session']||meta['openai/conversationId']||meta.sessionId
 const boards=thread?indexFor(thread):[]
 let board=a.id
 if(board&&!store.uuid(board))throw Error('无效的看板标识')
 // Older hosts may refresh a previously authenticated view, always read-only.
 // Never establish a binding from a caller-supplied board ID alone.
 if(!thread){
  const bound=session&&store.panelBinding('verified:'+session)
  if(board&&board!==bound)throw Error('请从原生会话关联看板')
  board=bound
 }else{
  if(board&&!boards.some(b=>b.id===board))store.resolve(thread,board)
  board??=boards[0]?.id
  if(explicit&&board&&session)store.panelBinding('verified:'+session,board)
 }
 if(!board)return {content:[{type:'text',text:'尚未关联看板。请在原对话选择 Swarm 技能并使用 board 或 board web。'}],_meta:{empty:true}}
 const index=boards.map(({id,title,created,closed})=>({id,title,created,closed:!!closed}))
 const side={index,member:!thread||boards.find(b=>b.id===board)?.root!==thread}
 const after=Number.isSafeInteger(a.after)&&a.after>=0?a.after:0
 if(!explicit){
  const same=store.unchanged(board,after,a.revision)
  if(same)return {content:[],_meta:{unchanged:true,...same,...side}}
 }
 const view=store.view(board,explicit?0:after)
 return {content:[{type:'text',text:'Swarm · '+view.members.length+' 位成员 · '+(view.closed?'已收尾':'看板已就绪')}],_meta:{view,...side}}
}
function handle({method,params:p={}}){
 switch(method){
 case 'initialize':case 'server/discover':return {serverInfo,capabilities,protocolVersion:['2026-07-28','2025-11-25','2025-06-18','2025-03-26','2024-11-05'].includes(p.protocolVersion)?p.protocolVersion:'2025-11-25'}
 case 'ping':return {}
 case 'tools/list':return {tools}
 case 'resources/list':return {resources:[resource]}
 case 'resources/templates/list':return {resourceTemplates:[]}
 case 'resources/read':
  if(p.uri!==uri)throw Error('Unknown resource')
  return {contents:[{uri,mimeType:resource.mimeType,text:readFileSync(new URL('./skills/swarm/assets/live.html',import.meta.url),'utf8').replace('/*BOOT*/null',()=>JSON.stringify({panel:true,version:serverInfo.version,skill:'$swarm-panel:swarm'})),_meta:{'openai/ui':{availableDisplayModes:['fullscreen','inline']},ui:{prefersBorder:false}}}]}
 case 'tools/call':
  try{return call(p)}catch(e){return {isError:true,content:[{type:'text',text:e.message}]}}
 default:throw Error('Method not found')
 }
}
for await(const line of createInterface({input:process.stdin,crlfDelay:Infinity})){
 let req
 try{
  req=JSON.parse(line)
  if(req.id===undefined)continue
  console.log(JSON.stringify({jsonrpc:'2.0',id:req.id,result:handle(req)}))
 }catch(e){console.log(JSON.stringify({jsonrpc:'2.0',id:req?.id??null,error:{code:req?-32601:-32700,message:e.message}}))}
}
