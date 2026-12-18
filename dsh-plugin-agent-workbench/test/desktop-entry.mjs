import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'
import React, { act, createElement } from 'react'

const {outputFiles}=await build({entryPoints:['ui/client.jsx'],outdir:'dist',bundle:true,write:false,
  loader:{'.svg':'dataurl','.png':'dataurl'},
  format:'cjs',platform:'browser',external:['react','react-dom']})
const run=Function('module','exports','require',outputFiles.find(f=>f.path.endsWith('.js')).text)

function loadOverlay(layout){
  const module={exports:{}}
  run(module,module.exports,createRequire(import.meta.url))
  const slots={}
  module.exports.plugin('',()=>null).apply({
    get:name=>name==='layout'?layout:null,
    slots:{entries:()=>[],subscribe:()=>()=>{},getVersion:()=>0,inject:(_,cb)=>cb(),register:({name},component)=>{slots[name]=component}}
  })
  return slots['shell.overlay']
}

async function checkEntry(t,{url='dsh-app://app/',desktop=true,previous,active=null}){
  const {window}=new JSDOM('<div id="root"></div>',{url})
  // jsdom treats the desktop's custom URL scheme as an opaque origin.
  const values=new Map([['dsh.wb.default',previous]])
  const localStorage={getItem:key=>values.get(key)??null,setItem:(key,v)=>values.set(key,v)}
  Object.defineProperty(window,'localStorage',{value:localStorage})
  window.dshDesktop=desktop?{protocolVersion:1}:undefined
  window.HTMLCanvasElement.prototype.getContext=()=>null
  Object.assign(globalThis,{window,self:window,document:window.document,location:window.location,
    localStorage,dshDesktop:window.dshDesktop,HTMLElement:window.HTMLElement,IS_REACT_ACT_ENVIRONMENT:true})
  const {createRoot}=await import('react-dom/client')
  const root=createRoot(document.getElementById('root'))
  t.after(()=>{act(()=>root.unmount());window.close()})
  t.mock.timers.enable({apis:['setTimeout']})

  const calls=[]
  const layout={
    panelInfo:{subscribe:()=>()=>{},getSnapshot:()=>({activePanelId:active})},
    selectPanel:id=>{calls.push(id);active=id}
  }
  let firstPaint
  function Frame({overlay}){
    // Layout effects run child-first. Observe selection before any passive effects.
    React.useLayoutEffect(()=>{firstPaint??=calls.slice()},[])
    return createElement(overlay)
  }
  const mount=overlay=>act(()=>root.render(createElement(React.StrictMode,null,createElement(Frame,{overlay}))))
  const overlay=loadOverlay(layout)
  mount(overlay)
  assert.deepEqual(firstPaint,[],'first layout pass must leave the native view alone')
  act(()=>t.mock.timers.tick(1000))
  assert.deepEqual(calls,[],'no delayed navigation')
  for(const next of [overlay,loadOverlay(layout)]){
    act(()=>root.render(null))
    active=null // The user returned to the native view.
    mount(next)
    act(()=>t.mock.timers.tick(1000))
    assert.deepEqual(calls,[],'remount or plugin reload must respect navigation')
  }
}

for(const previous of [undefined,'bots','native','agent-workbench']){
  test('desktop keeps native startup, previous = '+(previous??'unset'),
    t=>checkEntry(t,{previous}))
}
for(const [reason,options] of Object.entries({
  web:{url:'http://localhost:9900/',desktop:false},
  path:{url:'dsh-app://app/session/42'},
  query:{url:'dsh-app://app/?view=plugins'},
  session:{url:'dsh-app://app/?session=42'},
  fragment:{url:'dsh-app://app/#session/42'},
  selected:{active:'bots'}
})){
  test('desktop entry preserves host navigation for '+reason,t=>checkEntry(t,options))
}
