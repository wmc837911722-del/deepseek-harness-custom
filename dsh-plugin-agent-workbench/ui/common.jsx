import React, {useEffect, useRef} from 'react'
import { TerminalSquare, X } from 'lucide-react'
import codex from './brands/codex.png'
import claude from './brands/claude-code.png'
import gemini from './brands/gemini-cli.png'
import opencode from './brands/opencode-light.svg'
import opencodeDark from './brands/opencode-dark.svg'
import codebuddy from './brands/codebuddy.svg'
import workbuddy from './brands/workbuddy.svg'

const logos={codex,claude,gemini,opencode,codebuddy,workbuddy}
let FishLogo
export function setHarnessLogo(component){FishLogo=component}
export function ProviderLogo({provider,agent=provider?.id,size=18}){
  // Keep the product-specific CLI marks when the upstream icon represents
  // its parent brand. Ask the plugin for every additional adapter.
  if(Object.hasOwn(logos,agent))return <Logo agent={agent} size={size}/>
  const Icon=provider?.Icon
  return Icon?<span className="wb-logo" aria-hidden="true">
    <Icon id={provider.adapterId} name={provider.name} size={size}/>
  </span>:<Logo agent={agent} size={size}/>
}
export function Logo({agent,size=18}){
  let content
  if(agent==='dsh'&&FishLogo)content=<FishLogo size={size}/>
  else if(agent==='shell')content=<TerminalSquare size={size}/>
  else if(Object.hasOwn(logos,agent)){
    const props={width:size,height:size,alt:'',draggable:false}
    content=<><img src={logos[agent]} {...props}/>
      {agent==='opencode' && <img src={opencodeDark} {...props}/>}
    </>
  }else return null
  return <span className={'wb-logo wb-'+agent} aria-hidden="true">{content}</span>
}
export function Btn({title,children,selected=false,...rest}){
  return <button className={'wb-icon'+(selected?' chosen':'')} title={title} aria-label={title} {...rest}>{children}</button>
}
export const statusLabel = {idle:'就绪',running:'运行中',approval:'等待确认',error:'异常',stopped:'已停止',cancelling:'停止中'}
export function Dot({status}){
  return <i className={'wb-dot '+status} title={statusLabel[status]}/>
}
export function Dialog({title,children,close}){
  const ref=useRef()
  useEffect(()=>{
    const d=ref.current
    d.showModal()
    return ()=>d.close()
  },[])
  return <dialog ref={ref} role="dialog" aria-modal="true" aria-label={title} className="wb-dialog" onCancel={e=>{e.preventDefault();close()}}>
    <header><strong>{title}</strong><Btn title="关闭对话框" onClick={close}><X size={17}/></Btn></header>
    {children}
  </dialog>
}
export function grip(value,onChange,reverse=false){
  return event=>{
    const node=event.currentTarget
    const start=event.clientX
    node.setPointerCapture(event.pointerId)
    node.onpointermove=e=>onChange(value+(e.clientX-start)*(reverse?-1:1))
    node.onlostpointercapture=()=>{node.onpointermove=null;node.onlostpointercapture=null}
  }
}
