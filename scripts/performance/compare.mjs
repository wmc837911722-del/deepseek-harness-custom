// Four independent, empty Desktop profiles, installed by profile.py.
// No credentials, client automation, remote requests or real conversations.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'

const me = fileURLToPath(import.meta.url)
const [root, output, variant, kind] = process.argv.slice(2)
const modules = v => resolve(root, v, 'profiles/desktop/node_modules')
const names = ['legacy','stable','previous','next']
const flags = { encoding:'utf8', timeout:90000 }
const codex = 'dsh-plugin-codex-cli'
const cn = '@jingyi0605/codingns4dsh'
const bots = '@kadaliao/dsh-bots'
const im = '@xmanrui/dsh-im'
const bench = 'dsh-plugin-agent-workbench'
const load = (pkg, file) => import(pathToFileURL(join(modules(variant),pkg,file)))
const cli = file => load(cn,'data/build/dist/host/cli-adapters/'+file+'.js')
const canonical = (_,v) => v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])) : v

async function workload() {
  if (kind === 'directory') {
    const {botToolDirectory} = await load(codex,'tool-directory.mjs')
    const tools = Array.from({length:64}, (_,i)=>({ name:'tool_'+i,description:'工具 '+i,
      inputSchema:{type:'object',properties:{argument:{type:'string',description:'x'.repeat(768)}}}}))
    return i => {
      const r = botToolDirectory(tools,[{role:'user',content:[{type:'text',text:'use tool_'+(i%64)}]}],['test'])
      return [r.full,r.directory,[...r.deferred]]
    }
  }
  if (kind === 'events') {
    const {turnTimer} = await load(codex,'timing.mjs')
    return i => {
      let n=0
      const t = turnTimer(0,()=>++n)
      for(let k=0;k<100;k++) t.event('item.started',k===i%10?'agent_message':'command_execution')
      return t.finish('completed',t.events,t.reconnects,{input_tokens:123,output_tokens:41})
    }
  }
  if (kind === 'session') {
    const {CodingNsCliSessionStore} = await cli('session-store')
    const db = new CodingNsCliSessionStore()
    return i => db.upsert('session-'+(i%16),{ adapterId:'codex',providerSessionId:'provider-'+(i%16),
      modelId:'synthetic-'+(i%3),effortId:i%2?'medium':'high',title:'任务 '+i,status:'idle',nativeApprovalMode:'read-only' })
  }
  const turn=await cli('background-turn')
  const events=Array.from({length:2500},(_,i)=>[
    {type:'turn/start'},
    {type:'user/message',data:turn.externalTurnMessage({turnId:'id-'+i,providerSessionId:'provider-'+i})},
    {type:'assistant/message',data:{message:{content:[{type:'text',text:'ok '+i}]}}},
    {type:'turn/end',data:{reason:{kind:'completed'}}}
  ]).flat()
  const owner={}
  return i => {
    if (kind === 'append') {
      events.push({type:'turn/start'},{type:'turn/end',data:{reason:{kind:'completed'}}})
    }
    return turn.externalTurnSyncState(events,owner)
  }
}

// Exercise the installed recovery loop including registry lookups, current
// snapshot, retry decisions, staging and enqueue. The driver and inbox are local.
async function recoveryCase() {
  const {CodingNsCliSessionStore: Store}=await cli('session-store')
  const {CodingNsCliAdapterRegistry: Registry}=await cli('registry')
  const {installBackgroundTurnDelivery}=await cli('background-turn-delivery')
  const {externalTurnMessage}=await cli('background-turn')
  const id='session',providerSessionId='provider'
  const history=Array.from({length:2500},(_,i)=>({turnId:'id-'+i,text:'finished ['+i+']'}))
  const events=history.flatMap(reply=>[
    {type:'turn/start'},
    {type:'user/message',data:externalTurnMessage({...reply,providerSessionId})},
    {type:'assistant/message',data:{message:{content:[{type:'text',text:reply.text}]}}},
    {type:'turn/end',data:{reason:{kind:'completed'}}}
  ])
  const replies=[...history.filter((_,i)=>i%5===0),
    {turnId:'duplicate',text:'[2499]'},{turnId:'fresh',text:'new result'}]
  const staged=[],sent=[],times=[]
  const session={id,snapshotEvents:()=>events}
  const store=new Store()
  store.upsert(id,{adapterId:'zcode',providerSessionId})
  const driver={descriptor:{id:'zcode'},recoverBackgroundTurns:async()=>replies,
    stageRecoveredBackgroundTurn:(_,t)=>staged.push(t.turnId)}
  const registry=new Registry([driver],{},{sessionStore:store})
  let notify
  const stop=installBackgroundTurnDelivery(registry,{
    subscribe({onEvent}){notify=onEvent;return ()=>{}},
    ensure:async id=>id,enqueueExternalTurn(t){sent.push(t.turnId);return true}
  })
  const now=Date.now,hash=createHash('sha256')
  try {
    // Advance only this isolated benchmark process past the per-session cooldown.
    let clock=now()
    Date.now=()=>clock
    for(let i=-10;i<40;i++) {
      if(i===0) global.gc()
      staged.length=sent.length=0
      clock+=16000
      const start=performance.now()
      notify(session)
      await new Promise(setImmediate)
      if(i>=0) times.push(1000*(performance.now()-start))
      assert.deepEqual(staged,['fresh'])
      assert.deepEqual(sent,['fresh'])
      hash.update(JSON.stringify([staged,sent]))
    }
  } finally {Date.now=now;stop();await registry.dispose()}
  times.sort((a,b)=>a-b)
  return {p50us:times[times.length/2-1],p95us:times[Math.ceil(times.length*.95)-1],
    iterations:times.length,hash:hash.digest('hex')}
}

async function timeCase() {
  if (kind==='recover') return recoveryCase()
  const fn = await workload()
  const hash = createHash('sha256')
  function sign(r) {
    if(kind==='session') {
      const {createdAt,updatedAt,...rest}=r
      r=rest
    } else if(kind==='scan'||kind==='append') {
      assert.equal(r.delivered.size,2500)
      r={texts:r.texts,attempts:[...r.attempts].sort(),delivered:[...r.delivered].sort(),
        suppressed:[...r.suppressed].sort(),pending:[...r.pending].sort()}
    }
    hash.update(JSON.stringify(r, canonical))
  }
  const long = kind==='scan'||kind==='append'
  for (let i=0;i<(long?10:100);i++) sign(fn(i))
  global.gc()
  const times=[]
  let value
  for (let i=0;i<(long?60:1000);i++) {
    const start=performance.now()
    value=fn(i)
    times.push(1000*(performance.now()-start))
  }
  sign(value)
  times.sort((a,b)=>a-b)
  return {p50us:times[times.length/2-1],p95us:times[Math.ceil(times.length*.95)-1],
    iterations:times.length,hash:hash.digest('hex')}
}
// Compare the same wire boundary. The original JS transport already serialized
// its input, while the Rust transports return an object to the CLI adapter.
async function projectionCase() {
  const entry=pathToFileURL(join(modules(variant),codex,'transport.mjs')).href
  const hook=registerHooks({load(url,context,next) {
    const r=next(url,context)
    if(url!==entry) return r
    return {...r,source:Buffer.from(r.source).toString()+'\nexport { projectConversation }\n'}
  }})
  let project
  try { project=(await import(entry)).projectConversation } finally { hook.deregister() }
  function encode(text) {
    const messages=[{role:'user',content:[{type:'text',text}]}]
    const {input}=project({system:'',messages,tools:[]},{})
    return typeof input==='string' ? input : JSON.stringify(input)
  }
  const text='A'.repeat(2*1024*1024)
  for(let i=0;i<20;i++) encode('warmup')
  global.gc()
  const before=process.memoryUsage()
  const times=[]
  let serialized
  for(let i=0;i<12;i++) {
    const start=performance.now()
    serialized=encode(text)
    times.push(1000*(performance.now()-start))
  }
  const peakRSS=process.resourceUsage().maxRSS*1024
  const payload=JSON.parse(serialized)
  assert.equal(payload.conversation[0].content[0].text,text)
  const hash=createHash('sha256').update(JSON.stringify(payload,canonical)).digest('hex')
  times.sort((a,b)=>a-b)
  return {iterations:times.length,p50us:times[5],p95us:times[11],hash,before,peakRSS}
}
async function memoryCase() {
  const t=performance.now()
  await load(codex,'index.mjs')
  await load(bench,'index.mjs')
  await load(bots,'index.js')
  await cli('session-store')
  await cli('background-turn')
  if (kind==='hostExtras') {
    await load(cn,'data/build/dist/host/relay-tunnel-runtime.js')
    await cli('skill-filesystem')
    await cli('codex-file-citations')
  }
  const plugin=await load(im,'lib/index.js')
  assert.equal(typeof plugin.createImHostPlugin,'function')
  const importMs=performance.now()-t
  const initial=process.memoryUsage()
  await delay(300)
  const warm=process.memoryUsage()
  global.gc()
  global.gc()
  return {importMs,initial,warm,retained:process.memoryUsage()}
}

if (variant) {
  const sample=kind.startsWith('host')?await memoryCase():kind==='project'?await projectionCase():await timeCase()
  console.log(JSON.stringify(sample))
} else {
  const rounds=Number(process.env.PERF_ROUNDS||8)
  assert(Number.isInteger(rounds)&&rounds>0)
  const dir=mkdtempSync(join(tmpdir(),'dsh-offline-'))
  const opts={...flags,env:{...process.env,HOME:dir,USERPROFILE:dir,DSH_HOME:dir,CODINGNS4DSH_STATE_DIR:dir,DSH_TELEMETRY_MODE:'OFF'}}
  const stats={platform:process.platform,arch:process.arch,node:process.version,rounds,versions:{},results:{},queue:[]}
  for(const v of names) stats.versions[v]=Object.fromEntries([bots,im,codex,cn,bench,'dsh-plugin-git-env'].map(p=>
    [p,JSON.parse(readFileSync(join(modules(v),p,'package.json'))).version]))
  try {
    for (const key of ['host','hostExtras','events','directory','session','scan','append','project','recover']) {
      const rows=stats.results[key]=Object.fromEntries(names.map(v=>[v,[]]))
      for (let i=0;i<rounds;i++) {
        const order=names.slice(i%names.length).concat(names.slice(0,i%names.length))
        for (const v of Math.floor(i/names.length)%2 ? order.reverse() : order) {
          const row=JSON.parse(execFileSync(process.execPath,['--expose-gc',me,resolve(root),'-',v,key],opts))
          rows[v].push(row)
        }
        if(!key.startsWith('host')) assert.equal(new Set(names.map(v=>rows[v][i].hash)).size,1,'output mismatch '+key)
      }
      console.log(key,'checked')
      writeFileSync(output,JSON.stringify(stats,null,2))
    }
    const path=fileURLToPath(new URL('../../dsh-bot-skill-catalog/test/benchmark-queue.mjs',import.meta.url))
    const references=names.slice(0,-1)
    for(let i=0;i<rounds*references.length;i++) {
      const pair=[references[i%references.length],'next']
      if(i%2)pair.reverse()
      const data=JSON.parse(execFileSync(process.execPath,[path,...pair.map(v=>join(modules(v),bots))],opts))
      stats.queue.push({pair,data})
      if((i+1)%references.length===0) writeFileSync(output,JSON.stringify(stats,null,2))
    }
    writeFileSync(output,JSON.stringify(stats,null,2))
  } finally { rmSync(dir,{recursive:true,force:true}) }
}
