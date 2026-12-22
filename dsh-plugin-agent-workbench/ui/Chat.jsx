import React, {useEffect,useLayoutEffect,useRef,useState} from 'react'
import { ArrowUp, Square, ShieldAlert, ChevronDown, Folder, FilePlus2, Copy, Check } from 'lucide-react'
import { Logo, Btn } from './common.jsx'

// No generated HTML, remote images or executable links from an agent.
function Reply({text}){
  return text.split(/(\x60\x60\x60[^\n]*\n[\s\S]*?\x60\x60\x60)/g).map((s,i)=>i%2
    ? <pre key={i}>{s.slice(s.indexOf('\n')+1,-3)}</pre>
    : <span key={i}>{s.split(/(\*\*[^*\n]+\*\*|\x60[^\x60\n]+\x60)/g).map((v,j)=>j%2 ?
      v.startsWith('*') ? <strong key={j}>{v.slice(2,-2)}</strong> : <code key={j}>{v.slice(1,-1)}</code> : v)}</span>)
}

// Large tool outputs are common. Defer their DOM text node until expanded
// and drop it when collapsed. Keep the summary usable without the full body.
function Tool({text}) {
  const [open,setOpen]=useState(false)
  return <details className="wb-tool" onToggle={e=>setOpen(e.currentTarget.open)}>
    <summary><ChevronDown size={13}/>{text.slice(0,96).split('\n',1)[0]}</summary>
    {open && <pre>{text}</pre>}
  </details>
}

// A PTY update or a streamed token refreshes the board. Reuse completed
// messages even when the host sends a fresh JSON object for each item.
const Message=React.memo(function Message({type,text,agentId,agentName,notify}){
  const [copied,setCopied]=useState(false)
  if (type==='tool') return <Tool text={text}/>
  if (type!=='text') return <div className={'wb-post '+type}>{text}</div>
  return <div className="wb-answer">
    <header><Logo agent={agentId} size={16}/>{agentName}
      <Btn title="复制回复" onClick={async()=>{
        try {await navigator.clipboard.writeText(text);setCopied(true);setTimeout(()=>setCopied(false),1400)}
        catch {notify('无法复制，可以手动选择文本。')}
      }}>{copied?<Check size={14}/>:<Copy size={14}/>}</Btn>
    </header>
    <div className="wb-post"><Reply text={text}/></div>
  </div>
})

export function Chat({tab,project,agent,detail,act,drafts,notify,attach}) {
  const [draft,setDraft]=useState(drafts.current[tab.id]||'')
  const [sending,setSending]=useState(false)
  const locked=useRef(false)
  const body=useRef()
  const pinned=useRef(true)
  const lastScroll=useRef(0)
  // Keep recent messages cheap to mount. Reveal the retained history when
  // scrolling up or explicitly requested, anchored on the same text.
  const [expanded,setExpanded]=useState(false)
  const anchor=useRef(null)
  const items=detail?.items||[]
  const first=expanded?0:Math.max(0,items.length-48)
  function showHistory(){
    const el=body.current
    if(!first||!el||anchor.current!==null)return
    pinned.current=false
    anchor.current=el.scrollHeight-el.scrollTop
    setExpanded(true)
  }
  const input=useRef()
  const busy=['running','approval','cancelling'].includes(tab.status)
  function change(value){setDraft(value);drafts.current[tab.id]=value}
  useLayoutEffect(()=>{
    if(!detail)return
    const el=body.current
    if(anchor.current!==null){
      lastScroll.current=Math.max(0,el.scrollHeight-anchor.current)
      anchor.current=null
    }
    el.scrollTop=pinned.current?el.scrollHeight:lastScroll.current
  },[detail,expanded])
  useEffect(()=>{
    input.current.style.height='auto'
    input.current.style.height=Math.min(160,input.current.scrollHeight)+'px'
  },[draft])
  async function submit(){
    if(busy||locked.current||!draft.trim())return
    pinned.current=true
    locked.current=true
    setSending(true)
    try {
      if(await act('send',{id:tab.id,text:draft}) && drafts.current[tab.id]===draft)change('')
    }finally{setSending(false);locked.current=false}
  }
  const ask=detail?.approvals?.[0]
  return <>
    <div className="wb-feed" ref={body} onScroll={e=>{
      if (!detail)return
      const el=e.currentTarget
      lastScroll.current=el.scrollTop
      pinned.current=el.scrollHeight-el.clientHeight-el.scrollTop < 64
      if(!pinned.current)showHistory()
    }}>
      {detail?.truncated && <small>这里只显示最近的对话。</small>}
      {first>0 && <button className="wb-quiet" onClick={showHistory}>显示较早的 {first} 条消息</button>}
      {!detail && tab.hasHistory && <span className="wb-pulse">正在读取会话…</span>}
      {!detail?.items?.length && !tab.hasHistory && <div className="wb-center">
        <Logo agent={agent.id} size={23}/>
        <h3>开始与 {agent.name} 聊天</h3>
        <p>让它检查代码、解释输出或修改项目文件。</p>
      </div>}
      {items.slice(first).map(({type,text},i)=><Message key={i+first} type={type} text={text} agentId={agent.id} agentName={agent.name} notify={notify}/>)}
      {busy && !ask && <span className="wb-pulse">{tab.status==='cancelling'?'正在停止':'正在处理'}…</span>}
    </div>
    {ask && <div className="wb-ask">
      <strong><ShieldAlert size={15}/> {agent.name} 请求授权</strong>
      <pre>{ask.text}</pre>
      <footer>{[false,true].map(allow=><button className={allow?'wb-solid':'wb-quiet'} key={String(allow)}
        onClick={()=>act('respond',{id:tab.id,requestId:ask.id,allow})}>{allow?'允许一次':'拒绝'}</button>)}</footer>
    </div>}
    <div className="wb-compose">
      <textarea aria-label={'发送给 '+agent.name} placeholder={'给 '+agent.name+' 发送消息…'} value={draft}
        disabled={sending} ref={input} maxLength={100000} rows={2}
        onChange={e=>change(e.target.value)}
        onKeyDown={e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.nativeEvent.isComposing&&e.keyCode!==229) {e.preventDefault();submit()}}}/>
      <footer>
        <Btn title="引用项目中的文件路径" onClick={async()=>{
          const file=await attach()
          if(file && input.current) {change(input.current.value+' @'+JSON.stringify(file)+' ');input.current.focus()}
        }}><FilePlus2 size={16}/></Btn>
        <span className="wb-crop" title={tab.model || '沿用助手自身的模型设置'}>{tab.model||'默认模型'}{tab.effort?' · '+tab.effort:''}{tab.fast?' · 快速':''}</span>
        <div className="wb-space"/>
        {busy?<Btn title="停止回复" disabled={tab.status==='cancelling'} onClick={()=>act('cancel',{id:tab.id})}><Square size={15} fill="currentColor"/></Btn>
          :<button className="wb-send" aria-label="发送" disabled={!draft.trim()||sending||!agent.chat} onClick={submit}><ArrowUp size={17}/></button>}
      </footer>
    </div>
    <div className="wb-inline wb-context">
      <Folder size={13}/><span className="wb-crop" title={project.path}>{project.name}</span>
      <div className="wb-space"/>
      <Logo agent={agent.id} size={13}/><span className="wb-crop" title="使用本机助手的账号和工具">{agent.name}{tab.profileName && tab.profileName!=='系统默认' ? ' · '+tab.profileName : ''}</span>
    </div>
  </>
}
