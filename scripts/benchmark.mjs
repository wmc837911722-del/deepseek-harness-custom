// Run in a complete checkout with the current Codex engine already built.
// A subprocess per case isolates peak RSS. No model, network or real data.
import { execFileSync } from 'node:child_process'
import { cpus } from 'node:os'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
const base='61bffb53ee6cc8cf2cf474df4fc493589df24955'
const root=fileURLToPath(new URL('../',import.meta.url))
const helpers={directory:'tool-directory.mjs',events:'timing.mjs'}
const [mode,kind]=process.argv.slice(2)
if(!mode){
  const report={base,node:process.version,platform:process.platform,arch:process.arch,cpu:cpus()[0].model,results:{}}
  for(const key of Object.keys(helpers)) {
    report.results[key]={}
    for(const type of ['original','rust']) {
      const result=execFileSync(process.execPath,[fileURLToPath(import.meta.url),type,key],{cwd:root,encoding:'utf8'})
      report.results[key][type]=JSON.parse(result)
    }
    const {original,rust}=report.results[key]
    assert.equal(original.output,rust.output,'different output for '+key)
  }
  console.log(JSON.stringify(report,null,2))
} else {
  const path='dsh-plugin-codex-cli/'+helpers[kind]
  const mod=mode==='original'
    ?await import('data:text/javascript;base64,'+execFileSync('git',['show',base+':'+path],{cwd:root}).toString('base64'))
    :await import(new URL('../'+path,import.meta.url))
  const tools=Array.from({length:64},(_,i)=>({name:'tool_'+i,description:'工具 '+i,
    inputSchema:{type:'object',properties:{argument:{type:'string',description:'x'.repeat(768)}}}}))
  function directory(i) {
    const result=mod.botToolDirectory(tools,[{role:'user',content:[{type:'text',text:'use tool_'+(i%64)}]}],['test'])
    if (result?.full.length!==1||result.deferred.size!==63) throw Error('unexpected directory')
    return {full:result.full,directory:result.directory,deferred:[...result.deferred]}
  }
  function events(i) {
    let n=0
    const timer=mod.turnTimer(0,()=>++n)
    for(let k=0;k<100;k++)timer.event('item.started',k===i%10?'agent_message':'command_execution')
    return timer.finish('completed',timer.events,timer.reconnects,{input_tokens:123,output_tokens:41})
  }
  const fn=kind==='directory'?directory:events
  const hash=createHash('sha256')
  for(let i=0;i<100;i++) hash.update(JSON.stringify(fn(i),(_,v)=>v&&typeof v==='object'&&!Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v))
  const timings=[]
  const cpu=process.cpuUsage()
  const start=performance.now()
  for(let i=0;i<1000;i++){
    const t=performance.now()
    fn(i)
    timings.push(performance.now()-t)
  }
  const elapsedMs=performance.now()-start
  const usage=process.cpuUsage(cpu)
  timings.sort((a,b)=>a-b)
  console.log(JSON.stringify({iterations:timings.length,elapsedMs,cpuMs:(usage.user+usage.system)/1000,
    p50Ms:timings[499],p95Ms:timings[949],maxRSSKiB:process.resourceUsage().maxRSS,output:hash.digest('hex')}))
}
