import { toolDescriptor } from './tool-directory.mjs'
import { turnTimer } from './timing.mjs'
import { retryLogFilter, watchCliBackoff } from './cli-backoff.mjs'
import { codex, policy, failure, fromFailure } from './core.mjs'
export { failure }
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { windowsCli, windowsJob } from './windows.mjs'
import { access, mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'

const { idleMs: TURN_IDLE_MS, exitGraceMs: CLI_EXIT_GRACE_MS, replySchema } = policy
const LEGACY_FILE_GRACE_MS = policy.legacyFileGraceMs
export const { fastServiceTier, nativeGoalInstructions } = policy

export async function cliPath(configured) {
  if (process.platform === 'win32') return windowsCli(configured)
  if (configured) {
    if (!isAbsolute(configured)) throw new Error('Codex CLI executable must be an absolute path.')
    return configured
  }
  if (process.platform === 'darwin') {
    for (const root of ['/Applications',join(homedir(),'Applications')]) {
      for (const app of policy.macApps) {
        const path=join(root,app)
        try { await access(path, constants.X_OK); return path }
        catch (error) {
          if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
        }
      }
    }
  }
  return 'codex'
}

export function cliEnvironment() {
  // Keep login, keychain and proxy settings; never inherit parent thread IDs or endpoint overrides.
  const env = {}
  for (const key of policy.environment) {
    if (process.env[key] !== undefined) env[key] = process.env[key]
  }
  if (process.platform === 'win32') {
    env.NoDefaultCurrentDirectoryInExePath = '1'
    env.WINDIR = env.SystemRoot
    env.PATH = codex('windows', {op:'path', data:env.PATH})
  }
  return env
}

export function closeCliPipes(child) {
  child.stdin.destroy()
  child.stdout.destroy()
  child.stderr.destroy()
}

export function startCli(executable, args, cwd, env, signal, { reapGroupOnClose = false } = {}) {
  signal?.throwIfAborted()
  const group = process.platform !== 'win32'
  const launch = group ? { file:executable, args } : windowsJob(executable,args)
  // Use a POSIX process group or a Windows Job Object, including npm wrappers.
  const child = spawn(launch.file, launch.args, { cwd, env, detached:group, windowsHide:true, stdio: ['pipe', 'pipe', 'pipe'] })
  // Cancellation, deadlines and finalization can all request cleanup of the same group.
  let groupFinished = false
  const kill = (deferOnExit = false) => {
    if (groupFinished || !child.pid) return
    groupFinished = true
    if (!group) {
      // The Job handle belongs to the bridge alone. Closing it terminates
      // the full process tree even when a descendant has inherited pipes.
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      return
    }
    try { process.kill(-child.pid, 'SIGKILL') } catch (error) {
      // A group leader can be exiting between the last protocol event and
      // close on macOS. Let the existing bounded reapTurn/close path retry
      // once instead of replacing the terminal diagnostic with kill EPERM.
      if (deferOnExit === true && reapGroupOnClose && error.code === 'EPERM' &&
          child.exitCode === null && child.signalCode === null) {
        groupFinished = false
        return
      }
      if (error.code !== 'ESRCH') throw error
    }
  }
  signal?.addEventListener('abort', kill, { once: true })
  const closed = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', resolve)
  }).finally(() => {
    // A turn wrapper can exit while same-group workers with their own pipes remain.
    if (reapGroupOnClose) kill()
    groupFinished = true
    signal?.removeEventListener('abort', kill)
  })
  child.stdin.on('error', () => {}) // EPIPE is paired with the child's startup/exit diagnostic.
  if (signal?.aborted) kill()
  return { child, kill, closed }
}

export async function loadRawCatalog(configuredExecutable, signal) {
  signal?.throwIfAborted()
  const executable = await cliPath(configuredExecutable)
  const { child, kill, closed } = startCli(executable, ['debug', 'models', '-c', 'model_provider="openai"'], tmpdir(), cliEnvironment(), signal,
    { reapGroupOnClose: true })
  const chunks = []
  let length = 0, tooLarge = false, timedOut = false, drain
  const stop = () => { kill(); closeCliPipes(child) }
  // Let buffered output drain, but neither a wrapper nor its pipes can hold the result.
  const drainSoon = () => { drain ??= setTimeout(stop, policy.drainMs) }
  child.once('exit', drainSoon)
  child.stdout.once('end', drainSoon)
  signal?.addEventListener('abort', stop, { once: true })
  child.stdin.end()
  child.stderr.resume()
  child.stdout.on('data', chunk => {
    length += chunk.length
    if (length <= policy.frameBytes) chunks.push(chunk)
    else if (!tooLarge) { tooLarge = true; stop() }
  })
  const timer = setTimeout(() => { timedOut = true; stop() }, policy.requestMs)
  try {
    const code = await closed
    signal?.throwIfAborted()
    if (timedOut) throw failure('TIMEOUT', 'Timed out reading the Codex CLI model catalog.')
    if (tooLarge) throw failure('INVALID_CATALOG', 'Codex CLI model catalog exceeds 16 MiB.')
    if (code !== 0) {
      const status = Number.isSafeInteger(code) ? ` (exit ${code})` : ''
      throw failure('INVALID_CATALOG', `Could not read the Codex CLI model catalog${status}.`)
    }
  } catch (error) {
    if (error.code === 'ENOENT' && error.path === executable) {
      throw failure('INVALID_CONFIG', 'Codex CLI executable was not found. Install the CLI or set executable to its absolute path.')
    }
    throw error
  } finally {
    clearTimeout(timer)
    clearTimeout(drain)
    child.removeListener('exit', drainSoon)
    child.stdout.removeListener('end', drainSoon)
    signal?.removeEventListener('abort', stop)
  }
  return codex('model', { op: 'raw', raw: Buffer.concat(chunks).toString('utf8') })
}

export async function selectModel(requestedModel, config, signal) {
  const prepared = config.modelEntry
  const rows = prepared === undefined ? await loadRawCatalog(config.executable, signal) : undefined
  return codex('model', { op: 'choose', id: requestedModel, prepared, rows })
}

export function supportsIsolation(row) {
  return codex('model', { op: 'canIsolate', row })
}

export function isolatedModel(row) {
  return codex('model', { op: 'isolate', row })
}

async function writeIsolatedCatalog(cwd, model) {
  const entry = isolatedModel(model)
  await writeFile(join(cwd, 'catalog.json'), JSON.stringify({ models: [entry] }), { mode: 0o600 })
}

function projectConversation({ system, messages, tools }, config) {
  const handles = {}
  if (config.imageHandle) {
    for (const [i, msg] of messages.entries()) {
      if (msg.role !== 'user' && msg.role !== 'tool') continue
      for (const [j, block] of msg.content.entries()) {
        if (block.type !== 'image' || block.offloaded !== true || !block.attachment?.attachmentId) continue
        try { handles[i + '.' + j] = config.imageHandle(block.attachment) } catch { /* Stale file. */ }
      }
    }
  }
  const definitions = []
  const descriptors = tools?.map(({name,description,parameters}) => {
    const item = {name,description,parameters}
    const snapshot = JSON.stringify(item)
    definitions.push(snapshot)
    return toolDescriptor(item,snapshot.length)
  })
  const projection = codex('project', {
    system, messages, descriptors, handles, modalities: config.inputModalities,
    skills: config.botSkillNames && [...config.botSkillNames],
  })
  // Keep the exact original schemas for a possible lookup, even when the
  // host edits a live tool catalog while the CLI is answering.
  projection.input.tools = projection.full ? projection.full.map(i=>JSON.parse(definitions[i])) : definitions.map(s=>JSON.parse(s))
  projection.tools = definitions
  return projection
}

async function stageImages(images, readImage, cwd, signal) {
  if (images.length && !readImage) throw failure('UNSUPPORTED_CONTENT', 'Harness attachment storage is unavailable for image input.')

  async function stage({ ref, index }) {
    signal?.throwIfAborted()
    const version = await readImage(ref, signal)
    signal?.throwIfAborted()
    const extension = codex('model', { op: 'imageExt', mime: version?.mediaType })
    if (!(version.data instanceof Uint8Array) || !version.data.byteLength) {
      throw failure('INVALID_REQUEST', 'Harness did not provide a supported raster image for this attachment.')
    }
    // The attachment store resolves the verified bytes. Message text and attachment names are never file paths here.
    const path = join(cwd, `image-${index}.${extension}`)
    await writeFile(path, version.data, { mode: 0o600, flag: 'wx', signal })
    return path
  }

  const files = []
  // Match the local attachment store's two default compression slots. Await all
  // sibling writes before propagating an error and removing the turn directory.
  const batchSize = policy.imageBatch
  for (let i = 0; i < images.length; i += batchSize) {
    const results = await Promise.allSettled(images.slice(i, i + batchSize).map(stage))
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason
      files.push(result.value)
    }
  }
  return files
}

function waitForExit(closed, graceMs) {
  let timer
  const grace = new Promise(resolve => { timer = setTimeout(resolve, graceMs) })
  return Promise.race([closed, grace]).finally(() => clearTimeout(timer))
}

// A wrapper or inherited pipe may outlive a completed turn. Give the CLI a
// short window to flush its own state, then reap its group independently.
async function reapTurn({ child, closed, kill }) {
  const settled = closed.catch(() => {}) // The protocol loop handles spawn failures.
  await waitForExit(settled, CLI_EXIT_GRACE_MS)
  kill()
  closeCliPipes(child)
  await waitForExit(settled, CLI_EXIT_GRACE_MS)
}

function parseReply(raw) {
  return codex('reply', { op: 'parse', raw })
}

async function readReplyFile(path, signal) {
  let file
  try {
    // A configurable wrapper can leave a FIFO behind. Opening it for an
    // ordinary blocking read here would bypass the completed turn's watchdog.
    file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
    if ((await file.stat()).isFile()) return parseReply(await file.readFile({ encoding: 'utf8', signal }))
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ELOOP') throw error
  } finally { await file?.close() }
}

async function runTurn({ child, closed, kill }, input, answerFile, signal, idleMs = TURN_IDLE_MS, trackUsage, timing) {
  const terminal = Promise.withResolvers()
  const startedAt = performance.now()
  let lastMessage, eofGrace, idle, stdoutClosed = false
  let state = { phase: 'cli-startup' }
  const report = (classification, details = {}) => fromFailure(codex('diagnostic', {
    op: 'report', state, classification, ...details, idleMs, elapsedMs: performance.now() - startedAt,
    events: timing.events, reconnects: timing.reconnects,
  }))
  const onAbort = () => terminal.reject(signal.reason)
  const armIdle = () => {
    clearTimeout(idle)
    const delay = codex('diagnostic', { op: 'delay', state, idleMs, at: performance.now() })
    idle = setTimeout(() => terminal.reject(report('stall')), delay)
  }
  armIdle()
  const stopWatchingBackoff = watchCliBackoff(child.stderr, facts => {
    if (stdoutClosed) return
    const next = codex('diagnostic', { op: 'backoff', state, facts, at: performance.now(), idleMs, graceMs: CLI_EXIT_GRACE_MS })
    if (!next) return
    state = next
    timing.retry(facts)
    armIdle()
  })
  const lines = createInterface({ input: child.stdout })
  lines.on('line', line => {
    const event = codex('diagnostic', { op: 'line', state, line, at: performance.now() })
    if (!event) return
    state = event.state
    timing.event(event.type, event.itemType)
    if (event.failure) terminal.reject(report(event.failure.classification, event.failure))
    else if (event.completed) terminal.resolve({ usage: event.usage, text: lastMessage })
    else if (event.reconnect) timing.reconnect()
    else if (event.progress) {
      armIdle()
      if (Object.hasOwn(event, 'answer')) lastMessage = event.answer
    }
  })
  // Readline delivers a final unterminated line before close. Leave a short
  // window for a pending spawn error or natural exit before diagnosing EOF.
  const onStdoutClose = () => {
    stdoutClosed = true
    clearTimeout(idle)
    eofGrace = setTimeout(() => terminal.reject(report('protocol-eof')), CLI_EXIT_GRACE_MS)
  }
  lines.once('close', onStdoutClose)
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    signal?.throwIfAborted()
    child.stdin.end(input)
    const exited = closed.then(() => { throw report('exit') })
    const { usage, text } = await Promise.race([terminal.promise, exited])
    trackUsage(usage)
    clearTimeout(idle)
    signal?.throwIfAborted()
    let reply = parseReply(text)
    if (!reply) {
      // File-only CLI versions may flush the final message just after the terminal event.
      await waitForExit(closed, LEGACY_FILE_GRACE_MS)
      signal?.throwIfAborted()
      reply = await readReplyFile(answerFile, signal)
    }
    if (!reply) {
      state.phase = 'reply'
      throw report('invalid-reply')
    }
    return reply
  } catch (error) {
    kill(true)
    signal?.throwIfAborted()
    throw error
  } finally {
    clearTimeout(idle)
    clearTimeout(eofGrace)
    signal?.removeEventListener('abort', onAbort)
    stopWatchingBackoff()
    lines.removeListener('close', onStdoutClose)
    lines.close()
  }
}

async function sampleNative(native, params, usages, timing) {
  let answer, usage, contextSize, terminal
  for await (const event of native.connection.streamTurn({
    ...params, threadId: native.threadId, outputSchema: replySchema, beforeDispatch: native.markSent,
  })) {
    timing.event(event.method, event.params.item?.type)
    const action = codex('reply', {
      op: 'nativeEvent', method: event.method, retry: event.params.willRetry, itemType: event.params.item?.type,
    })
    if (action === 'retry') timing.reconnect()
    if (action === 'answer') answer = event.params.item.text
    if (action === 'usage') {
      usage = event.params.tokenUsage?.last
      contextSize = event.params.tokenUsage?.modelContextWindow
    }
    if (action === 'terminal') terminal = event.params.turn?.status
  }
  const totals = codex('reply', { op: 'nativeUsage', usage, size: contextSize })
  if (terminal) await native.accept(totals.context)
  const reply = codex('reply', { op: 'nativeResult', terminal, answer })
  if (totals.usage) usages.push(totals.usage)
  return reply
}

/** Generate one Harness model step. Only Harness owns tool execution and conversation state. */
export async function* streamCodex(options, config = {}) {
  const { signal } = options
  signal?.throwIfAborted()
  codex('model', { op: 'request', temperature: options.temperature, maxTokens: options.maxTokens })
  const executable = config.native ? undefined : await cliPath(config.executable)
  const env = cliEnvironment()
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-codex-cli-'))
  let cleanup
  try {
    const model = await selectModel(options.model, config, signal)
    const effort = codex('model', { op: 'effort', row: model, requested: options.reasoningEffort, fast: config.fast }) ?? undefined
    const { instructions, input, mode, images, names, deferred, tools } = projectConversation(options, config)
    const imageFiles = await stageImages(images, config.readImage, cwd, signal)
    const instructionFile = join(cwd, 'instructions.md')
    const schemaFile = join(cwd, 'reply-schema.json')
    if (config.native) {
      const native = config.native
      await native.open({ baseInstructions: nativeGoalInstructions })
      await native.connection.injectItems({ threadId: native.threadId, signal, items: [
        { type: 'message', role: 'developer', content: [{ type: 'input_text', text: instructions }] },
      ] })
    } else {
      await writeIsolatedCatalog(cwd, model)
      // Complete writes before cleanup so a partial write cannot recreate removed files.
      await writeFile(instructionFile, instructions, { mode: 0o600 })
      await writeFile(schemaFile, JSON.stringify(replySchema), { mode: 0o600 })
    }
    const args = config.native ? undefined : codex('model', {
      op: 'args', cwd, slug: model.slug, catalog: join(cwd, 'catalog.json'), instructions: instructionFile,
      effort, fast: config.fast, images: imageFiles,
    })
    const usages = []
    async function sample({ input: draft, mode, correction, retryPrevious }) {
      const prompt = JSON.stringify(draft)
      signal?.throwIfAborted()
      const timing = turnTimer(performance.now())
      const priorSamples = usages.length
      let cli, result, outcome = 'failed'
      try {
        let reply
        if (config.native) {
          const input = [{ type: 'text', text: prompt }]
          if (!retryPrevious) input.push(...imageFiles.map(path => ({ type: 'localImage', path })))
          reply = await sampleNative(config.native, { input, imageRoot: cwd, model: model.slug, effort,
            serviceTier: config.fast ? fastServiceTier : 'default', signal }, usages, timing)
        } else {
          const answerFile = join(cwd, 'answer-' + usages.length + '.json')
          const cliArgs = [...args, '--json', '--output-schema', schemaFile, '--output-last-message', answerFile, '-']
          cli = startCli(executable, cliArgs, cwd, { ...env, RUST_LOG: retryLogFilter }, signal, { reapGroupOnClose: true })
          reply = await runTurn(cli, prompt, answerFile, signal, config.turnIdleMs, usage => usages.push(usage), timing)
        }
        signal?.throwIfAborted()
        result = codex('reply', { op: 'inspect', reply, names, stops: options.stop, deferred: mode === 'directory' ? deferred : undefined })
        if (result.error) result.error = fromFailure(result.error)
        outcome = result.issue ? 'invalid-tool-arguments' : result.error ? 'invalid-response' : 'completed'
        return result
      } catch (error) {
        signal?.throwIfAborted()
        if (config.native) {
          if (!codex('reply', { op: 'resume', code: error.code, threadId: error.threadId, turnId: error.turnId, expected: config.native.threadId })) throw error
          // The native thread has the input and the exact turn is terminal.
          outcome = 'interrupted'
          await config.native.accept()
        } else if (usages.length === priorSamples) throw error
        // Even an unreadable reply can follow a billable completed CLI sample.
        return { error }
      } finally {
        if (cli) cleanup = reapTurn(cli)
        if (config.onTurnTiming) {
          const record = timing.finish(signal?.aborted ? 'cancelled' : outcome, timing.events, timing.reconnects, usages[priorSamples])
          record.transport = config.native ? 'app-server' : 'exec'
          record.catalogMode = mode
          if (correction) record.argumentCorrection = true
          if (retryPrevious) record.continuation = true
          if (result?.issue) record.callIndex = result.issue.callIndex
          try { config.onTurnTiming(record) } catch { /* Diagnostics must not affect delivery. */ }
        }
      }
    }

    let state = { input, mode }
    while (true) {
      const { blocks, issue, lookups, error } = await sample(state)
      if (blocks) {
        for (const block of blocks) if (block.type === 'tool-call') block.id = randomUUID()
        for (const event of codex('reply', { op: 'events', blocks, usages })) {
          signal?.throwIfAborted()
          yield event
        }
        return
      }
      const usage = codex('reply', { op: 'interim', failed: !!error, usages })
      if (usage) yield usage
      signal?.throwIfAborted()
      state = codex('reply', {
        op: 'retry', state, native: !!config.native, failed: !!error, code: error?.code, issue, lookups,
        tools: lookups && tools.map(s=>JSON.parse(s)),
      })
      if (!state) throw error
      await cleanup
    }
  } catch (error) {
    if (error.code === 'ENOENT' && error.path === executable) {
      throw failure('INVALID_CONFIG', 'Codex CLI executable was not found. Install the CLI or set executable to its absolute path.')
    }
    throw error
  } finally {
    try { await cleanup } finally { await rm(cwd, { recursive: true, force: true }) }
  }
}
