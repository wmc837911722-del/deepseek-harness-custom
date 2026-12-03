import { spawn } from 'node:child_process';
import { constants, accessSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const runtime = '/Applications/ChatGPT.app/Contents/Resources/cua_node';
const protocolVersion = '2025-11-25';
const maxLineLength = 32 * 1024 * 1024;
const record = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const rpcId = id => typeof id === 'string' || Number.isSafeInteger(id);
const service = join(homedir(), '.codex/computer-use/Codex Computer Use.app');

export function desktopRuntimeAvailable() {
  if (process.platform !== 'darwin') return false;
  try {
    accessSync(join(runtime, 'bin/node'), constants.X_OK);
    accessSync(join(runtime, 'bin/node_repl'), constants.X_OK);
    accessSync(join(runtime, 'lib/node_modules/@oai/cua-repl/bin/cua-repl.mjs'), constants.R_OK);
    accessSync(join(service, 'Contents/MacOS/SkyComputerUseService'), constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function launchNative() {
  const modules = join(runtime, 'lib/node_modules');
  const node = join(runtime, 'bin/node');
  const env = Object.fromEntries(
    ['HOME', 'USER', 'LOGNAME', 'TMPDIR'].filter(key => process.env[key]).map(key => [key, process.env[key]]),
  );
  return spawn(node, [join(modules, '@oai/cua-repl/bin/cua-repl.mjs')], {
    detached: true,
    stdio: ['pipe', 'pipe', 'ignore'],
    env: {
      ...env,
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
      CUA_REPL_NODE_REPL_PATH: join(runtime, 'bin/node_repl'),
      CUA_REPL_ENABLED_SURFACES: 'computer',
      NODE_REPL_NODE_PATH: node,
      NODE_REPL_NODE_MODULE_DIRS: modules,
      NODE_REPL_TRUSTED_CODE_PATHS: modules,
      SKY_CUA_SERVICE_PATH: service,
    },
  });
}

function nativeApproval(params) {
  const schema = params?.requestedSchema;
  const meta = params?._meta;
  return params?.mode === 'form' &&
    typeof params.message === 'string' && params.message.length > 0 && params.message.length <= 1024 &&
    schema?.type === 'object' && record(schema.properties) && Object.keys(schema.properties).length === 0 &&
    (schema.required === undefined || (Array.isArray(schema.required) && schema.required.length === 0)) &&
    meta?.codex_approval_kind === 'mcp_tool_call' && meta.connector_id === 'computer-use' &&
    typeof meta.tool_name === 'string' && /^[a-z_]{1,60}$/.test(meta.tool_name) &&
    record(meta.tool_params) && typeof meta.tool_params.app === 'string' &&
    meta.tool_params.app.length > 0 && meta.tool_params.app.length <= 240;
}

/**
 * One lazily connected, serial Codex Desktop Computer Use client.
 * The host supplies only fixed program code, and approve must match the
 * native metadata to the exact current authorized app/action before accepting.
 * The callback returns 'accept' or 'decline'; approval is never persisted.
 * The optional second argument is solely for isolated protocol fixtures.
 */
export function createDesktopClient({ signal, approve } = {}, {
  launch = launchNative,
  requestTimeoutMs = 90000,
  toolTimeoutMs = 80000,
  stopGraceMs = 1000,
} = {}) {
  let child;
  let active;
  let closed = false;
  let shutdown;
  let nextId = 1;
  let queue = Promise.resolve();
  let buffer = '';

  function close(reason = new Error('Codex Desktop Computer Use client is closed.')) {
    if (closed) return shutdown;
    closed = true;
    buffer = '';
    signal?.removeEventListener('abort', onAbort);
    active?.finish(reason);
    child?.stdin.destroy();
    child?.stdout.destroy();
    if (!child?.pid) return;
    const pid = child.pid;
    const kill = kind => {
      try { return process.kill(-pid, kind); }
      catch (error) {
        if (error.code === 'ESRCH') return false;
        throw error;
      }
    };
    shutdown = (async () => {
      if (!kill('SIGTERM')) return;
      const deadline = Date.now() + stopGraceMs;
      while (Date.now() < deadline && kill(0)) await delay(25);
      if (kill('SIGKILL')) {
        const forceDeadline = Date.now() + 500;
        while (Date.now() < forceDeadline && kill(0)) await delay(25);
      }
    })();
    // Cancellation and process-exit handlers also call close without awaiting.
    void shutdown.catch(() => {});
    return shutdown;
  }

  function onAbort() {
    close(new Error('Codex Desktop Computer Use operation was cancelled.'));
  }

  function send(message) {
    if (closed || !child?.stdin.writable) return;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }

  async function answer(message) {
    const { id, method, params } = message;
    if (method !== 'elicitation/create') {
      send({ id, error: { code: -32601, message: 'Unsupported server request.' } });
      return;
    }
    const request = active;
    if (!request?.allowsApproval) {
      send({ id, result: { action: 'decline' } });
      return;
    }
    if (request.approvalIds.has(id)) {
      close(new Error('Codex Desktop Computer Use sent a duplicate approval request.'));
      return;
    }
    request.approvalIds.add(id);
    if (!nativeApproval(params) || typeof approve !== 'function') {
      send({ id, result: { action: 'decline' } });
      return;
    }
    let decision = 'decline';
    try {
      decision = await approve(params, { signal: request.abort.signal });
    } catch { /* An unavailable approval channel declines the action. */ }
    if (active !== request || request.abort.signal.aborted) return;
    const result = decision === 'accept' ? { action: 'accept', content: {} } : { action: 'decline' };
    send({ id, result });
  }

  function receive(line) {
    if (!line.trim() || closed) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      close(new Error('Codex Desktop Computer Use sent invalid protocol data.'));
      return;
    }
    if (!record(message) || message.jsonrpc !== '2.0' || !rpcId(message.id)) return;
    if (typeof message.method === 'string') {
      void answer(message);
    } else if (active?.id === message.id) {
      if (message.error) active.finish(new Error('Codex Desktop Computer Use rejected the protocol request.'));
      else active.finish(null, message.result);
    }
  }

  function request(method, params, operationSignal) {
    if (closed) return Promise.reject(new Error('Codex Desktop Computer Use client is closed.'));
    if (operationSignal?.aborted) return Promise.reject(new Error('Codex Desktop Computer Use operation was cancelled.'));
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const abort = new AbortController();
      const cancelOperation = () => onAbort();
      const timer = setTimeout(() => {
        close(new Error('Codex Desktop Computer Use operation timed out.'));
      }, requestTimeoutMs);
      const finish = (error, result) => {
        active = undefined;
        clearTimeout(timer);
        operationSignal?.removeEventListener('abort', cancelOperation);
        abort.abort();
        if (error) reject(error);
        else resolve(result);
      };
      active = { id, abort, finish, allowsApproval: method === 'tools/call', approvalIds: new Set() };
      operationSignal?.addEventListener('abort', cancelOperation, { once: true });
      send({ id, method, params });
    });
  }

  async function start(operationSignal) {
    if (child) return;
    try {
      child = launch();
    } catch {
      close(new Error('Codex Desktop Computer Use could not start.'));
      throw new Error('Codex Desktop Computer Use could not start.');
    }
    const failure = () => close(new Error('Codex Desktop Computer Use connection stopped.'));
    child.once('error', failure);
    child.once('exit', failure);
    child.stdin.on('error', failure);
    child.stdout.on('error', failure);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      buffer += chunk;
      let newline;
      while (!closed && (newline = buffer.indexOf('\n')) !== -1 && newline <= maxLineLength) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        receive(line);
      }
      if (buffer.length > maxLineLength) close(new Error('Codex Desktop Computer Use response exceeded the size limit.'));
    });

    const initialized = await request('initialize', {
      protocolVersion,
      clientInfo: { name: 'DeepSeek Harness Desktop Operator', version: '1.0.0' },
      capabilities: { elicitation: { form: {} } },
    }, operationSignal);
    if (!record(initialized?.capabilities?.tools) ||
        ![protocolVersion, '2025-06-18'].includes(initialized?.protocolVersion)) {
      const error = new Error('Codex Desktop Computer Use returned an incompatible protocol.');
      close(error);
      throw error;
    }
    send({ method: 'notifications/initialized' });
  }

  async function run(code, title, operationSignal) {
    if (closed) throw new Error('Codex Desktop Computer Use client is closed.');
    if (operationSignal?.aborted) throw new Error('Codex Desktop Computer Use operation was cancelled.');
    if (typeof code !== 'string' || !code.trim() || code.length > 65536 ||
        typeof title !== 'string' || !title.trim() || title.length > 150) {
      throw new Error('Invalid Codex Desktop Computer Use invocation.');
    }
    try {
      await start(operationSignal);
    } catch (error) {
      close(error);
      throw error;
    }
    const result = await request('tools/call', {
      name: 'js',
      arguments: { code, title, timeout_ms: toolTimeoutMs },
    }, operationSignal);
    if (result?.isError || !Array.isArray(result?.content)) {
      throw new Error('Codex Desktop Computer Use did not complete the operation.');
    }
    return result.content;
  }

  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  return {
    call(code, title, { signal: operationSignal } = {}) {
      const operation = queue.then(() => run(code, title, operationSignal));
      queue = operation.catch(() => {});
      return operation;
    },
    close: () => close(),
  };
}
