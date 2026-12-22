import assert from 'node:assert/strict'

// Test the installed JS adapter against the packaged Rust engine; capture only
// the boundary projection. No real accounts, session files or model I/O.
export async function checkIncremental({policy,Store,reference,Registry,installBackgroundTurnDelivery}) {
  const calls=[]
  let fail=false
  const scan=policy.createTurnSync((op,data)=>{
    calls.push(data)
    if (fail) throw Error('simulated failure')
    return policy.decide(op,data)
  })
  const owner={}
  const start={type:'turn/start'}
  const end=kind=>({type:'turn/end',data:{reason:{kind,reason:{kind:'user'}}}})
  const notice=(id='turn-secret',provider='provider-secret')=>({type:'user/message',
    data:{source:{kind:'codingns-external-turn',providerSessionId:provider,externalTurnId:id}}})
  const answer=text=>({type:'assistant/message',data:{message:{content:[{type:'text',text}]}}})
  const key=JSON.stringify(['provider-secret','turn-secret'])
  const next=JSON.stringify(['provider-secret','changed'])
  const events=[start,notice(),answer('text-secret')]
  let checked=0
  const check=(log=events,session=owner)=>{
    const result=scan(log,session)
    if(reference) {
      assert.deepEqual(result,reference.externalTurnSyncState(log))
      checked++
    }
    return result
  }
  try {
    const first=check()
    assert.equal(first.pending.has(key),true)
    first.attempts.clear()
    first.texts.splice(0)
    first.pending.clear()
    assert.deepEqual(check([...events]).texts,['text-secret'])
    assert.equal(calls.length,1)
    events.push(end('completed'))
    assert.ok(check().delivered.has(key))
    assert.equal(calls.at(-1).tape,'C')
    assert.ok(!JSON.stringify(calls).includes('secret'))
    // Even if the compressed codes didn't change, the IDs and text did.
    events[1].data.source.externalTurnId='changed'
    events[2].data.message.content[0].text='edited'
    const changed=check()
    assert.ok(changed.delivered.has(next) && !changed.attempts.has(key))
    assert.deepEqual(changed.texts,['edited'])
    assert.equal(calls.length,2)
    events[2].data.message.content[0].text=''
    assert.equal(check().delivered.size,0)
    assert.equal(calls.at(-1).cursor,undefined)
    events[3]=end('aborted')
    assert.ok(check().suppressed.has(next))
    events.length=2
    assert.ok(check().pending.has(next))
    assert.equal(calls.at(-1).cursor,undefined)
    events.push(end('error'),start,notice('changed'))
    fail=true
    assert.throws(()=>check(),/simulated failure/)
    fail=false
    assert.equal(check().attempts.get(next),2)
    assert.equal(calls.at(-1).tape,'ESU')
    check(events,{})
    assert.equal(calls.at(-1).cursor,undefined)
    events.push(end('error'),start,notice('changed'),end('error'))
    const repeated=check()
    assert.equal(repeated.attempts.get(next),3)
    assert.equal(policy.decide('delivery.retry',{delivered:false,pending:false,
      duplicate:false,suppressed:false,attempts:repeated.attempts.get(next)}),false)

    const edit={type:'agent/inbox/spliced',data:{target:'next-turn',start:0,
      inserted:[notice().data,{role:'user'},notice('changed').data]}}
    const inbox=[edit]
    assert.deepEqual(check(inbox).pending,new Set([key,next]))
    inbox.push({type:edit.type,data:{target:'next-turn',start:-1,removedCount:1}})
    assert.deepEqual(check(inbox).pending,new Set([key]))
    assert.equal(calls.at(-1).tape,'I')
    edit.data.target='next-step'
    assert.deepEqual(check(inbox).pending,new Set([key,next]))
    assert.equal(calls.at(-1).cursor,undefined)
    edit.data.inserted[0]=notice('changed').data
    assert.deepEqual(check(inbox).pending,new Set([next]))

    scan.clear()
    check()
    assert.equal(calls.at(-1).cursor,undefined)
    for (const oversized of [Array(16385).fill(start),
      [{type:edit.type,data:{target:'next-step',inserted:Array(4000).fill({role:'user'})}}]]) {
      check(oversized)
      const count=calls.length
      check(oversized)
      assert.equal(calls.length,count+1)
      assert.equal(calls.at(-1).cursor,undefined)
    }
  } finally {
    scan.clear()
  }
  // Scalar wire path vs full Rust upsert. Non-scalar metadata forces the
  // full path; changing the provider must discard stale probe information.
  const db=new Store()
  let previous
  for (const patch of [
    {adapterId:'codex',providerSessionId:'i',nativeApprovalMode:'manual',status:'active'},
    {providerSessionId:' changed ',providerId:' v ',cwd:' /tmp ',serviceTierId:' tier ',
      title:'name',effortId:' medium ',modelId:' local ',nativeApprovalMode:'read-only'},
    {providerSessionId:'',cwd:'',nativeApprovalMode:'invalid'},
    {status:'archived'}, {status:'active',modelId:'other'},
    {adapterId:'zcode',providerSessionId:'z',rawStoreRef:'stale',providerState:'available'},
    {providerSessionId:'fresh'}, {adapterId:'codebuddy-cn'}, {adapterId:'codebuddy-cn',modelId:'y'}
  ]) {
    const result=db.upsert('session',patch)
    assert.deepEqual(result,policy.decide('session.upsert',{sessionId:'session',now:result.updatedAt,previous,patch}))
    previous=result
  }
  // The scalar guard must leave the one observable read to the full merge.
  for (const enumerable of [true,false]) {
    let reads=0
    const patch=Object.defineProperty({},'title',{enumerable,get(){
      if (++reads!==1) throw Error('title read twice')
      return ' first title '
    }})
    assert.equal(db.upsert('session',patch).title,'first title')
    assert.equal(reads,1)
  }

  // Run the packaged recovery loop, including real registry and driver staging.
  // Coercion counts expose accidental substring scans even when the final
  // queue is correct. No disabled, pending or exhausted reply needs a search.
  const history=[start,notice('done'),answer('prior duplicate response'),end('completed'),
    start,notice('cancelled'),end('aborted'),
    {type:'agent/inbox/spliced',data:{target:'next-turn',start:0,inserted:[notice('queued').data]}},
    start,notice('in-progress')]
  for (const id of ['exhausted','exhausted','exhausted','retry','retry'])
    history.unshift(start,notice(id),end('error'))
  const scanned=[],staged=[],sent=[]
  const replies=['done','cancelled','queued','in-progress','exhausted','duplicate','retry','fresh']
    .map(turnId=>({turnId,text:{toString(){scanned.push(turnId);return turnId}}}))
  db.upsert('recovery',{adapterId:'zcode',providerSessionId:'provider-secret'})
  const registry=new Registry([{descriptor:{id:'zcode'},recoverBackgroundTurns:async()=>replies,
    stageRecoveredBackgroundTurn:(_,turn)=>staged.push(turn.turnId)}],{},{sessionStore:db})
  let notify
  const stop=installBackgroundTurnDelivery(registry,{
    subscribe({onEvent}){notify=onEvent;return ()=>{}},ensure:async id=>id,
    enqueueExternalTurn(turn){sent.push(turn.turnId);return true}
  })
  try {
    notify({id:'recovery',snapshotEvents:()=>history})
    await new Promise(setImmediate)
    assert.deepEqual(scanned,['duplicate','retry','fresh'])
    assert.deepEqual(staged,['retry','fresh'])
    assert.deepEqual(sent,staged)
  } finally {stop();await registry.dispose()}
  console.log('Incremental cursor, invalidation, fallback, failure retry and cache limits passed')
  return checked
}
