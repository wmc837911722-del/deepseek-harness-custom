import { mkdtemp, rm } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { runAccountCommand } from './account-command.mjs'

import { rustCall } from '../rust-core.mjs'

const version = rustCall('workbench.accounts.versionPlan')

// Even --version can run startup cleanup (Gemini) or create data directories
// (OpenCode). Keep those away from the user's settings, credentials and project.
function versionEnvironment(entry, dir) {
  const env = Object.fromEntries(version.keys.map(key => [key, entry.env?.[key]]))
  return rustCall('workbench.accounts.versionEnv', { dir, env, windows:process.platform === 'win32' })
}

// ACP initialize advertises available login methods even when signed out.
// Neither creating a session nor calling authenticate is a read-only check.
async function checkVersion(entry, cwd, signal) {
  const dir = await mkdtemp(join(cwd, 'acp-probe-'))
  try {
    const { code, stdout } = await runAccountCommand(
      { ...entry, env: versionEnvironment(entry, dir) }, version.flags, { cwd: dir, signal },
    )
    return rustCall('workbench.accounts.version', { agent:entry.id, code, stdout })
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 2 })
  }
}

export async function probeAcp(entry, { cwd, signal } = {}) {
  const failure = { ...version.failure }
  if (!rustCall('workbench.accounts.isAcp', entry.id) || !cwd || !isAbsolute(cwd) || signal?.aborted) return failure
  try {
    const result = await checkVersion(entry, cwd, signal)
    return signal?.aborted ? failure : result
  } catch {
    return failure
  }
}
