import { useEffect, useRef, useState } from 'react'

const empty = () => ({projects:[],tabs:[],agents:[],details:{}})
export function mergeFrame(old, frame, panes){
  const base = old.instance === frame.instance ? old : empty()
  const details = {...base.details}
  for (const [id, delta] of Object.entries(frame.details)) {
    if (panes && !panes.includes(id)) continue
    if (!('chunk' in delta)) { details[id] = delta; continue }
    const {chunk,...meta}=delta
    const prev = details[id]
    const reset = delta.lost || delta.generation !== prev?.generation
    const content = ((reset ? '' : prev.content) + chunk).slice(-256000)
    details[id] = {...meta, content, lost:delta.lost || (!reset && prev.lost)}
  }
  if (frame.tabs) {
    const open = new Set(frame.tabs.filter(t=>t.open).map(t=>t.id))
    for (const id of Object.keys(details)) if (!open.has(id)) delete details[id]
  }
  return {...base,...frame,details}
}

// Exactly one poll at a time. New mutations wake a pending poll without replaying writes.
export function useFeed(rpc, panes) {
  const [board,setBoard] = useState(empty)
  const [error,setError] = useState('')
  const state = useRef(board)
  const ids = useRef(panes)
  const poke = useRef(()=>{})
  const key = panes.join(',')
  useEffect(()=>{
    ids.current = [...panes]
    // Unsaved drafts live outside this cache. A returning pane requests its
    // current transcript or PTY tail from the host without a stale revision.
    const details=state.current.details
    if(Object.keys(details).some(id=>!panes.includes(id))){
      const retained=Object.fromEntries(Object.entries(details).filter(([id])=>panes.includes(id)))
      state.current={...state.current,details:retained}
      setBoard(state.current)
    }
    poke.current()
  },[key])
  useEffect(()=>{
    let alive = true, busy = false, again = false, timer, scanned=false, refreshPending
    // A mounted PTY may still need xterm to answer a cursor query while
    // minimized. Other background sessions continue entirely in the host.
    const mountedTerminal=activeOnly=>state.current.tabs.some(
      t=>t.mode==='terminal'&&(!activeOnly||t.active)&&ids.current.includes(t.id))
    const needed=()=>document.visibilityState!=='hidden'||mountedTerminal(true)
    // Minimized chat panes need neither a transcript nor its rendered tree.
    // A mounted PTY still needs its generation and cursor offsets. Use the
    // latest frame to distinguish them even during a chat/terminal switch.
    const wanted=(requested,tabs)=>document.visibilityState!=='hidden' ? requested :
      requested.filter(id=>tabs.find(t=>t.id===id)?.mode!=='chat')
    function visibility(){
      const current=state.current
      const keep=wanted(ids.current,current.tabs)
      const entries=Object.entries(current.details)
      if(entries.some(([id])=>!keep.includes(id))){
        const details=Object.fromEntries(entries.filter(([id])=>keep.includes(id)))
        state.current={...current,details}
        setBoard(state.current)
      }
      void poll()
    }
    async function poll(){
      clearTimeout(timer)
      if (!alive || (!refreshPending && !needed())) return
      if (busy) { again = true; return }
      busy = true
      let delay = 1300, refresh, failed = false
      try {
        if(!scanned){
          scanned=true
          try {await rpc('scan')} catch(e){if(alive)setError(e.message)}
          if(!alive || (!refreshPending && !needed()))return
        }
        const {instance,serial,details} = state.current
        const requested=ids.current
        const views = wanted(requested,state.current.tabs).map(id=>{
          const d = details[id]
          return {id,rev:d?.rev,end:d?.end,generation:d?.generation}
        })
        // A completed start can make the mounted PTY live while the last
        // frame still says inactive. Only a sync begun after it can tell.
        refresh = refreshPending
        refreshPending = undefined
        again = false
        const frame = await rpc('sync',{instance,serial,views})
        // Switching A -> B -> A during a request also invalidates a partial
        // delta for A. The next poll will fetch its whole current view.
        if (!alive || requested!==ids.current) {
          refreshPending ||= refresh
          return
        }
        if (frame.instance !== instance || frame.tabs || Object.keys(frame.details).length) {
          const retained=wanted(requested,frame.tabs||state.current.tabs)
          state.current = mergeFrame(state.current,frame,retained)
          setBoard(state.current)
        }
        setError('')
        const open = state.current.tabs.filter(t=>ids.current.includes(t.id))
        if (open.some(t=>t.mode === 'terminal' && t.active)) delay=85
        else if (open.some(t=>['running','approval','cancelling'].includes(t.status))) delay=230
        else delay = 950
      } catch(e) {
        failed = true
        // Retry only the read. A new PTY may not yet appear in the old board.
        // After one retry, hidden windows without a mounted terminal can sleep.
        if (refresh && (refresh === 'requested' || mountedTerminal(false))) refreshPending ||= 'retry'
        if(alive) setError(e.message)
      }
      finally {
        busy = false
        if (alive && (refreshPending || needed())) timer=setTimeout(poll,!failed && (refreshPending || again) ? 0 : delay)
        again=false
      }
    }
    poke.current = force => {
      if (force) refreshPending = 'requested'
      return poll()
    }
    document.addEventListener('visibilitychange',visibility)
    void poll()
    return ()=>{
      alive=false
      clearTimeout(timer)
      document.removeEventListener('visibilitychange',visibility)
    }
  },[rpc])
  return {board,error,refresh:()=>poke.current(true)}
}

