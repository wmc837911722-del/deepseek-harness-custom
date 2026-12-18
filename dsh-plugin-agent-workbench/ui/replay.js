// Remounting a pane must redraw a response to a cursor query without
// delivering that response to the PTY again. Remember offsets, never output.
const writes = new Map()

// Queued PTY input belongs to the running process, even if its pane moves.
export function enqueue(generation, send, onError) {
  const next = (writes.get(generation) || Promise.resolve()).then(send).catch(onError)
  writes.set(generation,next)
  next.finally(()=>{ if (writes.get(generation)===next) writes.delete(generation) })
  return next
}

const offsets = new Map()
export function paint(stream, detail) {
  const {term} = stream
  const {content,end,generation} = detail
  const start = end - content.length
  if (stream.offset != null && stream.offset < start) term.reset()
  if (stream.offset == null || stream.offset < start) {
    if (detail.lost || start > 0) term.writeln('[仅显示最近的终端输出]')
    stream.offset = start
  }
  if (end <= stream.offset) return
  const key = 'dsh.wb.pty.'+generation
  let seen = offsets.get(generation) || 0
  try { seen = Math.max(seen,Number(sessionStorage.getItem(key)) || 0) } catch {}
  const split = Math.min(end, Math.max(seen, stream.offset))
  if (stream.offset < split) {
    stream.replaying = true
    term.options.disableStdin = true
    term.write(content.slice(stream.offset-start,split-start),()=>{
      stream.replaying=false
      stream.ready?.()
    })
  }
  if (split < end) {
    term.write(content.slice(split-start))
    offsets.set(generation,end)
    if (offsets.size > 64) offsets.delete(offsets.keys().next().value)
    try { sessionStorage.setItem(key,String(end)) } catch {}
  }
  stream.offset=end
}
