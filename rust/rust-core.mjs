// Generated packages include the Rust module next to this adapter.
// No WASI, host calls, child processes or network access are needed.
import { readFileSync } from 'node:fs';

const decoder = new TextDecoder('utf-8', { fatal: true });
const encoder = new TextEncoder();
let runtime;
function instantiate() {
  const module = new WebAssembly.Module(readFileSync(new URL('./dsh_core.wasm', import.meta.url)));
  return new WebAssembly.Instance(module).exports;
}

export function rustCall(op, args = null) {
  const request = encoder.encode(JSON.stringify({ op, args }));
  const wasm = runtime ??= instantiate();
  let response;
  try {
    const input = wasm.reserve_input(request.length) >>> 0;
    new Uint8Array(wasm.memory.buffer, input, request.length).set(request);
    const output = wasm.execute() >>> 0;
    // Either export above may grow memory and invalidate earlier views.
    response = JSON.parse(decoder.decode(new Uint8Array(wasm.memory.buffer, output, wasm.result_size())));
  } catch (error) {
    runtime = undefined;
    throw new Error(`Rust operation ${op} failed`, { cause: error });
  }
  if (!response.ok) throw new Error(response.error);
  return response.value;
}
