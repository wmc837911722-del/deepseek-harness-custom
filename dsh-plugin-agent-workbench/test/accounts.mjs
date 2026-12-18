import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Workbench } from '../host.mjs'
import { loginInstruction } from '../engines/accounts.mjs'

const variable = { codex:'CODEX_HOME', claude:'CLAUDE_CONFIG_DIR' }
const connected = { state:'connected', identity:'a***@example.org' }
const system = agent => ({agent, profile:'system'})
const forged = {command:'untrusted-command', args:['untrusted-argument'], env:{CODEX_HOME:'untrusted-env'}}
const noLeaks = value => assert.doesNotMatch(JSON.stringify(value), /private-sentinel|untrusted-|raw@example.org/)

async function fixture(t, query = () => connected, readModels) {
  const root = mkdtempSync(join(tmpdir(), 'wb-accounts-'))
  const dir = join(root, 'workbench')
  const project = join(root, 'project')
  mkdirSync(project)
  const entries = ['codex','claude','gemini','opencode','codebuddy','workbuddy','shell','dsh'].map(id => {
    const available = !['gemini','workbuddy'].includes(id)
    const env = {SECRET:'private-sentinel'}
    if (variable[id]) {
      const home = join(root, id + '-original')
      mkdirSync(home)
      writeFileSync(join(home, 'marker'), 'unchanged')
      env[variable[id]] = home
    }
    return {id, name:id, command:available ? join(root, 'trusted ' + id + '.exe') : '',
      args:['fixed-script'], env, chat:available, terminal:available}
  })
  const launches = [], probes = []
  function runtime(options) {
    launches.push(options)
    return { send(){}, dispose(){} }
  }
  const config = {dir, readModels, discoverAgents:() => entries, createChat:runtime, createTerminal:runtime,
    probeAccount(entry, options) {
      probes.push({entry,options})
      return query(entry, options)
    }}
  let host = new Workbench(config)
  t.after(async () => {
    await host.dispose()
    rmSync(root, {recursive:true,force:true})
  })
  const call = (method, params) => host.call(method, params)
  const restart = async () => {
    await host.dispose()
    host = new Workbench(config)
    await call('accountList')
  }
  const projectId = await call('addProject', {path:project})
  const open = (agent, profile, mode='chat') => call('open', {projectId,agent,mode,...(profile === undefined ? {} : {profile})})
  const add = async (agent, name='工作账号') => ({agent,profile:await call('accountAdd',{agent,name})})
  const active = async agent => (await call('accountList')).providers.find(row=>row.id===agent).active
  const getHost = () => host
  return {call, entries, launches, probes, open, add, restart, dir, active, getHost, project, projectId}
}

test('a prepared chat remains invisible and starts only on a valid first send for the same account', async t => {
  const {call,launches,projectId,dir,add} = await fixture(t)
  await call('accountList')
  const ref = {...system('codex'),projectId,mode:'chat',prepare:true}
  const id = await call('open',ref)
  assert.equal((await call('sync')).tabs.length,0)
  assert.ok(!readdirSync(dir).includes(id+'.json'))
  await assert.rejects(call('send',{id,text:''}))
  await assert.rejects(call('send',{id,text:'late'}))
  const stale = await call('open',ref)
  const other = await add('codex')
  await call('accountProbe',other)
  await call('accountSelect',other)
  await assert.rejects(call('send',{id:stale,text:'late'}),/账户已更改/)
  assert.equal(launches.length,0)
  assert.equal((await call('sync')).tabs.length,0)
  await call('accountSelect',system('codex'))
  const next = await call('open',ref)
  await call('send',{id:next,text:'ready'})
  assert.equal(launches.length,1)
  assert.deepEqual((await call('sync')).tabs.map(t=>t.id),[next])
})

test('failed capacity checks do not persist an empty composer tab', async t => {
  const {call,open,launches,projectId,dir} = await fixture(t)
  await call('accountList')
  for (let n=0;n<24;n++) {
    const id = await open('codex')
    await call('send',{id,text:'active'})
  }
  const before = readFileSync(join(dir,'index.json'),'utf8')
  const id = await call('open',{...system('codex'),projectId,mode:'chat',prepare:true})
  await assert.rejects(call('send',{id,text:'blocked'}),/运行中的会话/)
  assert.equal(launches.length,24)
  assert.equal((await call('sync')).tabs.length,24)
  assert.ok(!readdirSync(dir).includes(id+'.json'))
  assert.equal(readFileSync(join(dir,'index.json'),'utf8'),before)
})

test('account list discovers external agents without running them, probes distinguish unavailable from signed out', async t => {
  const {call, probes, launches} = await fixture(t, () => ({state:'signedOut'}))
  const {providers} = await call('accountList')
  assert.deepEqual(providers.map(p=>p.id), ['codex','claude','gemini','opencode','codebuddy','workbuddy'])
  assert.deepEqual(providers.filter(p=>p.multiple).map(p=>p.id), ['codex','claude'])
  assert.ok(providers.every(p=>p.active==='system' && p.profiles.length===1))
  assert.doesNotMatch(JSON.stringify(providers), /trusted |fixed-script|original|private-sentinel/)
  assert.equal((await call('accountProbe',system('gemini'))).state,'missing')
  assert.equal((await call('accountProbe',system('workbuddy'))).state,'unsupported')
  await assert.rejects(call('accountLogin',system('gemini')))
  assert.equal(probes.length,0)
  assert.equal((await call('accountProbe',system('codex'))).state,'signedOut')
  assert.equal(probes.length,1)
  assert.equal(launches.length,0)
})

test('untrusted IDs, cross-provider references, unsupported agents and duplicate names cannot create or use profiles', async t => {
  const {call, add, active, open, probes, launches} = await fixture(t)
  await call('accountList')
  const {profile} = await add('codex')
  await assert.rejects(add('codex'))
  for (const name of ['../outside', '账户\nlogin', '系统默认', 'a'.repeat(29)]) await assert.rejects(add('claude',name))
  for (const agent of ['shell','dsh','opencode','__proto__','unknown']) await assert.rejects(add(agent))
  for (const p of [{agent:'claude',profile}, {agent:'codex',profile:randomUUID()},
    {agent:'codex',profile:'../'}, system('shell'), system('dsh')]) {
    for (const method of ['accountProbe','accountSelect','accountLogin']) await assert.rejects(call(method,p))
  }
  await assert.rejects(open('claude', profile))
  await assert.rejects(open('codex', randomUUID()))
  assert.equal(await active('codex'),'system')
  assert.equal(probes.length+launches.length,0)
})

test('only trusted executable, fixed argv and the selected CLI directory enter login instructions', async t => {
  const {call, add, dir, probes, launches, entries} = await fixture(t)
  await call('accountList')
  for (const agent of ['codex','claude']) {
    const ref = await add(agent,'Temporary work')
    const entry = entries.find(e=>e.id===agent)
    const result = await call('accountLogin', {...ref,...forged})
    assert.ok(result.command.includes('trusted ' + agent + '.exe'))
    assert.ok(result.command.includes(variable[agent]) && result.command.includes('account-'+ref.profile))
    assert.ok(result.command.includes("'fixed-script'"))
    assert.ok(result.command.includes(agent==='codex' ? "'login'" : "'auth' 'login'"))
    assert.doesNotMatch(result.command, /Temporary work|original/)
    noLeaks(result)
    const original = await call('accountLogin',system(agent))
    assert.ok(original.command.includes(agent+'-original'))
    assert.deepEqual(readdirSync(join(dir,'account-'+ref.profile)), [])
    assert.equal(readFileSync(join(entry.env[variable[agent]],'marker'),'utf8'),'unchanged')
  }
  assert.equal(probes.length+launches.length,0)
  const sample = {id:'codex',command:"O'Brien $(unsafe)",env:{CODEX_HOME:dir}}
  assert.ok(loginInstruction(sample,false).command.includes("'O'\\''Brien $(unsafe)'"))
  const ps = loginInstruction(sample,true).command
  assert.ok(ps.includes("'O''Brien $(unsafe)'") && ps.includes('finally') && ps.includes('$env:CODEX_HOME = $saved'))
  assert.throws(()=>loginInstruction({...sample,command:'first\nsecond'}))
})

for (const agent of ['codex','claude']) {
  test(agent+' binds profile at open across mode changes, restarts and legacy sessions without touching the system CLI', async t => {
    const {call, entries, add, active, dir, probes, launches, open, restart} = await fixture(t)
    await call('accountList')
    const key = variable[agent]
    const original = entries.find(e=>e.id===agent).env[key]
    const old = await open(agent)
    const ref = await add(agent)
    const isolated = join(dir, 'account-'+ref.profile)
    if (process.platform!=='win32') assert.equal(statSync(isolated).mode & 0o077,0)
    await assert.rejects(call('accountSelect',ref))
    assert.equal(await active(agent),'system')
    const probed = await call('accountProbe',{...ref, ...forged,usage:true})
    assert.equal(probed.state,'connected')
    assert.equal(probes[0].entry.env[key],isolated)
    assert.equal(probes[0].options.cwd,dir)
    assert.equal(probes[0].options.usage,true)
    assert.equal(await call('accountSelect',ref),true)
    assert.equal(await active(agent),ref.profile)
    assert.equal(await active(agent==='codex'?'claude':'codex'),'system')
    await assert.rejects(open(agent,'system'))
    const chat = await open(agent)
    const terminal = await open(agent,ref.profile,'terminal')
    const chatFile = join(dir,chat+'.json')
    assert.equal(JSON.parse(readFileSync(chatFile)).profile,ref.profile)
    const oldFile = join(dir,old+'.json')
    const legacy = JSON.parse(readFileSync(oldFile))
    delete legacy.profile
    writeFileSync(oldFile,JSON.stringify(legacy))
    await restart()
    assert.equal(await active(agent),ref.profile)
    await call('send',{id:old,text:'legacy'})
    assert.equal(launches.at(-1).env[key],original)
    await call('send',{id:chat,text:'new'})
    const runtime = launches.at(-1)
    assert.equal(runtime.env[key],isolated)
    const native = randomUUID()
    runtime.emit({type:'session',id:native})
    runtime.emit({type:'done'})
    await call('accountSelect',system(agent))
    await call('switch',{id:chat,mode:'terminal'})
    await call('start',{id:chat})
    assert.equal(launches.at(-1).resumeId,native)
    assert.equal(launches.at(-1).env[key],isolated)
    await call('start',{id:terminal})
    assert.equal(launches.at(-1).env[key],isolated)
    const next = await open(agent)
    await call('send',{id:next,text:'default'})
    assert.equal(launches.at(-1).env[key],original)
    assert.equal(entries.find(e=>e.id===agent).env[key],original)
    const saved = readFileSync(join(dir,'accounts.json'),'utf8')
    assert.doesNotMatch(saved,/example.org|CODEX_HOME|CLAUDE_CONFIG_DIR|private-sentinel|original|connected/)
    noLeaks([probed,await call('sync'),readFileSync(chatFile,'utf8')])
  })
}

test('account checks deduplicate, cancel older work, reject late results and cancel on host disposal', async t => {
  const requests = []
  const {call, add, getHost, probes} = await fixture(t, () => {
    const deferred = Promise.withResolvers()
    requests.push(deferred)
    return deferred.promise
  })
  await call('accountList')
  const ref = await add('codex')
  const probe = flags => call('accountProbe',{...ref,...flags})
  const first = probe(), duplicate = probe()
  assert.equal(probes.length,1)
  const refresh = probe({force:true,usage:true})
  assert.equal(probes[0].options.signal.aborted,true)
  requests[0].resolve({state:'signedOut'})
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(probes[1].options.usage,true)
  requests[1].resolve({...connected,usage:[{minutes:300,percent:10}]})
  assert.equal((await refresh).usage[0].percent,10)
  assert.ok((await Promise.all([first,duplicate])).every(r=>r.state==='error'))
  assert.equal((await probe()).state,'connected')
  assert.equal(probes.length,2)
  const replacing = probe({force:true})
  await assert.rejects(call('accountSelect',ref))
  requests[2].resolve({state:'signedOut'})
  assert.equal((await replacing).state,'signedOut')
  await assert.rejects(call('accountSelect',ref))
  const pending = [probe({usage:true}), call('accountProbe',system('claude'))]
  assert.equal(probes.length,5)
  const closing=getHost().dispose()
  for(const job of requests.slice(3))job.resolve(connected)
  await closing
  assert.ok(probes.slice(3).every(p=>p.options.signal.aborted))
  assert.ok((await Promise.all(pending)).every(r=>r.state==='error'))
  await assert.rejects(call('accountList'))
})

test('a rescan that loses CLI support still waits for the old probe to exit on shutdown', async t => {
  const cli=Promise.withResolvers()
  const {call, entries, getHost, probes}=await fixture(t,()=>cli.promise)
  await call('accountList')
  const ref=system('codex')
  const first=call('accountProbe',ref)
  entries.find(e=>e.id==='codex').chat=false
  await call('accountList')
  const refresh=call('accountProbe',{...ref,force:true})
  assert.equal(probes[0].options.signal.aborted,true)
  assert.equal((await first).state,'error')
  await new Promise(resolve=>setImmediate(resolve))
  let closed=false
  const closing=getHost().dispose().then(()=>{closed=true})
  await new Promise(resolve=>setImmediate(resolve))
  const earlyExit=closed
  cli.resolve(connected)
  await closing
  assert.equal(earlyExit,false)
  assert.equal((await refresh).state,'error')
  assert.equal(probes.length,1)
})

test('a probe exception is redacted, does not mark an account connected or poison another profile', async t => {
  let response = 'configured'
  const {call, add, active} = await fixture(t, entry => {
    if (entry.env.CODEX_HOME?.includes('account-') && response==='error') throw new Error('private-sentinel raw@example.org')
    return entry.env.CODEX_HOME?.includes('account-') ? {state:response} : connected
  })
  await call('accountList')
  const ref = await add('codex')
  assert.equal((await call('accountProbe',ref)).state,'configured')
  await assert.rejects(call('accountSelect',ref))
  response = 'error'
  const failure = await call('accountProbe',{...ref,force:true})
  assert.equal(failure.state,'error')
  noLeaks(failure)
  assert.equal((await call('accountProbe',system('codex'))).state,'connected')
  await assert.rejects(call('accountSelect',ref))
  assert.equal(await active('codex'),'system')
})

test('missing profile directory blocks new processes instead of falling back to the system login', async t => {
  const {call, add, dir, open, launches, probes} = await fixture(t)
  await call('accountList')
  const ref = await add('claude')
  await call('accountProbe',ref)
  await call('accountSelect',ref)
  const chat = await open('claude')
  const terminal = await open('claude',ref.profile,'terminal')
  renameSync(join(dir,'account-'+ref.profile),join(dir,'missing'))
  for (const method of ['accountLogin','accountProbe','accountSelect']) await assert.rejects(call(method,ref))
  await assert.rejects(call('send',{id:chat,text:'do not send'}))
  await assert.rejects(call('start',{id:terminal}))
  assert.equal(launches.length,0)
  assert.equal(probes.length,1)
})

test('a failed settings write retains the previous selection and account list', async t => {
  const {call, add, dir, active} = await fixture(t)
  await call('accountList')
  const ref = await add('codex')
  await call('accountProbe',ref)
  const file = join(dir,'accounts.json')
  renameSync(file,file+'.original')
  mkdirSync(file)
  await assert.rejects(call('accountSelect',ref))
  assert.equal(await active('codex'),'system')
  await assert.rejects(add('claude'))
  assert.equal((await call('accountList')).providers.find(p=>p.id==='claude').profiles.length,1)
  assert.deepEqual(readdirSync(dir).filter(name=>name.startsWith('account-')),['account-'+ref.profile])
})

test('only a successful live reply can supplement an unknown CLI login, not a tool message or saved transcript', async t => {
  const {call, open, launches, restart, getHost} = await fixture(t,()=>({state:'unknown'}))
  await call('accountList')
  const status = async () => (await call('accountProbe',system('opencode'))).state
  const id = await open('opencode')
  await call('send',{id,text:'one'})
  getHost().tabs.get(id).runtime.connected = true
  const {emit} = launches[0]
  emit({type:'tool',text:'test'})
  emit({type:'done'})
  assert.equal(await status(),'unknown')
  await call('send',{id,text:'two'})
  emit({type:'text',text:'hello'})
  emit({type:'error',text:'failed'})
  emit({type:'done'})
  assert.equal(await status(),'unknown')
  await call('send',{id,text:'three'})
  emit({type:'text',text:'ok'})
  emit({type:'done'})
  assert.equal(await status(),'connected')
  assert.equal((await call('accountProbe',system('codebuddy'))).state,'unknown')
  await restart()
  assert.equal(await status(),'unknown')
})

test('two accounts of the same provider never share probe results or switch a running chat', async t => {
  const {call, add, dir, open, probes, launches} = await fixture(t)
  await call('accountList')
  const a = await add('codex','A')
  const b = await add('codex','B')
  assert.notEqual(a.profile,b.profile)
  await call('accountProbe',a)
  await call('accountSelect',a)
  const first = await open('codex')
  await call('send',{id:first,text:'A'})
  await assert.rejects(call('accountSelect',b))
  await call('accountProbe',b)
  await call('accountSelect',b)
  await assert.rejects(open('codex',a.profile))
  const second = await open('codex')
  await call('send',{id:second,text:'B'})
  assert.deepEqual(launches.map(item=>item.env.CODEX_HOME), [a,b].map(ref=>join(dir,'account-'+ref.profile)))
  assert.deepEqual(probes.map(item=>item.entry.env.CODEX_HOME), launches.map(item=>item.env.CODEX_HOME))
  assert.deepEqual((await call('sync')).tabs.map(tab=>[tab.profileName,tab.status]), [['A','running'],['B','running']])
})

test('system-login instructions do not inherit an unrelated shell profile',()=>{
  for(const [id,key] of Object.entries(variable)){
    const row={id,command:'/opt/bin/'+id,env:{}}
    assert.ok(loginInstruction(row,false).command.includes('env -u '+key))
    const ps=loginInstruction(row,true).command
    assert.ok(ps.includes('$env:'+key+' = $null') && ps.includes('$env:'+key+' = $saved'))
  }
})

test('new Windows npm script and bridge availability invalidate the old sign-in check',async t=>{
  const {entries,call,add,probes}=await fixture(t)
  await call('accountList')
  const ref=await add('codex')
  const entry=entries.find(e=>e.id==='codex')
  await call('accountProbe',ref)
  entry.args=['other-script']
  await assert.rejects(call('accountSelect',ref))
  await call('accountProbe',ref)
  assert.equal(probes.length,2)
  entry.chat=false
  await assert.rejects(call('accountSelect',ref))
  assert.equal((await call('accountProbe',ref)).state,'unsupported')
})

test('a previous Codex success cannot promote a current configured credential to connected',async t=>{
  const {call,open,launches,getHost}=await fixture(t,()=>({state:'configured'}))
  await call('accountList')
  const id=await open('codex')
  await call('send',{id,text:'first'})
  getHost().tabs.get(id).runtime.connected=true
  launches[0].emit({type:'text',text:'ok'})
  launches[0].emit({type:'done'})
  assert.equal((await call('accountProbe',system('codex'))).state,'configured')
})

test('the last verified ACP session going away immediately invalidates a menu choice',async t=>{
  const {call,open,launches,getHost,projectId}=await fixture(t,()=>({state:'unknown'}))
  await call('accountList')
  const id=await open('opencode')
  await call('send',{id,text:'first'})
  getHost().tabs.get(id).runtime.connected=true
  launches[0].emit({type:'text',text:'ok'})
  launches[0].emit({type:'done'})
  assert.equal((await call('accountProbe',system('opencode'))).viaSession,true)
  await call('close',{id})
  assert.equal((await call('accountProbe',system('opencode'))).state,'unknown')
  await assert.rejects(call('open',{projectId,agent:'opencode',mode:'chat',viaSession:true}))
})

const realCatalog={current:'code-a',models:[{id:'code-a',label:'Code A'},{id:'code-b',label:'Code B'}]}

for(const agent of ['codex','claude'])test(agent+' reads the selected account and launches with the picked model after restart',async t=>{
  const reads=[]
  const {call,add,restart,project,projectId,dir,launches}=await fixture(t,undefined,(entry,options)=>{
    reads.push({entry,options})
    return realCatalog
  })
  await call('accountList')
  const ref=await add(agent)
  await call('accountProbe',ref)
  await call('accountSelect',ref)
  const state=await call('sync')
  await assert.rejects(call('modelList',{...system(agent),path:project}))
  await assert.rejects(call('modelList',{...ref,path:'relative'}))
  const catalog=await call('modelList',{...ref,path:project,...forged})
  assert.deepEqual(catalog,realCatalog)
  assert.equal(reads.length,1)
  assert.deepEqual((await call('sync')).tabs,state.tabs)
  assert.equal(launches.length,0)
  const {entry,options}=reads[0]
  assert.match(entry.command,/trusted [a-z]+.exe$/)
  assert.equal(entry.env[variable[agent]],join(dir,'account-'+ref.profile))
  assert.equal(options.cwd,dir)
  assert.equal(options.workspace,state.projects[0].path)
  const id=await call('open',{...ref,projectId,mode:'chat',model:catalog.models[1].id})
  await restart()
  assert.equal((await call('sync')).tabs[0].model,'code-b')
  await call('send',{id,text:'test'})
  assert.equal(launches[0].model,'code-b')
  assert.equal(launches[0].env[variable[agent]],entry.env[variable[agent]])
})

test('model discovery ignores disconnected providers and rejects a late catalog after an account switch',async t=>{
  const wait=Promise.withResolvers()
  const {call,add,project}=await fixture(t,e=>e.id==='claude'?{state:'configured'}:connected,()=>wait.promise)
  await call('accountList')
  const ref=await add('codex')
  await call('accountProbe',ref)
  for(const agent of ['shell','claude','dsh','gemini','opencode','invalid']){
    await assert.rejects(call('modelList',{...system(agent),path:project}))
  }
  const pending=call('modelList',{...system('codex'),path:project})
  await new Promise(resolve=>setImmediate(resolve))
  await call('accountSelect',ref)
  wait.resolve(realCatalog)
  await assert.rejects(pending)
})

test('model queries coalesce, abort on exit and finish draining before disposal',async t=>{
  const wait=Promise.withResolvers()
  const reads=[]
  const {call,project,getHost}=await fixture(t,undefined,(_,opts)=>{
    reads.push(opts)
    return wait.promise
  })
  await call('accountList')
  const query=()=>call('modelList',{...system('codex'),path:project})
  const both=Promise.allSettled([query(),query()])
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(reads.length,1)
  let closed=false
  const closing=getHost().dispose().then(()=>{closed=true})
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(reads[0].signal.aborted,true)
  assert.equal(closed,false)
  wait.resolve(realCatalog)
  await closing
  assert.ok((await both).every(result=>result.status==='rejected'))
})

test('ACP model lists belong only to a verified runtime in this exact project',async t=>{
  const {call,open,launches,getHost,project,dir}=await fixture(t,()=>({state:'unknown'}))
  await call('accountList')
  const models=path=>call('modelList',{...system('opencode'),path})
  const id=await open('opencode')
  await call('send',{id,text:'first'})
  Object.assign(getHost().tabs.get(id).runtime,{connected:true,models:()=>realCatalog})
  await assert.rejects(models(project))
  launches[0].emit({type:'text',text:'ok'})
  launches[0].emit({type:'done'})
  assert.deepEqual(await models(project),realCatalog)
  assert.deepEqual(await models(dir),{current:'',models:[]})
  const ref={agent:'opencode',mode:'chat',viaSession:true,projectId:getHost().tabs.get(id).projectId}
  await assert.rejects(call('open',{...ref,model:'vanished'}),/模型已变更/)
  await assert.rejects(call('open',{...ref,model:'code-b',fast:true}),/快速模式/)
  const previous={...realCatalog.models[1],fast:true}
  getHost().tabs.get(id).runtime.models=()=>({...realCatalog,models:[previous]})
  assert.equal((await models(project)).models[0].fast,false)
  assert.equal(previous.fast,true)
  const chosen=await call('open',{...ref,model:'code-b',fast:true})
  assert.equal((await call('sync')).tabs.find(tab=>tab.id===chosen).model,'Code B')
  await call('send',{id:chosen,text:'new'})
  assert.equal(launches[1].model,'code-b')
  assert.equal(launches[1].fromCatalog,true)
  assert.equal(launches[1].fast,true)
  launches[1].emit({type:'done'})
  await call('close',{id})
  await assert.rejects(models(project))
  assert.equal(launches.length,2)
})

test('host keeps both explicit speed values scoped to supported Claude chat models',async t=>{
  const {call,projectId,launches}=await fixture(t,undefined,()=>({
    current:'a',models:[{id:'a',label:'A',fast:true},{id:'b',label:'B'}]
  }))
  await call('accountList')
  const ref={...system('claude'),projectId,mode:'chat',fromPicker:true,model:'a'}
  await assert.rejects(call('open',{...ref,fast:true,model:'b'}),/快速模式/)
  await assert.rejects(call('open',{...ref,fast:true,mode:'terminal'}))
  for(const fast of [false,true]){
    const id=await call('open',{...ref,fast,prepare:true})
    await call('send',{id,text:'local test'})
    assert.equal(launches.at(-1).fast,fast)
  }
})

test('the host verifies each model and its own effort list, persisting read-only and effort on resume',async t=>{
  const row={id:'code-a',label:'Code A',fast:false,reasoning:{efforts:[{id:'high',name:'High'}]}}
  const {call,restart,projectId,launches}=await fixture(t,undefined,()=>({
    current:row.id,models:[row,realCatalog.models[1]]
  }))
  await call('accountList')
  const ref={...system('codex'),fromPicker:true,mode:'chat',projectId,model:'code-a',effort:'high',fast:true,readOnly:true}
  for(const change of [{model:'code-b'},{model:'none'},{model:''},{effort:'medium'},{effort:'--unsafe'},
    {readOnly:'1'},{fast:'true'},{fast:1},{model:'code-b',effort:undefined},{agent:'claude',readOnly:false,fast:'bad'},{agent:'shell'},{mode:'terminal'}]){
    await assert.rejects(call('open',{...ref,...change}))
  }
  const id=await call('open',ref)
  await restart()
  await assert.rejects(call('switch',{id,mode:'terminal'}))
  await call('send',{id,text:'local test'})
  assert.equal(launches[0].model,'code-a')
  assert.equal(launches[0].effort,'high')
  assert.equal(launches[0].fast,true)
  assert.equal((await call('sync')).tabs[0].fast,true)
  assert.equal(launches[0].readOnly,true)
})
