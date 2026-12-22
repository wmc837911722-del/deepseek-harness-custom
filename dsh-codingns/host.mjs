// Host boundary for the pinned Codingns4DSH build. Keep event payloads,
// callback identities and file handles outside WebAssembly.
import { rustCall } from './rust-core.mjs'
export const decide = (op,args) => rustCall('codingns.' + op,args)
const approval = (op,args) => decide('approval.' + op,args) ?? undefined
export const nativeApprovalModes = agent => approval('modes',{agent})
export const isNativeApprovalMode = (agent,mode) => approval('valid',{agent,mode})
export const resolveNativeApprovalMode = (agent,mode) => approval('resolve',{agent,mode})
export const isUnattendedFullAccessPermission = permission => approval('full',{permission})
export const deriveChildNativeApprovalMode = (agent,permission) => approval('child',{agent,permission})
export const deriveDshPermissionPreset = permission => approval('preset',{permission})
export function resolveNativeApprovalPermission({adapterId:agent,nativeApprovalMode:mode,origin},permission) {
  return approval('effective',{agent,mode,origin,permission})
}

export async function resolveNativeSubagentModel(sessions, requested, effortId) {
  const controller = sessions.controller
  if (typeof controller?.modelCatalog !== 'function')
    throw new Error('DELEGATE_DSH_ROUTE_UNAVAILABLE: 无法读取 DSH 原生模型目录，已停止委派以避免继承外部 Agent 路由。')
  const catalog = await controller.modelCatalog()
  const groups = catalog?.groups?.map(({id,models}) => ({
    id,models:models?.map(({id,reasoning}) => ({id,efforts:reasoning?.efforts?.map(e=>e.id)}))
  }))
  const route=catalog?.default
  return decide('nativeModel',{groups,requested,effortId,default:route && {
    provider:route.provider,model:route.model,reasoningEffort:route.reasoningEffort
  }})
}

export function collapseMagpieQuotaWindows(entries,withName) {
  const input=entries.map(({pool,family,usedPercent,remainingPercent,window})=>({
    pool,family,usedPercent,remainingPercent,name:window.name,reset:Date.parse(window.resetsAt)
  }))
  return decide('quota',input).map(([index,name])=>{
    const {window}=entries[index]
    return name===null || window.name===name ? window : withName(window,name)
  })
}

const source = s => s && ({kind:s.kind,providerSessionId:s.providerSessionId,externalTurnId:s.externalTurnId})
export function readExternalTurn(messages) {
  return decide('delivery.read',messages.map(m=>({role:m?.role,source:source(m?.source)}))) ?? undefined
}

// Cache one bounded projection per delivery service.
// The cursor contains ordinals only. Never retain native events, text, IDs,
// permissions, owners or returned collections. Even on a hit, re-project the
// mutable log and rebuild the identity table and texts from the current input.
function project(events) {
  const texts=[], keys=[null], edits=[], codes=[]
  const external = s => {
    if (s?.kind!=='codingns-external-turn') return false
    keys.push(JSON.stringify([s.providerSessionId,s.externalTurnId]))
    return true
  }
  for (const e of events) {
    const d=e?.data
    switch(e?.type) {
      case 'turn/start': codes.push('S'); break
      case 'turn/end':
        codes.push(d?.reason?.kind==='completed' ? 'C'
          : d?.reason?.kind==='aborted' && d.reason.reason?.kind==='user' ? 'A' : 'E')
        break
      case 'agent/inbox/spliced':
        if (d?.target==='next-turn' || d?.target==='next-step') {
          edits.push([d.target,Number.isInteger(d.start) ? d.start : null,
            Number.isInteger(d.removedCount) ? d.removedCount : null,
            (d.inserted??[]).map(m=>external(m?.source))])
          codes.push('I')
        }
        break
      case 'user/message':
        if (external(d?.source)) {
          const provider=d.source.providerSessionId
          codes.push(typeof provider==='string' && provider.length ? 'U' : 'u')
        }
        break
      case 'assistant/message': {
        let text=''
        for (const p of d?.message?.content??[]) if (p.type==='text') text+=p.text??''
        if(text) { texts.push(text); codes.push('R') }
        break
      }
    }
  }
  return {texts,keys,edits,tape:codes.join('')}
}

// Keep splice offsets and insertion masks in the prefix equality check. A
// correction, truncation or reorder invalidates the cursor. All IDs are
// resolved by occurrence, so changed IDs with identical codes also work.
export function createTurnSync(call=decide) {
  let saved,timer
  const clear=()=>{
    saved=undefined
    clearTimeout(timer)
    timer=undefined
  }
  const scan=(events,owner=events)=>{
    const {texts,keys,edits,tape}=project(events)
    const editsKey=edits.map(e=>JSON.stringify(e))
    const prev=saved && saved.owner.deref()===owner && tape.startsWith(saved.tape)
      && saved.editsKey.every((s,i)=>s===editsKey[i]) ? saved : undefined
    let state=prev
    if (!prev || tape.length!==prev.tape.length) {
      const result=call('delivery.sync',{
        cursor:prev?.cursor, tape:tape.slice(prev?.tape.length??0),
        edits:edits.slice(prev?.editsKey.length??0)
      })
      if(result.cursor.ordinal!==keys.length-1) throw Error('Inconsistent CodingNS recovery cursor')
      state={...result}
      if(prev) {
        for(const k of ['attempts','delivered','suppressed']) state[k]=prev[k].concat(result[k])
      }
      clear()
      if(tape.length<=16384 && editsKey.reduce((n,s)=>n+s.length,0)<=16384
          && owner && typeof owner==='object') {
        saved={...state,tape,editsKey,owner:new WeakRef(owner)}
        timer=setTimeout(clear,45000)
        timer.unref?.()
      }
    }
    const attempts=new Map()
    for(const id of state.attempts) {
      const key=keys[id]
      attempts.set(key,(attempts.get(key)??0)+1)
    }
    const identities=indices=>new Set(indices.map(id=>keys[id]))
    return {delivered:identities(state.delivered),pending:identities(state.pending),
      suppressed:identities(state.suppressed),attempts,texts}
  }
  scan.clear=clear
  return scan
}
export const externalTurnSyncState=createTurnSync()
