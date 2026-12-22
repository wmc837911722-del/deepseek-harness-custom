// Three independent, empty Desktop profiles, installed by profile.py.
// No credentials, client automation, remote requests or real conversations.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'

const me = fileURLToPath(import.meta.url)
const [root, output, variant, kind] = process.argv.slice(2)
const modules = v => resolve(root, v, 'profiles/desktop/node_modules')
const names = ['legacy','stable','next']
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

async function timeCase() {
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
async function memoryCase() {
  const t=performance.now()
  await load(codex,'index.mjs')
  await load(bench,'index.mjs')
  await load(bots,'index.js')
  await cli('session-store')
  await cli('background-turn')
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
  const sample=kind==='host'?await memoryCase():await timeCase()
  console.log(JSON.stringify(sample))
} else {
  const rounds=Number(process.env.PERF_ROUNDS||6)
  assert(Number.isInteger(rounds)&&rounds>0)
  const dir=mkdtempSync(join(tmpdir(),'dsh-offline-'))
  const opts={...flags,env:{...process.env,HOME:dir,USERPROFILE:dir,DSH_HOME:dir,CODINGNS4DSH_STATE_DIR:dir,DSH_TELEMETRY_MODE:'OFF'}}
  const stats={platform:process.platform,arch:process.arch,node:process.version,rounds,versions:{},results:{},queue:[]}
  for(const v of names) stats.versions[v]=Object.fromEntries([bots,im,codex,cn,bench,'dsh-plugin-git-env'].map(p=>
    [p,JSON.parse(readFileSync(join(modules(v),p,'package.json'))).version]))
  try {
    for (const key of ['host','events','directory','session','scan','append']) {
      const rows=stats.results[key]={legacy:[],stable:[],next:[]}
      for (let i=0;i<rounds;i++) {
        const order=names.slice(i%3).concat(names.slice(0,i%3))
        for (const v of i%2 ? order.reverse() : order) {
          const row=JSON.parse(execFileSync(process.execPath,['--expose-gc',me,resolve(root),'-',v,key],opts))
          rows[v].push(row)
        }
        if(key!=='host') assert.equal(new Set(names.map(v=>rows[v][i].hash)).size,1,'output mismatch '+key)
      }
      console.log(key,'checked')
      writeFileSync(output,JSON.stringify(stats,null,2))
    }
    const path=fileURLToPath(new URL('../../dsh-bot-skill-catalog/test/benchmark-queue.mjs',import.meta.url))
    for(let i=0;i<rounds;i++) {
      const pair=i%2 ? ['stable','next'] : ['legacy','next']
      if(i%4>=2)pair.reverse()
      const data=JSON.parse(execFileSync(process.execPath,[path,...pair.map(v=>join(modules(v),bots))],opts))
      stats.queue.push({pair,data})
    }
    writeFileSync(output,JSON.stringify(stats,null,2))
  } finally { rmSync(dir,{recursive:true,force:true}) }
}
