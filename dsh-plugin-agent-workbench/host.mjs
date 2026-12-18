import { requirePrivateDirectory } from './windows/setup/home.mjs'
import { isWindowsProject } from './project/windows.mjs'
import { Accounts } from './engines/accounts.mjs'
import { validModel,validEffort } from './engines/model.mjs'
import { randomUUID } from 'node:crypto'
import { basename, join, isAbsolute } from 'node:path'
import { readFileSync, writeFileSync, renameSync, mkdirSync, statSync, realpathSync, chmodSync } from 'node:fs'

const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i
const requireValue = (ok, message) => { if (!ok) throw new Error(message) }
const text = (s, max) => typeof s === 'string' && s.length <= max && s.trim() && !s.includes('\x00')
const live = new Set(['running', 'approval', 'cancelling'])
const available = (a, mode) => a?.command && (mode === 'chat' ? a.chat : mode === 'terminal' && a.terminal)
const canResume = s => ['codex', 'claude'].includes(s.agent) && uuid.test(s.native || '')

function rootAt(path) {
  requireValue(text(path, 4096) && isAbsolute(path), '请选择本机目录')
  const windows = process.platform === 'win32'
  if (windows) requireValue(isWindowsProject(path), '请选择本机盘符下的项目目录，不支持根目录、设备或网络路径')
  const root = windows ? realpathSync.native(path) : realpathSync(path)
  if (windows) requireValue(isWindowsProject(root), '仅支持本机项目目录')
  const stat = statSync(root, {bigint:windows})
  requireValue(stat.isDirectory() && root !== '/', '请选择项目目录')
  return { path: root, key: stat.dev + ':' + stat.ino }
}

function read(file, fallback) {
  try { return JSON.parse(readFileSync(file, 'utf8')) }
  catch (error) {
    if (error.code === 'ENOENT') return fallback
    throw new Error('无法读取工作台数据，已保留原文件。')
  }
}

function atomic(file, value) {
  const tmp = file + '.' + randomUUID()
  writeFileSync(tmp, JSON.stringify(value), { flag: 'wx', mode: 0o600 })
  renameSync(tmp, file)
}

function note(s, type, data) {
  const last = s.items.at(-1)
  const body = String(data).slice(-128000)
  if (last?.type === type && type === 'text' && last.text.length + body.length <= 128000) last.text += body
  else s.items.push({ type, text: body })
  s.size += body.length
  while (s.items.length > 300 || s.size > 256000) {
    s.size -= s.items.shift().text.length
    s.truncated = true
  }
}

export class Workbench {
  constructor({dir, discoverAgents, createChat, createTerminal, inspectProject, probeAccount, readModels}) {
    Object.assign(this, {dir, createChat, createTerminal, inspectProject, discoverAgents})
    this.serial = 0
    this.instance = randomUUID()
    this.tabs = new Map()
    this.prepared = new Map()
    this.agents = []
    this.closed = false
    this.index = join(dir, 'index.json')
    mkdirSync(dir, {recursive:true, mode:0o700})
    // Windows inherits ACLs from the per-user Harness profile. POSIX mode
    // bits are not a Windows security boundary.
    if (process.platform !== 'win32') chmodSync(dir, 0o700)
    else requirePrivateDirectory(dir,true)
    this.accounts = new Accounts(dir,probeAccount,readModels)
    const saved = read(this.index, {version:1, projects:[], sessions:[]})
    requireValue(saved.version === 1, '工作台数据版本不匹配')
    this.projects = saved.projects
    for (const id of saved.sessions) {
      if (!uuid.test(id)) continue
      const t = read(this.file(id), null)
      if (!t || t.id !== id || !this.projects.some(p => p.id === t.projectId)) continue
      const s = this.make(t)
      if (t.interrupted) note(s, 'status', '上次运行已中断，未自动重试。')
      this.tabs.set(id, s)
    }
  }

  make({id = randomUUID(), projectId, agent, profile = 'system', mode, title, model, acpLabel, effort, fast, readOnly, native, open = true,
    updated = Date.now(), items = [], truncated = false}) {
    return {id, projectId, agent, profile, mode, title, model, acpLabel, effort, fast, readOnly, native, open, updated, items, truncated,
      size:items.reduce((n,m) => n + m.text.length,0), rev:0, approvals:new Map(),
      status:mode === 'chat' ? 'idle' : 'stopped', tail:'', end:0, generation:randomUUID()}
  }
  file(id) { return join(this.dir, id + '.json') }
  saveBoard() {
    atomic(this.index, {version:1, projects:this.projects, sessions:[...this.tabs.keys()]})
  }
  save(s) {
    const {id,projectId,agent,profile,mode,title,model,acpLabel,effort,fast,readOnly,native,open,items,truncated,updated} = s
    atomic(this.file(id), {id,projectId,agent,profile,mode,title,model,acpLabel,effort,fast,readOnly,native,open,items,truncated,updated,
      interrupted:live.has(s.status)})
  }
  change(s, persist=false) {
    s.rev++
    s.updated = Date.now()
    this.serial++
    if (persist) {
      try { this.save(s); s.saveError = false }
      catch { s.saveError = true }
    }
  }
  project(id) {
    const p = this.projects.find(v => v.id === id)
    requireValue(p, '项目不存在')
    const current = rootAt(p.path)
    requireValue(p.path === current.path && current.key === p.key, '项目路径已变更，请重新选择目录')
    return p
  }
  snapshot({instance, serial, views = []}) {
    const reset = instance !== this.instance
    const out = {serial:this.serial, instance:this.instance, details:{}}
    if (reset || serial !== this.serial) {
      out.projects = this.projects.map(({id,name,path}) => ({id,name,path}))
      out.agents = this.agents.map(({id,name,terminal,chat,reason}) => ({id,name,terminal,chat,reason}))
      out.tabs = [...this.tabs.values()].map(s => {
        const {id,projectId,agent,mode,title,model,open,status,updated,rev,saveError} = s
        const profileName = this.accounts.profiles(agent).find(item=>item.id===s.profile)?.name
        return {profileName,id,projectId,agent,mode,title,model:s.acpLabel||model,effort:s.effort,fast:s.fast,open,status,updated,rev,saveError,canResume:canResume(s),
          hasHistory:!!s.items.length, active:!!s.runtime}
      })
    }
    for (const view of views.slice(0,4)) {
      const s = this.tabs.get(view.id)
      if (!s?.open || (!reset && view.rev === s.rev)) continue
      if (s.mode === 'chat') {
        out.details[s.id] = {rev:s.rev,items:s.items,truncated:s.truncated,approvals:[...s.approvals.values()]}
      } else {
        const offset = reset || view.generation !== s.generation ? 0 : view.end || 0
        const skip = Math.max(0, offset - (s.end - s.tail.length))
        out.details[s.id] = {rev:s.rev,generation:s.generation,end:s.end,chunk:s.tail.slice(skip),lost:offset<s.end-s.tail.length}
      }
    }
    return out
  }
  release(s) {
    const old = s.runtime
    s.generation = randomUUID()
    s.runtime = null
    s.verified = false
    s.approvals.clear()
    s.status = s.mode === 'terminal' ? 'stopped' : 'idle'
    s.releasing = true
    const pending = Promise.resolve().then(()=>old?.dispose()).finally(()=>{
      s.releasing = false
      s.drain = null
    })
    s.drain = pending
    return pending
  }
  start(s, params) {
    const cwd = this.project(s.projectId).path
    const entry = this.agents.find(a => a.id === s.agent)
    requireValue(available(entry,s.mode), '当前助手不支持该模式或尚未安装，请重新检测。')
    requireValue(!s.runtime, '此会话已经启动')
    requireValue([...this.tabs.values()].filter(t=>t.runtime || t.releasing).length < 24, '请先关闭一部分运行中的会话')
    const generation = s.generation = randomUUID()
    const emit = event => {
      if (s.generation !== generation || this.closed) return
      this.receive(s,event)
    }
    const {command,args,env} = this.accounts.bind(entry,s.profile)
    s.verified = false
    requireValue(!s.readOnly||s.mode==='chat'&&s.agent==='codex','只读会话不能在终端中打开。')
    const options = {command,args,env,cwd,agent:s.agent,model:s.model,fromCatalog:!!s.acpLabel,
      effort:s.effort,fast:s.fast,readOnly:s.readOnly,emit,resumeId:s.native}
    if (s.mode === 'chat') {
      s.runtime = this.createChat(options)
    } else {
      s.tail = ''
      s.end = 0
      s.status = 'running'
      try {
        const rt = this.createTerminal({...options, cols:params.cols || 96, rows:params.rows || 28})
        if (s.generation === generation) s.runtime = rt
        else rt.dispose()
      } catch (e) {
        s.status = 'error'
        this.change(s,true)
        throw e
      }
    }
  }
  receive(s, e) {
    if (s.mode === 'terminal') {
      let data = e.text || ''
      if (e.type === 'exit') {
        s.generation = randomUUID()
        s.runtime = null
        s.status = e.code === 0 ? 'stopped' : 'error'
        data = '\r\n[进程已退出 ' + e.code + ']\r\n'
      }
      s.tail = (s.tail + data).slice(-256000)
      s.end += data.length
      this.change(s, e.type === 'exit')
      return
    }
    switch (e.type) {
      case 'session': s.native = e.id; break
      case 'approval':
        if (s.status === 'cancelling') return
        s.approvals.set(e.id, {id:e.id, text:String(e.text).slice(0,10000)})
        s.status = 'approval'
        break
      case 'revoked':
        s.approvals.delete(e.id)
        if (!s.approvals.size && s.status === 'approval') s.status = 'running'
        break
      case 'done':
        s.approvals.clear()
        s.verified = !s.failed && s.status!=='cancelling' && s.sawReply===true
        s.status = s.failed ? 'error' : 'idle'
        break
      case 'error': s.verified = false; s.failed = true; note(s,'error',e.text); break
      case 'text':
        if(e.text?.trim())s.sawReply=true
        note(s,e.type,e.text); break
      case 'status': case 'tool': note(s,e.type,e.text); break
      default: return
    }
    if (!live.has(s.status) && s.runtime?.connected === false) {
      s.runtime = null
      s.generation = randomUUID()
    }
    this.change(s, e.type === 'done' || e.type === 'session')
  }

  liveSessions(agent,profile){
    if(!['opencode','gemini','codebuddy','workbuddy'].includes(agent))return []
    return [...this.tabs.values()].filter(s=>s.agent===agent && s.profile===profile &&
      s.mode==='chat' && s.open && s.verified && s.runtime?.connected===true)
  }
  liveAccount(agent,profile){
    return this.liveSessions(agent,profile).length>0
  }
  acpCatalog(agent,profile,root){
    // Never create a session to populate the picker or reuse a different
    // project's options. Prefer the latest verified conversation here.
    const live=this.liveSessions(agent,profile)
    requireValue(live.length,'助手已断开')
    const project=this.projects.find(p=>p.path===root.path && p.key===root.key)
    const source=live.filter(s=>s.projectId===project?.id).sort((a,b)=>b.updated-a.updated)[0]
    const catalog=source?.runtime.models?.()
    if(!catalog)return {current:'',models:[]}
    // A different live session proves support, not an opt-in to additional
    // usage in this new draft. Never mutate the source session's settings.
    return {...catalog,models:catalog.models.map(row=>row.fast===true?{...row,fast:false}:row)}
  }
  async modelList({agent,profile,path}){
    const entry=this.agents.find(a=>a.id===agent)
    requireValue(available(entry,'chat') && this.accounts.active(agent)===profile,'助手或账户已更改')
    const root=rootAt(path)
    if(agent==='codex'||agent==='claude'){
      const value=await this.accounts.models(entry,profile,root.path)
      const now=rootAt(path)
      requireValue(!this.closed && root.path===now.path && root.key===now.key &&
        this.accounts.active(agent)===profile,'工作区或账户已更改')
      return value
    }
    return this.acpCatalog(agent,profile,root)
  }
  attach(s){
    this.tabs.set(s.id,s)
    try { this.save(s); this.saveBoard() } catch (e) { this.tabs.delete(s.id); throw e }
    this.change(s)
    return s.id
  }
  async call(method, p = {}) {
    requireValue(!this.closed, '工作台已关闭')
    if (method === 'accountList') await this.call('scan')
    if (['accountList','accountProbe','accountAdd','accountSelect','accountLogin'].includes(method)) {
      requireValue(!this.closed,'工作台已关闭')
      const result=await this.accounts.call(method,p,this.agents)
      // A successful response on a still-connected ACP session is stronger
      // evidence than a version check. A saved transcript is never evidence.
      if (method==='accountProbe' && result.state==='unknown' && this.liveAccount(p.agent,p.profile)){
        return {state:'connected',viaSession:true,detail:'当前 CLI 会话已成功回复。',checkedAt:Date.now()}
      }
      return result
    }
    if (method === 'scan') {
      const agents = await this.discoverAgents()
      if (!this.closed) { this.agents = agents; this.serial++ }
      return true
    }
    if (method === 'modelList') return this.modelList(p)
    if (method === 'sync') return this.snapshot(p)
    if (method === 'inspect') return this.inspectProject(this.project(p.projectId).path,{action:p.action,path:p.path})
    if (method === 'addProject') {
      const root = rootAt(p.path)
      const existing = this.projects.find(x => x.path === root.path)
      if (existing) {
        requireValue(existing.key === root.key, '原目录已被替换，请先移除旧项目')
        return existing.id
      }
      const id = randomUUID()
      this.projects.push({...root, name:basename(root.path), id})
      try { this.saveBoard() } catch (e) { this.projects.pop(); throw e }
      this.serial++
      return id
    }
    if (method === 'forget') {
      const project = this.projects.find(x=>x.id === p.projectId)
      requireValue(project && ![...this.tabs.values()].some(t=>t.projectId === project.id && t.open), '请先关闭这个项目的所有会话')
      const prev = this.projects
      this.projects = prev.filter(t=>t !== project)
      try { this.saveBoard() } catch (e) { this.projects = prev; throw e }
      for (const [id,s] of this.tabs) if(s.projectId === p.projectId) this.tabs.delete(id)
      this.serial++
      return true
    }
    if (method === 'open') {
      const project=this.project(p.projectId)
      const a = this.agents.find(t=>t.id === p.agent)
      requireValue(available(a,p.mode), '该助手尚未就绪')
      requireValue(!p.model || (p.mode === 'chat' && validModel(p.model)), '模型名称无效')
      const profile=this.accounts.active(p.agent)
      requireValue(p.profile===undefined||p.profile===profile,'助手账户已更改，请重新选择。')
      requireValue(p.readOnly===undefined||p.readOnly===false||
        (p.readOnly===true&&p.mode==='chat'&&p.agent==='codex'),'无法确认该助手的只读权限。')
      requireValue(p.effort===undefined||p.model&&validEffort(p.effort),'推理等级无效')
      requireValue(p.fast===undefined||(typeof p.fast==='boolean'&&p.model&&
        (p.viaSession===true||['codex','claude'].includes(p.agent)&&!p.viaSession)),
        '该助手无法使用快速模式。')
      let acpLabel,catalog
      if(p.viaSession)catalog=this.acpCatalog(p.agent,profile,project)
      else if(p.fast!==undefined||p.effort!==undefined||p.fromPicker&&p.model){
        requireValue(['codex','claude'].includes(p.agent),'请先连接助手')
        catalog=await this.modelList({agent:p.agent,profile,path:project.path})
        requireValue(!this.closed&&this.project(p.projectId)===project,'工作区已更改。')
      }
      if(catalog&&p.model){
        const row=catalog.models.find(m=>m.id===p.model)
        requireValue(row,'助手模型已变更，请刷新模型后重新选择。')
        if(p.fast!==undefined)requireValue(typeof row.fast==='boolean'||(p.agent==='codex'&&row.fast===null),'该模型的快速模式已不可用，请重新选择。')
        if(p.viaSession)acpLabel=row.label
        if(p.effort!==undefined)requireValue(row.reasoning?.efforts.some(e=>e.id===p.effort),'该模型不支持所选推理等级。')
      }
      const s = this.make({projectId:p.projectId,agent:p.agent,profile,mode:p.mode,model:p.model || '',
        effort:p.effort,fast:p.fast,readOnly:p.readOnly,acpLabel,title:a.name})
      if(p.prepare===true){
        requireValue(p.mode==='chat'&&this.prepared.size<24,'请稍后重试。')
        // No tab, child process or session file until the client has
        // rechecked its draft, current account, permissions and navigation.
        const timer=setTimeout(()=>this.prepared.delete(s.id),30000)
        timer.unref()
        this.prepared.set(s.id,{s,timer,live:p.viaSession===true})
        return s.id
      }
      return this.attach(s)
    }
    if(method==='send'&&this.prepared.has(p.id)){
      const {s,timer,live}=this.prepared.get(p.id)
      this.prepared.delete(p.id)
      clearTimeout(timer)
      requireValue(text(p.text,100000),'请检查消息，最多十万字符')
      const project=this.project(s.projectId)
      requireValue(this.accounts.active(s.agent)===s.profile,'助手账户已更改，请重新选择。')
      if(live){
        const current=this.acpCatalog(s.agent,s.profile,project)
        const row=current.models.find(m=>m.id===s.model)
        if(s.model)requireValue(row,'助手模型已变更。')
        if(s.fast!==undefined)requireValue(typeof row.fast==='boolean','该模型的快速模式已不可用，请重新选择。')
      }
      // Chat construction validates capacity and the local account. The
      // adapter starts its process only on send, after the tab is saved.
      this.start(s,p)
      try { this.attach(s) } catch (e) { await this.release(s); throw e }
    }
    const s = this.tabs.get(p.id)
    requireValue(s, '会话不存在')
    requireValue(!s.releasing, '正在回收上个进程，请稍后重试')
    if (method === 'restore') {
      this.project(s.projectId)
      s.open = true
      this.change(s,true)
      return s.id
    }
    requireValue(s.open, '会话已经关闭')
    switch (method) {
      case 'close':
        requireValue(!live.has(s.status) || p.confirm === true, '请确认停止此会话')
        if (live.has(s.status) && s.mode === 'chat') note(s,'status','已停止并关闭会话')
        await this.release(s)
        s.open = false
        s.tail = ''
        break
      case 'rename':
        requireValue(text(p.title,100), '请输入会话名称')
        s.title = p.title.trim()
        break
      case 'start':
        requireValue(s.mode === 'terminal', '仅支持启动终端')
        this.start(s,p)
        break
      case 'send':
        requireValue(s.mode === 'chat' && text(p.text,100000), '请检查消息，最多十万字符')
        requireValue(!live.has(s.status), '当前会话正在运行')
        this.project(s.projectId)
        if (!s.runtime) this.start(s,p)
        s.status = 'running'
        s.failed = false
        s.sawReply = false
        if (!s.items.length && s.title === this.agents.find(a=>a.id === s.agent)?.name) s.title = p.text.trim().split('\n')[0].slice(0,42)
        note(s,'user',p.text)
        try { s.runtime.send(p.text) }
        catch (e) { await this.release(s); s.status = 'error'; note(s,'error',e.message); this.change(s,true); throw e }
        break
      case 'cancel':
        if (s.mode === 'terminal') { await this.release(s); s.tail = ''; s.end = 0 }
        else if (live.has(s.status)) {
          s.approvals.clear()
          s.status = 'cancelling'
          s.runtime.cancel()
        }
        break
      case 'respond':
        requireValue(s.status === 'approval' && s.approvals.has(p.requestId) && typeof p.allow === 'boolean', '审批请求已失效')
        s.approvals.delete(p.requestId)
        if (!s.approvals.size) s.status = 'running'
        s.runtime.respond(p.requestId,p.allow)
        break
      case 'write': case 'resize':
        requireValue(s.mode === 'terminal' && s.runtime && p.generation === s.generation, '终端已断开')
        if (method === 'write') {
          requireValue(typeof p.data === 'string' && p.data.length <= 65536, '输入过长')
          s.runtime.write(p.data)
        } else s.runtime.resize(p.cols,p.rows)
        return true
      case 'switch':
        requireValue(p.mode !== s.mode && available(this.agents.find(a=>a.id === s.agent),p.mode), '助手不支持此模式')
        requireValue(!live.has(s.status) || (s.mode === 'terminal' && p.confirm === true), '请先停止运行中的任务')
        requireValue(!s.readOnly||p.mode==='chat','只读会话不能切换到终端。')
        requireValue(canResume(s) || (!s.items.length && !s.end && !s.native && s.mode === 'chat'), '无法自动接续，请新开一个标签')
        await this.release(s)
        s.mode = p.mode
        s.status = p.mode === 'chat' ? 'idle' : 'stopped'
        if (p.mode === 'chat') note(s,'status','已回到聊天。终端输出不会复制到这里。')
        break
      default: throw new Error('未知的工作台操作')
    }
    this.change(s,true)
    return true
  }
  dispose() {
    this.closed = true
    for(const {timer} of this.prepared.values())clearTimeout(timer)
    this.prepared.clear()
    const probes=this.accounts.dispose()
    const tabs=[...this.tabs.values()].map(async s=>{
      if (s.drain) return s.drain
      if (!s.runtime) return
      try { this.save(s) } finally { await this.release(s) }
    })
    return Promise.allSettled([probes,...tabs])
  }
}
