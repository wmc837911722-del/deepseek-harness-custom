import {checkIncremental} from './incremental.mjs'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
import { readFileSync } from 'node:fs'

const root = resolve(process.argv[2])
const load = (path, base=root) => import(pathToFileURL(resolve(base, path)))
const host = 'data/build/dist/host/'
const cli = (name, base=root) => load(host+'cli-adapters/'+name+'.js',base)
const policy = await load('lib/host.mjs')
const ref = await load('data/build/dist/shared/native-approval-modes.js')
let parity = 0
function compare(actual, expected, name) {
  assert.deepEqual(actual,expected,name)
  parity++
}
for (const agent of ['codex','claude-code','zcode','antigravity','dsh','unknown']) {
  compare(policy.nativeApprovalModes(agent),ref.nativeApprovalModes(agent))
  for (const mode of [undefined,'inherit','manual','read-only','auto-review','full-access','full-access-confirm','accept-edits','bad']) {
    compare(policy.isNativeApprovalMode(agent,mode),ref.isNativeApprovalMode(agent,mode))
    compare(policy.resolveNativeApprovalMode(agent,mode),ref.resolveNativeApprovalMode(agent,mode))
    for (const permission of [undefined,{},...['read-only','workspace-write','danger-full-access'].flatMap(sandboxMode=>
      ['ask','never'].map(approvalPolicy=>({sandboxMode,approvalPolicy}))),{nativeApprovalMode:'read-only'}]) {
      compare(policy.deriveDshPermissionPreset(permission),ref.deriveDshPermissionPreset(permission))
      compare(policy.deriveChildNativeApprovalMode(agent,permission),ref.deriveChildNativeApprovalMode(agent,permission))
      for (const origin of ['user','subagent']) {
        const cfg={adapterId:agent,nativeApprovalMode:mode,origin}
        compare(policy.resolveNativeApprovalPermission(cfg,permission),ref.resolveNativeApprovalPermission(cfg,permission),JSON.stringify([cfg,permission]))
      }
    }
  }
}
const {resolveNativeSubagentModel:route}=await cli('native-subagent-model')
const model = {id:'dynamic',reasoning:{efforts:[{id:'high'}]}}
const sessions={controller:{modelCatalog:async()=>({
  groups:['parent','other','codingns-cli-nested'].map(id=>({id,models:[model]})),
  default:{provider:'parent',model:'dynamic',reasoningEffort:'high'}
})}}
assert.deepEqual(await route(sessions),{provider:'parent',model:'dynamic',reasoningEffort:'high'})
assert.deepEqual(await route(sessions,'other/dynamic'),{provider:'other',model:'dynamic'})
await assert.rejects(route(sessions,'dynamic'), /AMBIGUOUS/)
await assert.rejects(route(sessions,'codingns-cli-nested\/dynamic'), /NOT_FOUND/)
await assert.rejects(route(sessions,undefined,'unsupported'),/EFFORT_UNSUPPORTED/)
const auth = await cli('delegation-authorization')
const cleanup=auth.setDelegationAuthorization('session',[
  {adapterId:'codex',roleSlug:'reviewer',assignmentIds:['first'],modelId:'a'},
  {adapterId:'codex',roleSlug:'owner',assignmentIds:['second'],modelId:'b'}
])
assert.equal(auth.getSingleDelegationTarget('session','second').modelId,'b')
assert.throws(()=>auth.authorizeDelegationStart('session','codex','owner','first'),/MISMATCH/)
auth.authorizeDelegationStart('session','codex','owner','second')('child')
assert.match(auth.delegationFollowupError('session','child','first'),/MISMATCH/)
assert.equal(auth.delegationFollowupError('session','child','second'),undefined)
cleanup()
assert.throws(()=>auth.authorizeDelegationStart('session','codex','owner','second'),/EXPIRED/)
const {CodingNsCliSessionStore:Store}=await cli('session-store')
const db = new Store()
const operations=[
  {adapterId:'codex',roleSlug:'tester',providerSessionId:'id1',rawStoreRef:'ref',providerState:'online',roleInstructionsDelivered:true,nativeApprovalMode:'read-only',modelId:'current'},
  {effortId:'high',title:' Hello ',delegatedTargets:[{adapterId:'codebuddy-cn'}, {adapterId:'codex',roleSlug:'tester'}]},
  {providerSessionId:'id2'}, {status:'archived'}, {status:'idle'}, {roleSlug:''},
  {adapterId:'zcode',zcodeReplyLanguage:'zh-CN',translationEnabled:false}, {adapterId:'dsh'}
]
const original = process.argv[3] && new (await cli('session-store',process.argv[3])).CodingNsCliSessionStore()
const stable = ({createdAt,updatedAt,...record})=>record
for (const [i,patch] of operations.entries()) {
  const record=stable(db.upsert('session',patch))
  if(original) compare(record,stable(original.upsert('session',patch)),'session '+i)
  if(i===2) for(const key of ['rawStoreRef','providerState','roleInstructionsDelivered']) assert.ok(!(key in record))
  if(i===4) assert.equal(record.status,'archived')
  if(i===6) assert.equal(record.modelId,undefined)
}
const stored={dshSessionId:'stored',adapterId:'codebuddy-cn',createdAt:'1',updatedAt:'2',
  providerState:'available',nativeApprovalMode:'bogus',status:'active',modelId:'per-session'}
for (const store of [db,original].filter(Boolean)) {
  store.hydrateRecord(stored,true)
  store.hydrateRecord({...stored,updatedAt:'1',status:'error'},true,true)
  assert.equal(store.get('stored').status,'idle')
  assert.equal(store.list({adapterId:'codebuddy'}).length,1)
  store.updateProviderState('stored',{state:'unreachable',checkedAt:'3',reason:' retry '})
  assert.equal(store.get('stored').updatedAt,'2')
  assert.equal(store.get('stored').providerStateReason,'retry')
  store.archive('stored')
  assert.equal(store.list({adapterId:'codebuddy'}).length,0)
  assert.equal(store.list({includeArchived:true,adapterId:'codebuddy'}).length,1)
}
if (original) compare(stable(db.get('stored')),stable(original.get('stored')))
const turn=await cli('background-turn')
const msg=turn.externalTurnMessage({turnId:'one',providerSessionId:'id2'})
assert.deepEqual(turn.readExternalTurn([msg]),{turnId:'one',providerSessionId:'id2'})
assert.equal(turn.readExternalTurn([msg,{role:'user'}]),undefined)
const events=[{type:'turn/start'},{type:'user/message',data:msg},
  {type:'assistant/message',data:{message:{content:[{type:'text',text:'ok'}]}}},
  {type:'turn/end',data:{reason:{kind:'completed'}}}]
const sync=turn.externalTurnSyncState(events)
assert.equal(sync.delivered.size,1)
assert.equal(sync.pending.size,0)
assert.deepEqual(sync.texts,['ok'])
const plans=await cli('agent-plan')
assert.deepEqual(plans.readAgentPlan([{title:' x ',status:'done'}],'title'),[{content:'x',status:'completed'}])
assert.equal(plans.readAgentPlan(Array(2).fill({title:'x',status:'done'}),'title'),undefined)
const {collapseMagpieQuotaWindows:quota}=await cli('magpie-quota-windows')
const windows=['Gemini','Claude',null].map((family,i)=>({pool:'p',family,usedPercent:25,remainingPercent:75,window:{name:'5 hours',id:i}}))
const rename=(w,name)=>({...w,name})
assert.equal(quota(windows,rename).length,1)
if(original) {
  const old=await cli('magpie-quota-windows',process.argv[3])
  for(const items of [windows,windows.slice(0,2),windows.slice(2),[],[...windows,...windows]])
    compare(quota(items,rename),old.collapseMagpieQuotaWindows(items,rename))
  const oldTurn=await cli('background-turn',process.argv[3])
  for(let i=0;i<=events.length;i++) compare(turn.externalTurnSyncState(events.slice(0,i)),oldTurn.externalTurnSyncState(events.slice(0,i)))
}
const {installSessionHandleEviction}=await load(host+'session-handle-eviction.js')
let time=1
const closed=[]
const files={open:async id=>({id,close:async()=>{closed.push(id)}})}
const sweeper=installSessionHandleEviction(files,{now:()=>time,settings:{enabled:true,idleTtlMs:60000}})
await files.open('reader','read')
const writer=await files.open('writer','write')
time+=60001
await sweeper.sweep()
assert.deepEqual(closed,['reader'])
await sweeper.dispose()
await writer.close()
assert.deepEqual(closed,['reader','writer'])
const registry=readFileSync(resolve(root,host,'cli-adapters/registry.js'),'utf8')
assert.ok(registry.includes("decide('session.resume'"))
assert.equal(policy.decide('compact',{tokens:81,window:100,ratio:0.8}),true)
const legacy=await cli('legacy-session-adapter')
const inherited= new Store()
const owner={id:'owner',events:[{type:'model/selection',data:{provider:'codingns-cli-codex'}}]}
const fork={id:'fork',header:{isSeeded:true,parentSession:'owner'}}
const neutral={id:'native',events:[{type:'request/context',data:{provider:'codex'}}]}
const ambiguous={id:'mixed',events:[...owner.events,{type:'request/context',data:{provider:'codingns-cli-zcode'}}]}
assert.deepEqual(inherited.migrateLegacySessions([fork,owner,neutral,ambiguous]),{migrated:2,unresolved:1})
assert.equal(inherited.get('native'),undefined)
assert.equal(inherited.get('fork').adapterId,'codex')
assert.equal(inherited.get('mixed'),undefined)
assert.equal(policy.decide('session.fork',{previousId:'k',id:' k '}),null)
assert.equal(policy.decide('session.fork',{id:'n',reference:'old',previousReference:'old'}),null)
if (original) {
  const previous=await cli('legacy-session-adapter',process.argv[3])
  for (const record of [owner,fork,neutral,ambiguous]) compare(legacy.inspectLegacySessionAdapter(record),previous.inspectLegacySessionAdapter(record))
}
const {installBackgroundTurnDelivery}=await cli('background-turn-delivery')
let receive, bound='first'
const sent=[]
const stop=installBackgroundTurnDelivery({
  isBackgroundTurnBound:t=>bound===t.providerSessionId,
  subscribeBackgroundTurns(fn){ receive=fn;return ()=>{} }
},{ensure:async id=>id,enqueueExternalTurn:t=>{sent.push(t.turnId);return true}})
try {
  receive({turnId:'stale',sessionId:'s',providerSessionId:'first'})
  bound='second'
  await new Promise(setImmediate)
  const event={turnId:'live',sessionId:'s',providerSessionId:'second'}
  receive(event)
  await new Promise(setImmediate)
  receive(event)
  await new Promise(setImmediate)
  assert.deepEqual(sent,['live'])
} finally {stop()}
console.log('Checked native route ownership, child inheritance and asynchronous delivery rebinding')
const {CodingNsCliAdapterRegistry:Registry}=await cli('registry')
const selected={model:'per-session',provider:'owned',reasoningEffort:'custom'}
const adapterRegistry=new Registry([],{},{
  nativeSessions:{get:()=>({modelSelection:{val:{lastUsed:{provider:'stale',model:'previous'},pending:selected}}})}
})
try {
  assert.deepEqual(adapterRegistry.getSession('native'),{adapterId:'dsh',providerId:'owned',modelId:'per-session',effortId:'custom'})
  assert.equal(await adapterRegistry.forkProviderSessionBinding('disabled',{}),null)
} finally {await adapterRegistry.dispose()}
// A JS slice at a UTF-16 boundary must never invalidate the whole session file.
const longTitle='a'.repeat(239)+'👋'
const emojiStore=new Store({persistence:{readSync:()=>[{...stored,title:longTitle}]}})
assert.ok(emojiStore.get('stored').title.isWellFormed())
assert.ok(new Store().upsert('s',{title:longTitle}).title.isWellFormed())
const {CodingNsDshToolHistoryProjector}=await cli('dsh-tool-history')
const input='a'.repeat(65536-'\n...[内容因长度限制已截断]'.length-1)+'👋'+'x'.repeat(40)
const projector=new CodingNsDshToolHistoryProjector(undefined,'fixture','codex')
assert.doesNotThrow(()=>projector.observe({callId:'t',toolName:'read',input,status:'completed'}))
assert.equal(plans.readToolPlan('update_plan','\ud800'),undefined)
assert.equal(plans.readAgentPlan([{title:'\ud800',status:'done'}],'title'),undefined)
assert.deepEqual(plans.readToolPlan('update_plan',JSON.stringify({plan:[{step:'review',status:'done'}]})),
  [{content:'review',status:'completed'}])

// getSession() deliberately omits status. Exercise a real registry and an asynchronous lock.
for (const action of ['archive','remove','switch','driver','disable','deliver']) {
  const store=new Store()
  store.upsert('s',{adapterId:'zcode',providerSessionId:'provider'})
  let upstream, unlock
  const queue=[]
  const driver={descriptor:{id:'zcode'},detect:async()=>({}),
    subscribeBackgroundTurns(fn){upstream=fn;return ()=>{}}}
  const actual=new Registry([driver,{descriptor:{id:'claude-code'},detect:async()=>({})}],{},{sessionStore:store})
  const release=installBackgroundTurnDelivery(actual,{
    ensure:()=>new Promise(resolve=>{unlock=resolve}),enqueueExternalTurn:t=>{queue.push(t.turnId);return true}
  })
  try{
    upstream({sessionId:'s',providerSessionId:'provider',turnId:'turn'})
    assert.equal(typeof unlock,'function')
    if(action==='archive') await actual.archiveSession('s')
    if(action==='remove') store.remove('s')
    if(action==='disable') actual.setEnabled('zcode',false)
    if(action==='driver') actual.setSession('s',{adapterId:'claude-code',providerSessionId:'provider'})
    if(action==='switch') store.upsert('s',{adapterId:'zcode',providerSessionId:'replacement'})
    unlock('s')
    await new Promise(setImmediate)
    assert.deepEqual(queue,action==='deliver'?['turn']:[],action)
  } finally {release();await actual.dispose()}
}
const {validateRoleInput}=await load(host+'roles/store.js')
const roleInput={name:' 测试 ',accentColor:'mist',avatar:'builtin:portrait-engineer',
  adapterId:'codex',modelId:' chosen-by-bot ',effortId:'custom',instructions:'testing'}
assert.equal(validateRoleInput('r-1',roleInput).modelId,'chosen-by-bot')
for (const patch of [{name:'👋'.repeat(41)},{avatar:'custom:../unsafe.svg'},{modelId:'before\u0000after'},
  {adapterId:'bad dir'},{effortId:'x'.repeat(65)},{instructions:'x'.repeat(100001)}]){
  assert.throws(()=>validateRoleInput('r-1',{...roleInput,...patch}))
}
const end=auth.setDelegationAuthorization('group',[{adapterId:'a',assignmentIds:['a1']},{adapterId:'b',assignmentIds:['a2']}])
auth.authorizeDelegationStart('group','a',undefined,'a1')('first')
assert.equal(auth.delegationHandoff('group',{childId:'first'},()=>false),undefined)
assert.match(auth.delegationHandoff('group',{childId:'first'},()=>true),/assignment_id="a2"/)
end()
console.log('Verified title, truncated tool input, archive races, role validation and child completion')
// Compare live registry state, without an account, network, persistent files or a CLI.
async function bindFixtures(base) {
  const {CodingNsCliAdapterRegistry:Registry}=await cli('registry',base)
  const {CodingNsCliSessionStore:Store}=await cli('session-store',base)
  const drivers=['codex','zcode','antigravity'].map(id=>({descriptor:{id},detect:async()=>({})}))
  const store=new Store()
  const instance=new Registry(drivers,{}, {sessionStore:store})
  try{
    const observed=[]
    const set=(id,config,options)=>{const value=instance.setSession(id,config,options);
      observed.push(value,instance.getSession(id));return value}
    const parent={adapterId:'codex',modelId:'first',effortId:'high',serviceTierId:'fast',
      translationEnabled:false,nativeApprovalMode:'read-only',providerSessionId:'p1',rawStoreRef:'private'}
    set('owner',parent)
    const recalled=set('recalled',{adapterId:'codex'})
    assert.equal(recalled.modelId,'first')
    const child=set('child',{adapterId:'codex',origin:'subagent',parentSessionId:'owner',modelId:'second'},{inheritSelection:false})
    assert.equal(child.modelId,'second')
    for(const k of ['nativeApprovalMode','effortId','serviceTierId']) assert.ok(!(k in child),k)
    set('other',{adapterId:'zcode',origin:'subagent',parentSessionId:'owner',modelId:'third'})
    // Targets are sorted by the store's update time. Give both runs the
    // same timestamps, even when two upserts fall in the same millisecond.
    for (const [id,second] of [['child',1],['other',2]]) {
      store.hydrateRecord({...store.get(id),updatedAt:'2026-01-01T00:00:0'+second+'.000Z'},false)
    }
    const owners=instance.getDelegatedTargets('owner')
    observed.push(owners)
    assert.deepEqual(owners.map(t=>t.adapterId),['zcode','codex'])
    const swapped=set('owner',{adapterId:'codex',providerSessionId:'p2',serviceTierId:'default'})
    assert.equal(swapped.rawStoreRef,undefined)
    assert.equal(swapped.serviceTierId,'default')
    set('owner',{adapterId:'zcode',zcodeReplyLanguage:'zh-CN',modelId:'z1'})
    set('owner',{adapterId:'zcode',roleSlug:'reader',roleInstructionsDelivered:true})
    set('owner',{adapterId:'zcode',roleSlug:'reader',providerSessionId:'p3'})
    set('owner',{adapterId:'dsh',roleSlug:''})
    set('team',{adapterId:'dsh',teamId:'t',teamMemberId:'member'})
    for(const id of ['codex','zcode','antigravity','dsh']){
      for (const inheritSelection of [true,false]) for (const rememberPreference of [true,false]){
        for(const config of [{modelId:'a',effortId:'high'},{modelId:'b',serviceTierId:'default'},
          {roleSlug:'test',roleInstructionsDelivered:true},{teamId:'t',teamMemberId:'peer'},
          {translationEnabled:true,origin:'plugin'},{delegatedTargets:[{adapterId:'zcode'}]},{delegatedTargets:[]}]) {
          set('fixture',{adapterId:id,...config},{inheritSelection,rememberPreference})
        }
      }
    }
    return observed
  } finally { await instance.dispose() }
}
const fixtures=await bindFixtures(root)
if (original) {
  const expected=await bindFixtures(process.argv[3])
  assert.equal(fixtures.length,expected.length)
  fixtures.forEach((v,i)=>compare(v,expected[i],'registry case '+i))
}
// Evaluate only the synchronous parent-selector function from each host module.
// No plugin initialization, user settings, prompts or provider I/O.
const {runInNewContext}=await import('node:vm')
const resolveParent=base=>{
  const file=readFileSync(resolve(base,host,'cli-adapters/feature.js'),'utf8')
  const block=file.match(/^function resolveParentAdapter\([^\n]+\) \{\n[\s\S]*?^\}/m)?.[0]
  assert.ok(block)
  return runInNewContext('('+block+')',{decide:policy.decide,readOptionalText:s=>s?.trim()||undefined,
    fromCliProviderId:s=>s?.startsWith('codingns-cli-') ? s.slice('codingns-cli-'.length)||undefined : undefined})
}
const enabled=['codex','zcode']
const sampleRegistry={isEnabled:id=>enabled.includes(id),enabledAdapterIds:()=>enabled}
const parent=resolveParent(root)
const oldParent=original && resolveParent(process.argv[3])
for (const adapterId of ['dsh','zcode']) for (const teamId of [undefined,'team']) {
  for (const providerId of [undefined,'native','codingns-cli-codex','codingns-cli-disabled']) {
    for (const prefer of [false,true]) for (const source of [null,{adapterId:'codex'},{provider:'codingns-cli-zcode'},{plugin:'codingns4dsh',provider:'codex'}]) {
      const args=[sampleRegistry,{adapterId,teamId},providerId,()=>source,'codingns-cli-zcode',prefer]
      const selected=parent(...args)
      if(oldParent) compare(selected,oldParent(...args))
      assert.ok(['dsh',...enabled].includes(selected))
    }
  }
}
const routeFacts={adapter:'codex',request:'explicit',role:{adapterId:'codex',providerId:'p',modelId:'from-role',effortId:'high'}}
assert.deepEqual(policy.decide('binding.child',routeFacts),{providerId:'p',modelId:'explicit',effortId:'high'})
assert.deepEqual(policy.decide('binding.child',{...routeFacts,adapter:'dsh'}),{modelId:'explicit'})
assert.deepEqual(policy.decide('binding.child',{...routeFacts,target:{modelId:'owner',effortId:'low'}}),
  {providerId:'p',modelId:'owner',effortId:'low'})
parity+=await checkIncremental({policy,Store,Registry,installBackgroundTurnDelivery,
  reference:original && await cli('background-turn',process.argv[3])})
console.log('CodingNS host smoke passed, differential checks',parity)
