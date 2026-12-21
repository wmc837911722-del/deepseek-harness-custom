import { fileURLToPath } from 'node:url'
import { rustCall } from '../rust-core.mjs'

// Never infer a location from a project, PATH, or an incoming RPC.
export function bridgePath(arch=process.arch) {
  let name
  try {name=rustCall('workbench.windows.bridge',{arch})} catch {return ''}
  return fileURLToPath(new URL('../dist/'+name,import.meta.url))
}

export function windowsLaunch(mode, command, args, cols=0, rows=0, arch=process.arch) {
  const exe = bridgePath(arch)
  if (!exe) throw new Error('Windows 工作台需要 x64 或 ARM64')
  rustCall('workbench.windows.launch',{mode,command})
  return {exe, args:[mode,String(process.pid),String(cols),String(rows),command,...args]}
}

// stdin is framed only in PTY mode. Chat retains unmodified JSON lines.
function header(type, length) {
  const b=Buffer.alloc(5)
  b[0]=type
  b.writeUInt32BE(length,1)
  return b
}
export function terminalData(data) {
  const bytes=Buffer.from(data)
  return Buffer.concat([header(1,bytes.length),bytes])
}
export function terminalSize(frame) {
  return Buffer.concat([header(2,4),frame])
}
