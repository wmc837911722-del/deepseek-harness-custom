import { useEffect, useRef, useState } from 'react'

const empty = () => ({projects:[],tabs:[],agents:[],details:{}})
export function mergeFrame(old, frame){
  const base = old.instance === frame.instance ? old : empty()
  const details = {...base.details}
  for (const [id, delta] of Object.entries(frame.details)) {
    if (!('chunk' in delta)) { details[id] = delta; continue }
    const prev = details[id]
    const reset = delta.lost || delta.generation !== prev?.generation
    const content = ((reset ? '' : prev.content) + delta.chunk).slice(-256000)
    details[id] = {...delta, content, lost:delta.lost || (!reset && prev.lost)}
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
    poke.current()
  },[key])
  useEffect(()=>{
    let alive = true, busy = false, again = false, timer
    async function poll(){
      if (!alive) return
      if (busy) { again = true; return }
      clearTimeout(timer)
      busy = true
      let delay = 1300
      try {
        const {instance,serial,details} = state.current
        const views = ids.current.map(id=>{
          const d = details[id]
          return {id,rev:d?.rev,end:d?.end,generation:d?.generation}
        })
        const frame = await rpc('sync',{instance,serial,views})
        if (!alive) return
        if (frame.instance !== instance || frame.tabs || Object.keys(frame.details).length) {
          state.current = mergeFrame(state.current,frame)
          setBoard(state.current)
        }
        setError('')
        const open = state.current.tabs.filter(t=>ids.current.includes(t.id))
        if (open.some(t=>t.mode === 'terminal' && t.active)) delay=85
        else if (open.some(t=>['running','approval','cancelling'].includes(t.status))) delay=230
        else delay = 950
      } catch(e) { if(alive) setError(e.message) }
      finally {
        busy = false
        if (alive) timer=setTimeout(poll,again?0:delay)
        again=false
      }
    }
    poke.current = poll
    rpc('scan').catch(e=>{if(alive)setError(e.message)}).finally(poll)
    return ()=>{alive=false;clearTimeout(timer)}
  },[rpc])
  return {board,error,refresh:()=>poke.current()}
}

