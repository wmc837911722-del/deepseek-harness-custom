import { runtimePolicy, limits } from './engines/runtime.mjs'
import { requirePrivateDirectory } from './windows/setup/home.mjs'
import { isWindowsProject } from './project/windows.mjs'
import { Accounts } from './engines/accounts.mjs'
import { rustCall } from './rust-core.mjs'
import { serialize, deserialize } from 'node:v8'
import zlib from 'node:zlib'
import { randomUUID } from 'node:crypto'
import { basename, join, isAbsolute } from 'node:path'
import { readFileSync, writeFileSync, renameSync, mkdirSync, statSync, realpathSync, chmodSync } from 'node:fs'

const policy = (op, args) => rustCall('workbench.session.' + op, args)
const board = (op, args) => rustCall('workbench.board.' + op, args)
const requireValue = (ok, message) => { if (!ok) throw new Error(message) }
const capabilities = entry => entry && ({
  name:entry.name, installed:!!entry.command, chat:entry.chat, terminal:entry.terminal,
})

// Large, inactive transcripts are cold after restore or a successful close.
// Keep a lossless private memory snapshot instead of reopening session files
// after the Windows ACL check. Never serialize handles or active streams.
const cold = new WeakMap()
// Older embedded Node builds may not include Zstandard. The codec is
// process-local and never changes the session files on disk.
const zstd = !!(zlib.zstdCompressSync && zlib.zstdDecompressSync)
const unpack = zstd ? zlib.zstdDecompressSync : zlib.inflateRawSync

// Batch restores otherwise keep many temporary backing stores until GC.
// Only discard private, fully consumed buffers, never a shared pool or view.
function discardScratch(data) {
  if (data.byteOffset || data.byteLength <= Buffer.poolSize || data.buffer.byteLength > data.byteLength + 1) return
  try { data.buffer.transfer?.(0) } catch { /* Some runtimes disallow detachment. */ }
}

function cool(s, raw) {
  if (s.runtime || s.size < 32768 || !s.items.length) return
  try {
    const input = raw ?? serialize(s.items)
    const bytes = zstd
      ? zlib.zstdCompressSync(input, { params: { [zlib.constants.ZSTD_c_compressionLevel]: 1 } })
      : zlib.deflateRawSync(input, { level: 1 })
    const size = input.length
    if (!raw) discardScratch(input)
    if (bytes.byteLength >= s.size) return
    // zlib may return a small view of its full output chunk.
    cold.set(s, { bytes: Uint8Array.from(bytes), json: !!raw, size })
    s.items = []
  } catch { /* Compression is optional. Keep the original data intact. */ }
}

function transcript(s) {
  const saved = cold.get(s)
  if (!saved) return s.items
  // A spare byte avoids an extra output chunk when the result fits exactly.
  const data = unpack(saved.bytes, { chunkSize: Math.min(saved.size + 1, 1024 * 1024), maxOutputLength: saved.size })
  // Items originate from JSON or text events and contain no binary views.
  const items = saved.json ? JSON.parse(data).items : deserialize(data)
  discardScratch(data)
  return items
}

// Keep process handles and transcript buffers out of state transitions.
function metadata(s) {
  if (!s) return null
  const { runtime, drain, approvals, items, tail, ...fields } = s
  return { ...fields, active:!!runtime, connected:runtime?.connected, hasHistory:!!items.length || cold.has(s), approvals:[...approvals.keys()] }
}

function rootAt(path) {
  requireValue(policy('root', path) && isAbsolute(path), '请选择本机目录')
  const windows = process.platform === 'win32'
  if (windows) requireValue(isWindowsProject(path), '请选择本机盘符下的项目目录，不支持根目录、设备或网络路径')
  const root = windows ? realpathSync.native(path) : realpathSync(path)
  if (windows) requireValue(isWindowsProject(root), '仅支持本机项目目录')
  const stat = statSync(root, {bigint:windows})
  requireValue(stat.isDirectory() && root !== '/', '请选择项目目录')
  return { path: root, key: stat.dev + ':' + stat.ino }
}

function read(file, fallback, snapshot) {
  try {
    const data = readFileSync(file)
    if (snapshot) snapshot.data = data
    return JSON.parse(data)
  } catch (error) {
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
  const delta = policy('note', { type, text:String(data), last:s.items.at(-1)?.type,
    lengths:s.items.map(item => item.text.length), size:s.size })
  if (delta.merge) s.items.at(-1).text += delta.body
  else s.items.push({ type, text:delta.body })
  s.size = delta.size
  if (delta.remove) {
    s.items.splice(0, delta.remove)
    s.truncated = true
  }
}

function applyTransition(s, action) {
  Object.assign(s, action.patch)
  if (action.note) note(s, ...action.note)
  if (action.clear) s.approvals.clear()
  if (action.remove !== undefined) s.approvals.delete(action.remove)
  if (action.approval) s.approvals.set(action.approval.id, action.approval)
  if (action.disconnect) {
    s.generation = randomUUID()
    s.runtime = null
  }
  if (action.append) s.tail = (s.tail + action.append).slice(-action.limit)
}

export class Workbench {
  #members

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
  }

  // The account indicator starts before the workbench is opened. No saved
  // transcript can be a live session or prove a provider is connected.
  restoreBoard() {
    if (this.projects) return
    // The account scan may have run long before the first history read.
    requirePrivateDirectory(this.dir, true)
    const tabs = new Map()
    const saved = board('index', read(this.index, {version:1, projects:[], sessions:[]}))
    const projects = saved.projects.map(p => p.id)
    for (const id of saved.sessions) {
      const snapshot = {}
      const t = read(this.file(id), null, snapshot)
      const plan=runtimePolicy('restore',{id,projects,row:t && {
        id:t.id,projectId:t.projectId,agent:t.agent,profile:t.profile,mode:t.mode,interrupted:t.interrupted,
        itemSizes:Array.isArray(t.items) ? t.items.map(item=>typeof item?.text==='string'?item.text.length:null) : t.items,
      }})
      if (!plan) continue
      const s = this.make(t)
      if (plan.interrupted) note(s,'status',plan.interrupted)
      // Open chats use V8 snapshots for fast views without parsing JSON again.
      // Reuse file bytes only for unchanged closed tabs with bounded metadata.
      const unchanged = !plan.interrupted && s.items === t.items
      cool(s, s.open !== true && unchanged && snapshot.data.length <= 4 * s.size ? snapshot.data : null)
      discardScratch(snapshot.data)
      tabs.set(id, s)
    }
    // Publish only when every file has been read. Never save a partial board.
    this.tabs = tabs
    this.projects = saved.projects
  }

  make({id = randomUUID(), projectId, agent, profile = 'system', mode, title, model, acpLabel, effort, fast, readOnly, native, open = true,
    updated = Date.now(), items = [], truncated = false}) {
    return {id, projectId, agent, profile, mode, title, model, acpLabel, effort, fast, readOnly, native, open, updated, items, truncated,
      size:items.reduce((n,m) => n + m.text.length,0), rev:0, approvals:new Map(),
      status:runtimePolicy('idle',mode), tail:'', end:0, generation:randomUUID()}
  }
  file(id) { return join(this.dir, id + '.json') }
  saveBoard() {
    atomic(this.index, {version:1, projects:this.projects, sessions:[...this.tabs.keys()]})
  }
  save(s) {
    const {id,projectId,agent,profile,mode,title,model,acpLabel,effort,fast,readOnly,native,open,truncated,updated} = s
    const items = transcript(s)
    atomic(this.file(id), {id,projectId,agent,profile,mode,title,model,acpLabel,effort,fast,readOnly,native,open,items,truncated,updated,
      interrupted:policy('interrupted',s.status)})
  }
  change(s, persist=false) {
    s.rev++
    s.updated = Date.now()
    this.serial++
    if (persist) {
      try { this.save(s); s.saveError = false; cool(s) }
      catch { s.saveError = true }
    }
  }
  project(id) {
    const p = this.projects.find(v => v.id === id)
    requireValue(p, '项目不存在')
    const current = rootAt(p.path)
    board('same', { project:p, current })
    return p
  }
  snapshot({instance, serial, views = []}) {
    const reset = instance !== this.instance
    const out = {serial:this.serial, instance:this.instance, details:{}}
    if (reset || serial !== this.serial) {
      const agents = this.agents.map(({id,name,terminal,chat,reason}) => ({id,name,terminal,chat,reason}))
      const input = { projects:this.projects, agents, accounts:this.accounts.data,
        tabs:[...this.tabs.values()].map(metadata) }
      // Repeated full syncs may request different views of the same board.
      // Match every policy input, including account changes between revisions.
      const key = JSON.stringify(input)
      if (this.#members?.key === key) {
        Object.assign(out, JSON.parse(this.#members.result))
      } else {
        const members = board('members', input)
        const result = key.length <= 65536 ? JSON.stringify(members) : null
        this.#members = result && result.length <= 65536 ? { key, result } : null
        Object.assign(out, members)
      }
    }
    for (const view of views.slice(0,limits.maxViews)) {
      const s = this.tabs.get(view.id)
      if (!s) continue
      const delta = board('view', { view, session:metadata(s), reset, length:s.tail.length })
      if (!delta) continue
      const { skip, ...details } = delta
      out.details[s.id] = skip === undefined
        ? { ...details, items:transcript(s), approvals:[...s.approvals.values()] }
        : { ...details, chunk:s.tail.slice(skip) }
    }
    return out
  }
  release(s) {
    const old = s.runtime
    applyTransition(s, policy('release', s.mode))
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
    const plan = policy('start', { session:metadata(s), params:{cols:params.cols, rows:params.rows},
      entry:capabilities(entry), occupied:[...this.tabs.values()].filter(t=>t.runtime || t.releasing).length })
    const generation = s.generation = randomUUID()
    const emit = event => {
      if (s.generation !== generation || this.closed) return
      this.receive(s,event)
    }
    const {command,args,env} = this.accounts.bind(entry,s.profile)
    applyTransition(s, plan)
    const options = {command,args,env,cwd,emit,...plan.options}
    if (plan.mode === 'chat') {
      s.runtime = this.createChat(options)
    } else {
      try {
        const rt = this.createTerminal(options)
        if (s.generation === generation) s.runtime = rt
        else rt.dispose()
      } catch (e) {
        applyTransition(s, policy('failed', { mode: s.mode }))
        this.change(s,true)
        throw e
      }
    }
  }
  receive(s, event) {
    const action = policy('receive', { session:metadata(s), event })
    if (!action) return
    applyTransition(s, action)
    this.change(s, action.persist)
  }

  liveSessions(agent,profile){
    const ids = policy('live', { agent, profile, tabs:[...this.tabs.values()].map(metadata) })
    return ids.map(id=>this.tabs.get(id))
  }
  liveAccount(agent,profile){
    return this.liveSessions(agent,profile).length>0
  }
  acpCatalog(agent,profile,root){
    // Never create a session to populate the picker or reuse a different
    // project's options. Prefer the latest verified conversation here.
    const live=this.liveSessions(agent,profile)
    const id=board('source',{projects:this.projects,root,live:live.map(metadata)})
    const source=this.tabs.get(id)
    return policy('catalog',source?.runtime.models?.())
  }
  async modelList({agent,profile,path}){
    const entry=this.agents.find(a=>a.id===agent)
    const primary=policy('modelList',{entry:capabilities(entry),agent,profile,active:this.accounts.active(agent)})
    const root=rootAt(path)
    if(primary){
      const value=await this.accounts.models(entry,profile,root.path)
      const now=rootAt(path)
      runtimePolicy('confirmModels',{closed:this.closed,root,current:now,active:this.accounts.active(agent),profile})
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
      if (method==='accountProbe') return board('probe', {
        result, live:this.liveAccount(p.agent,p.profile), now:Date.now()
      })
      return result
    }
    if (method === 'scan') {
      const agents = await this.discoverAgents()
      if (!this.closed) { this.agents = agents; this.serial++ }
      return true
    }
    this.restoreBoard()
    if (method === 'modelList') return this.modelList(p)
    if (method === 'sync') return this.snapshot(p)
    if (method === 'inspect') return this.inspectProject(this.project(p.projectId).path,{action:p.action,path:p.path})
    if (method === 'addProject') {
      const root = rootAt(p.path)
      const {id,project} = board('add',{root,projects:this.projects,name:basename(root.path),id:randomUUID()})
      if (!project) return id
      this.projects.push(project)
      try { this.saveBoard() } catch (e) { this.projects.pop(); throw e }
      this.serial++
      return id
    }
    if (method === 'forget') {
      const prev = this.projects
      const {projects,remove} = board('forget', {projects:prev,projectId:p.projectId,
        tabs:[...this.tabs.values()].map(({id,projectId,open})=>({id,projectId,open}))})
      this.projects = projects
      try { this.saveBoard() } catch (e) { this.projects = prev; throw e }
      for (const id of remove) this.tabs.delete(id)
      this.serial++
      return true
    }
    if (method === 'open') {
      const project=this.project(p.projectId)
      const a = this.agents.find(t=>t.id === p.agent)
      const profile=this.accounts.active(p.agent)
      const source=policy('open',{params:p,entry:capabilities(a),profile})
      let catalog
      if(source==='session')catalog=this.acpCatalog(p.agent,profile,project)
      if(source==='primary'){
        catalog=await this.modelList({agent:p.agent,profile,path:project.path})
        requireValue(!this.closed&&this.project(p.projectId)===project,'工作区已更改。')
      }
      const s=this.make(policy('draft',{params:p,profile,name:a.name,catalog,prepared:this.prepared.size}))
      if(p.prepare===true){
        // No tab, child process or session file until the client has
        // rechecked its draft, current account, permissions and navigation.
        const timer=setTimeout(()=>this.prepared.delete(s.id),limits.preparedMs)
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
      const project=this.project(s.projectId)
      policy('prepared',{session:metadata(s),text:p.text,active:this.accounts.active(s.agent),live,
        catalog:live?this.acpCatalog(s.agent,s.profile,project):undefined})
      // Chat construction validates capacity and the local account. The
      // adapter starts its process only on send, after the tab is saved.
      this.start(s,p)
      try { this.attach(s) } catch (e) { await this.release(s); throw e }
    }
    const s = this.tabs.get(p.id)
    const entry = this.agents.find(a=>a.id===s?.agent)
    const action = policy('command', { method, params:p, session:metadata(s), entry:capabilities(entry) })
    if (action.project) this.project(s.projectId)
    // A view is a temporary projection. Only a new action can edit or append
    // to the transcript. Reconstitute it before launching a synchronous driver.
    if (cold.has(s)) {
      s.items = transcript(s)
      cold.delete(s)
    }
    if (action.release) await this.release(s)
    if (action.start) this.start(s,p)
    applyTransition(s,action)
    switch (action.invoke) {
      case 'send':
        try { s.runtime.send(p.text) }
        catch (e) {
          await this.release(s)
          applyTransition(s, policy('failed', { mode: s.mode, message: e.message }))
          this.change(s, true)
          throw e
        }
        break
      case 'cancel': s.runtime.cancel(); break
      case 'respond': s.runtime.respond(p.requestId,p.allow); break
      case 'write': s.runtime.write(p.data); return true
      case 'resize': s.runtime.resize(p.cols,p.rows); return true
    }
    this.change(s,true)
    return method==='restore' ? s.id : true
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
