import React from 'react'
import { setHarnessLogo } from './common.jsx'
import { withCatalog } from './catalog.js'
import { accountStore } from './account-store.js'
import { registerAccounts } from './Accounts.jsx'
import { createChoice } from './AssistantChoice.jsx'

const key = 'agent-workbench'

export async function rpc(method, params={}) {
  const response = await fetch('/__dsh_agent_workbench', {
    method:'POST', credentials:'same-origin', cache:'no-store',
    headers:{'content-type':'application/json', 'x-dsh-workbench':'1'},
    body:JSON.stringify({method,params}), signal:AbortSignal.timeout(18000)
  })
  const body = await response.json()
  if (!response.ok) throw new Error(body.error || '工作台连接中断')
  return body.value
}

class Boundary extends React.Component {
  state = {}
  static getDerivedStateFromError(error) { return {error:error.message || '工作台视图加载失败'} }
  render(){
    return this.state.error
      ? <div style={{padding:60}}>{this.state.error} <button onClick={this.props.exit}>返回 Harness</button></div>
      : this.props.children
  }
}

// A native dialog in the top layer escapes inherited inertness. Unmount it
// while Harness is presenting its own sign-in surface.
function hostBlocked(){
  return document.getElementById('root')?.hasAttribute('inert') ?? false
}
function observeHost(resume){
  const root=document.getElementById('root')
  if(!root)return ()=>{}
  const observer=new window.MutationObserver(resume)
  observer.observe(root,{attributeFilter:['inert']})
  return ()=>observer.disconnect()
}

// esbuild turns this literal require into a local, one-time initializer.
// A native conversation or the account settings never needs the panel.
function Panel(props){
  const {Workbench}=require('./Workbench.jsx')
  return <Workbench {...props}/>
}

export function plugin(css,Menu,FishLogo,styles={}) {
  setHarnessLogo(FishLogo)
  return {inject:['slots'],apply(ctx) {
    const service = name => ctx.get?.(name)
    const leave = (target=null) => service('layout').selectPanel(target)
    const picker = () => {
      const desktop = globalThis.__DSH_DIRECTORY_PICKER__
      if (desktop?.pick) return desktop.pick()
      return service('uiWorkspace')?.pickDirectory?.() ?? null
    }
    const draftStore = {current:{}}
    // Only use workspace paths resolved by the local Harness. A menu can
    // outlive a rename, permission change, or workspace removal.
    function workspaces(){
      if(service('remote')?.$host?.isLoopback!==true)return []
      const snapshot=service('workspaces')?.list?.getSnapshot()
      if(snapshot?.phase!=='ready')return []
      const access=service('remoteAccess')
      return snapshot.items.filter(w=>w.state!=='error' && w.path &&
        access?.source('workspace',w.workspaceId,'session/create')?.getSnapshot()===true)
    }
    const available=target=>workspaces().find(w=>w.workspaceId===target.workspaceId && w.path===target.path)
    function resolve(target,sessionId){
      const workspace=available(target)
      return workspace?.sessionIds?.includes(sessionId)?workspace:undefined
    }
    const requests={
      pending:null,
      subscribe(handler){
        requests.handler=handler
        if(requests.pending){
          const pending=requests.pending
          requests.pending=null
          handler(pending)
        }
        return ()=>{if(requests.handler===handler)requests.handler=null}
      }
    }
    function show(request){
      if(hostBlocked())return
      leave(key)
      if(requests.handler)requests.handler(request)
      else requests.pending=request||null
    }
    const accounts=withCatalog(accountStore({rpc,observeHost,
      allowed:()=>!hostBlocked()&&service('remote')?.$host?.isLoopback===true}),ctx.slots)
    const {Choice}=createChoice({ctx,
      accounts,
      Menu,rpc,resolve,showSessions:show,blocked:hostBlocked,
      // Read the current signal if exposed. Starting a navigation ourselves
      // would cancel the user's pending workspace selection.
      navigation:()=>service('layout')?.navigation?.signal,
      titleOf:workspace=>workspace.title==='default-workspace'
        ? service('locale')?.bind('conversation')('workspace.defaultName')||'默认工作区'
        : workspace.title
    })
    function Main(){
      if(React.useSyncExternalStore(observeHost,hostBlocked))return null
      return <Boundary exit={()=>leave()}>
        <Panel styles={styles} exit={()=>leave()} draftStore={draftStore} rpc={rpc} picker={picker} requests={requests} workspaces={workspaces}
          resolveWorkspace={available}/>
      </Boundary>
    }
    // Host services can arrive in any order and be reloaded independently.
    ctx.inject?.(['contextMenus'],scope=>{
      const menus=scope.get('contextMenus')
      scope.effect(()=>menus.register({
        id:'agent-workbench.newSession',target:'workspace',order:150,
        resolve:target=>{
          if(!available(target))return []
          return [{id:'new',label:'在此使用编程助手',run:()=>{
            const workspace=available(target)
            if(workspace)show({workspace})
          }}]
        }
      }),'workbench: workspace menu')
    })
    function Styles(){return <style>{css}</style>}
    const register = (name, props, component) =>
      ctx.slots.inject(name,()=>ctx.slots.register({name,...props},component))
    registerAccounts({ctx,store:accounts,register})
    register('main',{key},Main)
    register('conversation.hero.options',{id:key,order:-10},Choice)
    register('shell.overlay',{id:key},Styles)
  }}
}
