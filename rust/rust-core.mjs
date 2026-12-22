// Each plugin owns one synchronous, stateless engine. No imports or WASI.
import { Buffer } from 'node:buffer';
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';

const decoder = new TextDecoder('utf-8', { fatal: true });
const encoder = new TextEncoder();
const idleMs = 30000;
let compiled, runtime, recycle, idle, touched;

function instantiate() {
  compiled ??= new WebAssembly.Module(readFileSync(new URL('./dsh_core.wasm', import.meta.url)));
  const instance = new WebAssembly.Instance(compiled).exports;
  idle ??= setTimeout(checkIdle, idleMs);
  idle.unref();
  return instance;
}

function release() {
  runtime = recycle = undefined;
}

function checkIdle() {
  idle = undefined;
  const left = idleMs - (performance.now() - touched);
  if (left > 0) {
    idle = setTimeout(checkIdle, Math.ceil(left));
    idle.unref();
    return;
  }
  clearTimeout(recycle);
  release();
  compiled = undefined;
}

// Internal typed operations must finish before returning, copy results out of
// memory and never invoke user code while borrowing the shared input buffer.
export function withRust(fn) {
  const wasm = runtime ??= instantiate();
  touched = performance.now();
  try {
    return fn(wasm);
  } catch (error) {
    clearTimeout(recycle);
    release();
    throw error;
  } finally {
    if (runtime === wasm && !recycle && wasm.memory.buffer.byteLength > 4 * 1024 * 1024) {
      recycle = setTimeout(release, 1000);
      recycle.unref();
    }
  }
}

export function rustCall(op, args = null) {
  // toJSON can re-enter this module. Serialize before acquiring the instance.
  const request = JSON.stringify({ op, args });
  let response;
  try {
    response = withRust(wasm => {
      const size = Buffer.byteLength(request);
      const input = wasm.reserve_input(size) >>> 0;
      const target = new Uint8Array(wasm.memory.buffer, input, size);
      if (encoder.encodeInto(request, target).written !== size) throw new Error('Incomplete UTF-8 input');
      const output = wasm.execute() >>> 0;
      const bytes = new Uint8Array(wasm.memory.buffer, output, wasm.result_size());
      return JSON.parse(decoder.decode(bytes));
    });
  } catch (error) {
    throw new Error(`Rust operation ${op} failed`, { cause: error });
  }
  if (!response.ok) throw new Error(response.error);
  return response.value;
}
