import {randomUUID} from 'node:crypto'
import {join,isAbsolute} from 'node:path'
import {lstatSync,mkdirSync,readFileSync,renameSync,writeFileSync,rmdirSync,unlinkSync} from 'node:fs'
import {primaryModels} from './model-primary.mjs'
import {probePrimary} from './account-primary.mjs'
import {probeAcp} from './account-acp.mjs'

const providers=new Set(['codex','claude','gemini','opencode','codebuddy','workbuddy'])
const roots=new Map([['codex','CODEX_HOME'],['claude','CLAUDE_CONFIG_DIR']])
const system={id:'system',name:'系统默认'}
const keyPattern=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const validName=name=>typeof name==='string' && name.length>0 && name.length<=28 &&
  /^[\p{L}\p{N} _().-]+$/u.test(name) && name===name.trim() && name!==system.name
const fingerprint=entry=>JSON.stringify([entry.command,entry.args,!!entry.chat,entry.env?.[roots.get(entry.id)]])
const invalid=()=>{throw new Error('账户配置无效，请检查本机账户目录。')}
const failure=()=>({state:'error',detail:'未能核实登录状态，请稍后重新检测。'})
const validId=(key)=>typeof key==='string' && keyPattern.test(key)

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
    if(data.version!==1||!Array.isArray(data.profiles)||data.profiles.length>16||
        !data.active||typeof data.active!=='object')invalid()
    const seen=new Set()
    for(const p of data.profiles){
      if(!roots.has(p.agent)||!validName(p.name)||!validId(p.id)||seen.has(p.id))invalid()
      seen.add(p.id)
    }
    for(const [agent,id] of Object.entries(data.active)){
      if(!roots.has(agent)||!(id==='system'||data.profiles.some(p=>p.agent===agent&&p.id===id)))invalid()
    }
    return data
  }catch(e){
    if(e.code==='ENOENT')return {version:1,profiles:[],active:{}}
    invalid()
  }
}

// Only quote trusted catalog paths and fixed arguments. Never put credentials
// or a user-supplied account name on the command line.
export function loginInstruction(entry,windows=process.platform==='win32'){
  const {id,command,args=[],env}=entry
  const hint={
    codex:'在终端运行命令，按 Codex 指引完成登录，再刷新此页。',
    claude:'在终端运行命令，按 Claude Code 指引登录，再刷新此页。',
    gemini:'在终端启动 Gemini CLI，输入 /auth 完成登录。',
    opencode:'按 OpenCode 提示选择服务商并授权。',
    codebuddy:'在终端启动 CodeBuddy，输入 /login 完成登录。',
    workbuddy:'请在 WorkBuddy 桌面端完成登录。'
  }[id]
  if(id==='workbuddy')return {hint,command:'',shell:''}
  const flags={codex:['login'],claude:['auth','login'],opencode:['auth','login']}[id]||[]
  const variable=roots.get(id)
  const home=variable&&env[variable]
  if(home&&!isAbsolute(home))invalid()
  const quote=str=>{
    if(typeof str!=='string'||/[\x00-\x1f\x7f\u2018\u2019\u2028\u2029]/.test(str))invalid()
    return "'"+str.replaceAll("'",windows?"''":"'\\''")+"'"
  }
  const cmd=[command,...args,...flags].map(quote).join(' ')
  let line=cmd
  if(windows){
    line='& '+cmd
    if(variable){
      const v='$env:'+variable
      line='& { $saved = '+v+'; try { '+v+' = '+(home?quote(home):'$null')+'; '+line+' } finally { '+v+' = $saved } }'
    }
  }else if(variable)line='env '+(home?variable+'='+quote(home):'-u '+variable)+' '+cmd
  return {command:line,hint,shell:windows?'PowerShell':'终端'}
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
    this.query=probe||((entry,opts)=>roots.has(entry.id)?probePrimary(entry,opts):probeAcp(entry,opts))
  }
  active(agent){return roots.has(agent)?this.data.active[agent]??'system':'system'}
  profiles(agent){
    return [system,...this.data.profiles.filter(p=>p.agent===agent).map(({id,name})=>({id,name}))]
  }
  list(entries){
    return {providers:entries.filter(e=>providers.has(e.id)).map(e=>({
      id:e.id,name:e.name,installed:!!e.command,available:!!(e.chat&&e.command),
      multiple:roots.has(e.id),active:this.active(e.id),profiles:this.profiles(e.id)
    }))}
  }
  profile(agent,id){
    const row=this.profiles(agent).find(p=>p.id===id)
    if(!row)invalid()
    return row
  }
  bind(entry,id){
    if(id==='system')return entry
    this.profile(entry.id,id)
    const path=join(this.dir,'account-'+id)
    privateDir(path)
    return {...entry,env:{...entry.env,[roots.get(entry.id)]:path}}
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
    if(!roots.has(agent))invalid()
    if(!validName(name))throw new Error('名称限 1 至 28 个字，请使用文字、数字、空格或常用连接符。')
    if(this.profiles(agent).length>=9)throw new Error('每个助手最多添加 8 个独立账户。')
    if(this.profiles(agent).some(p=>p.name===name))throw new Error('这个名称已存在。')
    const id=randomUUID(),path=join(this.dir,'account-'+id)
    try{mkdirSync(path,{mode:0o700})}catch{invalid()}
    try{
      privateDir(path)
      this.persist({...this.data,profiles:[...this.data.profiles,{id,agent,name}]})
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
    if(!roots.has(agent)||this.active(agent)!==profile)invalid()
    const entry=this.bind(original,profile)
    const result=await this.probe(entry,profile)
    if(this.closed||this.active(agent)!==profile||result.state!=='connected')invalid()
    const key=agent+'/'+profile
    const signature=JSON.stringify([fingerprint(entry),workspace])
    const previous=this.catalogs.get(key)
    if(previous?.signature===signature)return previous.task
    previous?.controller.abort()
    const controller=new AbortController()
    const {signal}=controller
    const record={controller,signature}
    this.catalogs.set(key,record)
    const timer=setTimeout(()=>controller.abort(),10000)
    record.task=this.serialize(key,()=>{
      if(signal.aborted||this.active(agent)!==profile)return null
      return this.readModels(entry,{cwd:this.dir,workspace,signal})
    }).then(value=>{
      if(!value||signal.aborted||this.active(agent)!==profile)throw new Error('暂时无法读取 CLI 模型')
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
    if(!force && cached && Date.now()-cached.result.checkedAt<60000 &&
        cached.signature===signature && (!usage||cached.usage))return cached.result
    if(force)this.cache.delete(key)
    const previous=this.pending.get(key)
    if(previous){
      if(!force && previous.signature===signature && (!usage||previous.usage))return previous.task
      previous.controller.abort()
    }
    const controller=new AbortController()
    const {signal}=controller
    const record={controller,usage,signature}
    const run=async()=>{
      if(signal.aborted)return failure()
      if(!entry.command||!entry.chat){
        const unsupported=agent==='workbuddy' || !!entry.command
        return {state:unsupported?'unsupported':'missing',detail:entry.reason||'未发现可用的 CLI。'}
      }
      return this.query(entry,{cwd:this.dir,signal,usage})
    }
    const timer=setTimeout(()=>controller.abort(),12000)
    const cancelled=new Promise(resolve=>signal.addEventListener('abort',()=>resolve(failure()),{once:true}))
    this.pending.set(key,record)
    const drain=this.serialize(key,run)
    record.task=Promise.race([drain,cancelled]).then(value=>{
      const result={...(value||failure()),checkedAt:Date.now()}
      if(this.pending.get(key)===record&&!signal.aborted){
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
    if(!providers.has(agent)||!original)invalid()
    if(method==='accountAdd')return this.add(agent,p.name)
    this.profile(agent,profile)
    const entry=this.bind(original,profile)
    if(method==='accountLogin'){
      if(!entry.command||!entry.chat)throw new Error('请先安装可用的 CLI。')
      return loginInstruction(entry)
    }
    if(method==='accountProbe')return this.probe(entry,profile,{force:p.force===true,usage:p.usage===true})
    if(method==='accountSelect'&&roots.has(agent)){
      if(profile!=='system'){
        const checked=this.cache.get(agent+'/'+profile)
        if(this.pending.has(agent+'/'+profile)||checked?.result.state!=='connected'||!entry.chat||!entry.command||checked.signature!==fingerprint(entry)||
            Date.now()-checked.result.checkedAt>120000)throw new Error('请先登录并刷新，确认账户已连接。')
      }
      this.persist({...this.data,active:{...this.data.active,[agent]:profile}})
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
          new Promise(resolve=>{timeout=setTimeout(resolve,3500)})])
      }finally{clearTimeout(timeout)}
    }
  }
}
