import React, { useLayoutEffect, useRef } from 'react'
import { paint, enqueue } from './replay.js'
import { Play } from 'lucide-react'

export function Terminal({tab, detail, rpc, act, notify}){
  const target = useRef(null)
  const stream = useRef()
  const live = !!tab.active
  const id = tab.id
  const gen = detail?.generation
  useLayoutEffect(()=>{
    if (!target.current || gen == null) return
    // Synchronous local initializers keep the first frame and input ordered.
    const {Terminal:XTerm}=require('@xterm/xterm')
    const {FitAddon}=require('@xterm/addon-fit')
    const term = new XTerm({fontSize:13,fontFamily:'"SF Mono", Menlo, "Cascadia Mono", Consolas, monospace',scrollback:4500,
      allowProposedApi:false,disableStdin:!live, cursorBlink:live, theme:{
        background:'#13171e', foreground:'#e4e9f3', cursor:'#9cb9ff',
        selectionBackground:'#364b6d',black:'#182030',brightBlack:'#8795a8',blue:'#81a9ff'
      }})
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(target.current)
    const current = {term, offset:null}
    stream.current = current
    current.ready=()=>{
      if(!live || stream.current!==current || current.focused)return
      term.options.disableStdin=false
      term.focus()
      current.focused=true
    }
    function queue(method,params){
      enqueue(gen,()=>rpc(method,{id,generation:gen,...params}),e=>notify(e.message))
    }
    const input = term.onData(data=>{if(live&&!current.replaying) queue('write',{data})})
    const sized = term.onResize(({cols,rows})=>{if(live)queue('resize',{cols,rows})})
    const resize = new ResizeObserver(()=>{if (target.current?.clientWidth>50) fit.fit()})
    resize.observe(target.current)
    fit.fit()
    return ()=>{stream.current=null;resize.disconnect();sized.dispose();input.dispose();term.dispose()}
  },[id,gen,live,rpc])
  useLayoutEffect(()=>{
    const cur=stream.current
    if(!cur || !detail)return
    if(detail.content)paint(cur,detail)
    if(!cur.replaying)cur.ready()
  },[detail,live])
  return <div className="wb-pty">
    <div className="wb-tty" ref={target}/>
    {!live && <button className="wb-solid" onClick={()=>act('start',{id})}><Play size={14}/> {tab.canResume?'继续原生会话':'启动终端'}</button>}
  </div>
}
