// node scripts/benchmark-wasm.mjs <old node_modules> <candidate node_modules> [rounds] [--natural]
// Only loads pure adapters. No model traffic, personal data, profile or network.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { cpus } from 'node:os'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const names = ['dsh-plugin-codex-cli', '@kadaliao/dsh-bots', '@xmanrui/dsh-im',
  'dsh-plugin-git-env', 'dsh-plugin-agent-workbench']
const hash = data => createHash('sha256').update(data).digest('hex')
const sorted = (_,v) => v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])) : v
const signature = value => hash(JSON.stringify(value,sorted))

async function sample(root, kind) {
  const load = (id, file) => import(pathToFileURL(resolve(root,names[id],file)))
  const {botToolDirectory} = await load(0,'tool-directory.mjs')
  const {turnTimer} = await load(0,'timing.mjs')
  const {codex} = await load(0,'core.mjs')
  const tools = Array.from({length:64},(_,i)=>({name:'tool_'+i,description:'工具 '+i,
    inputSchema:{type:'object',properties:{argument:{type:'string',description:'x'.repeat(768)}}}}))
  function directory(i) {
    const row = botToolDirectory(tools,[{role:'user',content:[{type:'text',text:'use tool_'+(i%64)}]}],['test'])
    assert.equal(row.deferred.size,63)
    return [row.full,row.directory,[...row.deferred]]
  }
  function events(i) {
    let now=0
    const timer=turnTimer(0,()=>++now)
    for(let k=0;k<100;k++)timer.event('item.started',k===i%10?'agent_message':'command_execution')
    return timer.finish('completed',timer.events,timer.reconnects,{input_tokens:123,output_tokens:41})
  }
  const modules = await Promise.all(names.map(async (name,i)=>
    (await load(i,(name.startsWith('@')?'lib/':'')+'rust-core.mjs')).rustCall))
  const [,bot,im,git,workbench]=modules
  const keys = [...Array.from({length:80},(_,i)=>'VARIABLE_'+i), 'GIT_CONFIG_COUNT','GIT_CONFIG_KEY_0']
  const bridge = i => bot('bots.queue.acquire',{used:i%5,max:4,human:false})
  function mixed(i) {
    return [
      bridge(i),
      im('im.media',{items:[{image:true},{filePresent:true,fileObject:true,name:'附件'+i+'.pdf',size:i}]}),
      git('workbench.gitEnv',keys),
      workbench('workbench.terminal.size',{cols:100+i%3,rows:33}),
      codex('model',{op:'imageExt',mime:'image/png'}),
    ]
  }
  if(kind==='burst'||kind==='natural'){
    // One 2 MiB synthetic conversation. Compare post-burst retention with
    // explicit GC or observe what the process actually keeps without it.
    function memory() {
      if(kind==='burst'){
        global.gc()
        global.gc()
      }
      const {rss,external,heapUsed}=process.memoryUsage()
      return {rss,external,heapUsed,peakRSS:process.resourceUsage().maxRSS*1024}
    }
    for(let i=0;i<100;i++)mixed(i)
    const before=memory()
    function project() {
      const text='A'.repeat(2*1024*1024)
      const messages=[{role:'user',content:[{type:'text',text}]}]
      const value=codex('project',{system:'',messages,descriptors:[],handles:[],modalities:[]})
      const body=value.input.conversation[0].content[0].text
      assert.equal(body,text)
      return hash(body)
    }
    const output=project()
    const peakRSS=process.resourceUsage().maxRSS*1024
    await delay(1250)
    const after=memory()
    assert.equal(project(),output)
    return {output,before,peakRSS,after}
  }
  const fn={bridge,directory,events,mixed}[kind]
  const digest=createHash('sha256')
  for(let i=0;i<100;i++)digest.update(signature(fn(i)))
  global.gc()
  const times=[], cpu=process.cpuUsage()
  for(let i=0;i<1000;i++){
    const start=performance.now()
    fn(i)
    times.push((performance.now()-start)*1000)
  }
  const used=process.cpuUsage(cpu)
  times.sort((a,b)=>a-b)
  return {output:digest.digest('hex'),p50us:times[499],p95us:times[949],
    cpuMs:(used.user+used.system)/1000, peakRSS:process.resourceUsage().maxRSS*1024}
}

function metadata(root) {
  return names.map(name=>{
    const file=resolve(root,name,name.startsWith('@')?'lib':'','dsh_core.wasm')
    return {name,version:JSON.parse(readFileSync(resolve(root,name,'package.json'))).version,
      size:statSync(file).size,sha256:hash(readFileSync(file))}
  })
}

const [left,right,...options]=process.argv.slice(2)
if(left==='--sample') {
  console.log(JSON.stringify(await sample(right,options[0])))
} else {
  const natural=options.at(-1)==='--natural'
  if(natural)options.pop()
  assert.ok(options.length<=1,'Unexpected benchmark options')
  const rounds=Number(options[0]??5)
  assert.ok(left && right && Number.isSafeInteger(rounds) && rounds>0,'Supply two unpacked module directories and a positive round count')
  const roots=[resolve(left),resolve(right)]
  const report={node:process.version,cpu:cpus()[0].model,arch:process.arch,platform:process.platform,
    rounds,warmup:100,iterations:natural?1:1000,packages:roots.map(metadata),results:{}}
  const scenarios=natural?['natural']:['bridge','directory','events','mixed','burst']
  for(const kind of scenarios){
    const rows={before:[],after:[]}
    for(let i=0;i<rounds;i++){
      for(const j of i%2?[1,0]:[0,1]){
        const flags=kind==='natural'?[]:['--expose-gc']
        const data=execFileSync(process.execPath,[...flags,fileURLToPath(import.meta.url),'--sample',roots[j],kind],
          {encoding:'utf8',timeout:30000})
        rows[j?'after':'before'].push(JSON.parse(data))
      }
      assert.equal(rows.before[i].output,rows.after[i].output,kind+' output mismatch')
    }
    report.results[kind]=rows
  }
  console.log(JSON.stringify(report,null,2))
}
