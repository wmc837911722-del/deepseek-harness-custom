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

export function externalTurnSyncState(events) {
  const texts=[], log=[]
  for (const e of events) {
    const d=e?.data, type=e?.type
    switch(type) {
      case 'turn/start': log.push({type});break
      case 'turn/end': log.push({type,outcome:d?.reason?.kind,reason:d?.reason?.reason?.kind});break
      case 'agent/inbox/spliced':
        log.push({type,target:d?.target,start:d?.start,removedCount:d?.removedCount,
          inserted:d?.inserted?.map(m=>source(m?.source))});break
      case 'user/message': log.push({type,source:source(d?.source)});break
      case 'assistant/message': {
        const text=(d?.message?.content??[]).filter(p=>p.type==='text').map(p=>p.text??'').join('')
        if(text) texts.push(text)
        log.push({type,text:!!text})
        break
      }
    }
  }
  const {delivered,pending,suppressed,attempts}=decide('delivery.sync',log)
  return {delivered:new Set(delivered),pending:new Set(pending),suppressed:new Set(suppressed),
    attempts:new Map(Object.entries(attempts)),texts}
}
