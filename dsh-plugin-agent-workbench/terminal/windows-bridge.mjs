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

// Only PTY stdin is framed. Each pending pipe write owns its entire frame.
function frame(type, length) {
  const bytes = Buffer.allocUnsafe(5 + length)
  bytes[0] = type
  bytes.writeUInt32BE(length, 1)
  return bytes
}

// Reject an oversized paste before allocating or copying its payload.
export function terminalData(data, available = Infinity) {
  if (typeof data !== 'string' && !(data instanceof Uint8Array)) data = Buffer.from(data)
  const length = Buffer.byteLength(data)
  if (5 + length > available) return undefined
  const bytes = frame(1, length)
  if (typeof data === 'string') {
    if (bytes.write(data, 5, 'utf8') !== length) throw new Error('终端输入无效')
  } else bytes.set(data, 5)
  return bytes
}

export function terminalSize(cols, rows) {
  const bytes = frame(2, 4)
  if (typeof cols === 'number') {
    bytes.writeUInt16BE(cols, 5)
    bytes.writeUInt16BE(rows, 7)
  } else {
    // The native self-check supplies a pre-encoded geometry.
    if (!(cols instanceof Uint8Array) || cols.length !== 4) throw new Error('终端尺寸无效')
    bytes.set(cols, 5)
  }
  return bytes
}
