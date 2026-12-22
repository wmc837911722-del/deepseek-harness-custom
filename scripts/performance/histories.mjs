import {join} from 'node:path'
import {mkdtempSync,writeFileSync,rmSync,statSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {randomUUID} from 'node:crypto'
import assert from 'node:assert/strict'
const side=process.argv[2]
import {pathToFileURL} from 'node:url'
const {Workbench}=await import(pathToFileURL(join(process.argv[3],'host.mjs')))
const dir=mkdtempSync(join(tmpdir(),'wb-memory-'))
let board
try{
 const sessions=Array.from({length:24},()=>randomUUID())
 const project={id:randomUUID(),name:'fixture',path:dir,key:statSync(dir,{bigint:true}).dev+':'+statSync(dir,{bigint:true}).ino}
 function make(id,n){
   const items=Array.from({length:120},(_,i)=>({type:i%4===0?'tool':'text',text:id+'-'+i+' **代码**  `工具`  '+Array.from({length:85},(_,k)=>('工具结果 '+n+'-'+i+'-'+k+' 12345678 ')).join('')}))
   writeFileSync(join(dir,id+'.json'),JSON.stringify({id,projectId:project.id,title:'chat '+n,mode:'chat',agent:'codex',items,open:n<8}))
 }
 for(const [i,id] of sessions.entries())make(id,i)
 writeFileSync(join(dir,'index.json'),JSON.stringify({version:1,projects:[project],sessions}))
 const results={side}
 async function sample(name){
  for(let i=0;i<3;i++){await new Promise(resolve=>setImmediate(resolve));global.gc()}
  const {heapUsed,rss,external,arrayBuffers}=process.memoryUsage()
  results[name]={heapUsed,rss,external,arrayBuffers,heapPlusBuffers:heapUsed+arrayBuffers}
 }
 await sample('base')
 let start=performance.now()
 board=new Workbench({dir})
 const state=await board.call('sync')
 results.firstLoadMs=performance.now()-start
 assert.equal(state.tabs.filter(t=>t.hasHistory).length,24)
 await sample('open')
 async function visit(cursor={}){
  for(const id of sessions.slice(0,8)){
    const {details,tabs}=await board.call('sync',{...cursor,views:[{id}]})
    if (cursor.instance) assert.equal(tabs,undefined)
    assert.equal(details[id].items.length,120)
    assert.ok(details[id].items[0].text.startsWith(id))
  }
 }
 start=performance.now()
 await visit()
 results.visitMs=performance.now()-start
 await sample('visited')
 // In an already open panel, feed.js sends the board cursor on each switch.
 // Measure this separately from the original full-sync workload above.
 assert.ok(state.instance)
 start=performance.now()
 await visit({instance:state.instance,serial:state.serial})
 results.switchMs=performance.now()-start
 console.log(JSON.stringify(results))
}finally{await board?.dispose();rmSync(dir,{recursive:true,force:true})}
