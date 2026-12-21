// Generated packages include the Rust module next to this adapter.
// No WASI, host calls, child processes or network access are needed.
import { Buffer } from 'node:buffer';
import { readFileSync } from 'node:fs';

const decoder = new TextDecoder('utf-8', { fatal: true });
const encoder = new TextEncoder();
let compiled, runtime, recycle;

function instantiate() {
  compiled ??= new WebAssembly.Module(readFileSync(new URL('./dsh_core.wasm', import.meta.url)));
  return new WebAssembly.Instance(compiled).exports;
}

function release() {
  runtime = recycle = undefined;
}

// A Wasm memory cannot shrink. Share an enlarged instance across one short
// burst, then keep only compiled code. Never cache results or user data in JS.
// Synchronous calls finish before the timer can run. Do not pin CLI processes.
function trim(wasm) {
  if (!recycle && wasm.memory.buffer.byteLength > 4 * 1024 * 1024) {
    recycle = setTimeout(release, 1000);
    recycle.unref();
  }
}

export function rustCall(op, args = null) {
  // Serialize before touching the instance: a custom toJSON can itself call Rust.
  const request = JSON.stringify({ op, args });
  const size = Buffer.byteLength(request);
  const wasm = runtime ??= instantiate();
  let response;
  try {
    const input = wasm.reserve_input(size) >>> 0;
    const target = new Uint8Array(wasm.memory.buffer, input, size);
    if (encoder.encodeInto(request, target).written !== size) throw new Error('Incomplete UTF-8 input');
    const output = wasm.execute() >>> 0;
    // Either export above may grow memory and invalidate earlier views.
    const bytes = new Uint8Array(wasm.memory.buffer, output, wasm.result_size());
    response = JSON.parse(decoder.decode(bytes));
    trim(wasm);
  } catch (error) {
    clearTimeout(recycle);
    release();
    throw new Error(`Rust operation ${op} failed`, { cause: error });
  }
  if (!response.ok) throw new Error(response.error);
  return response.value;
}
