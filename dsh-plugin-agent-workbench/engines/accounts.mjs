import { runtimePolicy, limits } from './runtime.mjs'
import {randomUUID} from 'node:crypto'
import {join,isAbsolute} from 'node:path'
import {lstatSync,mkdirSync,readFileSync,renameSync,writeFileSync,rmdirSync,unlinkSync} from 'node:fs'
import {primaryModels} from './model-primary.mjs'
import {probePrimary} from './account-primary.mjs'
import {probeAcp} from './account-acp.mjs'

import {rustCall} from '../rust-core.mjs'
const policy=(op,args)=>rustCall('workbench.accounts.'+op,args)
const rootFor=agent=>policy('root',agent)
const fingerprint=entry=>JSON.stringify([entry.command,entry.args,!!entry.chat,entry.env?.[rootFor(entry.id)]])
const invalid=()=>{throw new Error('账户配置无效，请检查本机账户目录。')}
const failure=()=>policy('probeFailed')

function privateDir(path){
  try{
    const st=lstatSync(path)
    if(!st.isDirectory()||st.isSymbolicLink())invalid()
    if(process.platform!=='win32' && (st.uid!==process.getuid()||(st.mode&0o077)))invalid()
  }catch{invalid()}
}
function load(file){
  try{
    const st=lstatSync(file)
    if(!st.isFile()||st.size>32768)invalid()
    const data=JSON.parse(readFileSync(file,'utf8'))
    return policy('validate',data)
  }catch(e){
    if(e.code==='ENOENT')return {version:1,profiles:[],active:{}}
    invalid()
  }
}

// Only quote trusted catalog paths and fixed arguments. Never put credentials
// or a user-supplied account name on the command line.
export function loginInstruction(entry,windows=process.platform==='win32'){
  const {id,command,args=[],env}=entry
  const variable=rootFor(id)
  const home=variable&&env[variable]
  if(home&&!isAbsolute(home))invalid()
  return policy('login',{id,command,args,home,windows})
}

export class Accounts{
  constructor(dir,probe,readModels=primaryModels){
    this.dir=dir
    this.file=join(dir,'accounts.json')
    this.data=load(this.file)
    this.cache=new Map()
    this.pending=new Map()
    this.draining=new Map()
    this.catalogs=new Map()
    this.readModels=readModels
    this.query=probe||((entry,opts)=>rootFor(entry.id)?probePrimary(entry,opts):probeAcp(entry,opts))
  }
  active(agent){return policy('active',{data:this.data,agent})}
  profiles(agent){return policy('profiles',{data:this.data,agent})}
  list(entries){
    return policy('list',{data:this.data,entries:entries.map(({id,name,command,chat})=>({id,name,installed:!!command,chat}))})
  }
  profile(agent,id){return policy('profile',{data:this.data,agent,id})}
  bind(entry,id){
    if(id==='system')return entry
    this.profile(entry.id,id)
    const path=join(this.dir,'account-'+id)
    privateDir(path)
    return {...entry,env:{...entry.env,[rootFor(entry.id)]:path}}
  }
  persist(data){
    const tmp=this.file+'.'+randomUUID()
    let created=false
    try{
      writeFileSync(tmp,JSON.stringify(data),{flag:'wx',mode:0o600})
      created=true
      renameSync(tmp,this.file)
    }catch{
      if(created)try{unlinkSync(tmp)}catch{}
      throw new Error('无法保存账户设置，原选择已保留。')
    }
    this.data=data
  }
  add(agent,name){
    const id=randomUUID(),path=join(this.dir,'account-'+id)
    const data=policy('add',{data:this.data,id,agent,name})
    try{mkdirSync(path,{mode:0o700})}catch{invalid()}
    try{
      privateDir(path)
      this.persist(data)
    }catch(e){
      // Only an empty directory made by this operation can be removed.
      try{rmdirSync(path)}catch{}
      throw e
    }
    return id
  }
  // Probes and model reads use the same CLI identity. Cancellation can
  // precede process exit, so chain each request to the actual exit.
  serialize(key,fn){
    const prior=this.draining.get(key)
    const run=async()=>{
      if(prior)await prior
      return fn()
    }
    const drain=run().catch(()=>null).finally(()=>{
      if(this.draining.get(key)===drain)this.draining.delete(key)
    })
    this.draining.set(key,drain)
    return drain
  }
  async models(original,profile,workspace){
    const agent=original.id
    const check=(phase,fields)=>runtimePolicy('models',{agent,profile,phase,active:this.active(agent),closed:this.closed,...fields})
    check('admit')
    const entry=this.bind(original,profile)
    const result=await this.probe(entry,profile)

    const key=agent+'/'+profile
    const signature=JSON.stringify([fingerprint(entry),workspace])
    const previous=this.catalogs.get(key)
    if(check('probe',{state:result.state,signature,previous:previous?.signature}))return previous.task
    previous?.controller.abort()
    const controller=new AbortController()
    const {signal}=controller
    const record={controller,signature}
    this.catalogs.set(key,record)
    const timer=setTimeout(()=>controller.abort(),limits.modelsMs)
    record.task=this.serialize(key,()=>{
      if(!check('run',{aborted:signal.aborted}))return null
      return this.readModels(entry,{cwd:this.dir,workspace,signal})
    }).then(value=>{
      check('accept',{result:!!value,aborted:signal.aborted})
      return value
    }).finally(()=>{
      clearTimeout(timer)
      if(this.catalogs.get(key)===record)this.catalogs.delete(key)
    })
    return record.task
  }
  async probe(entry,profile,{force=false,usage=false}={}){
    const agent=entry.id
    const key=agent+'/'+profile
    const signature=fingerprint(entry)
    const cached=this.cache.get(key)
    const previous=this.pending.get(key)
    const reuse=policy('reuse',{signature,force,usage,now:Date.now(),cached,
      previous:previous&&{signature:previous.signature,usage:previous.usage}})
    if(reuse==='cached')return cached.result
    if(reuse==='previous')return previous.task
    if(force)this.cache.delete(key)
    previous?.controller.abort()
    const controller=new AbortController()
    const {signal}=controller
    const record={controller,usage,signature}
    // The same budget covers queueing, the probe and process shutdown.
    const deadline=performance.now()+limits.probeMs
    const run=async()=>{
      if(signal.aborted)return failure()
      const unavailable=policy('unavailable',{agent,installed:!!entry.command,chat:entry.chat,reason:entry.reason})
      if(unavailable)return unavailable
      return this.query(entry,{cwd:this.dir,signal,usage,deadline})
    }
    const timer=setTimeout(()=>controller.abort(),limits.probeMs)
    const cancelled=new Promise(resolve=>signal.addEventListener('abort',()=>resolve(failure()),{once:true}))
    this.pending.set(key,record)
    const drain=this.serialize(key,run)
    record.task=Promise.race([drain,cancelled]).then(value=>{
      const result={...(value||failure()),checkedAt:Date.now()}
      if(policy('cacheProbe',{current:this.pending.get(key)===record,cancelled:signal.aborted,closed:this.closed})){
        this.cache.set(key,{result,usage,signature})
      }
      return result
    }).finally(()=>{
      clearTimeout(timer)
      if(this.pending.get(key)===record)this.pending.delete(key)
    })
    return record.task
  }
  async call(method,p,entries){
    if(method==='accountList')return this.list(entries)
    const {agent,profile}=p
    const original=entries.find(e=>e.id===agent)
    if(!original)invalid()
    if(method==='accountAdd')return this.add(agent,p.name)
    this.profile(agent,profile)
    const entry=this.bind(original,profile)
    if(method==='accountLogin'){
      policy('loginReady',{installed:!!entry.command,chat:entry.chat})
      return loginInstruction(entry)
    }
    if(method==='accountProbe')return this.probe(entry,profile,{force:p.force===true,usage:p.usage===true})
    if(method==='accountSelect'){
      const key=agent+'/'+profile
      this.persist(policy('select',{data:this.data,agent,profile,pending:this.pending.has(key),
        checked:this.cache.get(key),available:!!(entry.command&&entry.chat),signature:fingerprint(entry),now:Date.now()}))
      return true
    }
    invalid()
  }
  async dispose(){
    this.closed=true
    for(const item of this.catalogs.values())item.controller.abort()
    this.catalogs.clear()
    for(const item of this.pending.values())item.controller.abort()
    this.pending.clear()
    this.cache.clear()
    if(this.draining.size){
      let timeout
      try{
        await Promise.race([Promise.allSettled([...this.draining.values()]),
          new Promise(resolve=>{timeout=setTimeout(resolve,limits.accountDrainMs)})])
      }finally{clearTimeout(timeout)}
    }
  }
}
