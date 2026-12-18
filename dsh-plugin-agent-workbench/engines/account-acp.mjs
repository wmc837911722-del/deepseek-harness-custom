import { mkdtemp, rm } from 'node:fs/promises'
import { isAbsolute, join, parse } from 'node:path'
import { runAccountCommand } from './account-command.mjs'

const guidance = {
  gemini: '在 Gemini CLI 终端输入 /auth 管理登录',
  opencode: '在 OpenCode 终端输入 /connect 连接服务商',
  codebuddy: '在 CodeBuddy 终端输入 /login 登录',
  workbuddy: '请在 WorkBuddy 桌面版中登录',
}

// Even --version can run startup cleanup (Gemini) or create data directories
// (OpenCode). Keep those away from the user's settings, credentials and project.
function versionEnvironment(entry, dir) {
  const env = {
    HOME: dir, TMPDIR: dir, TEMP: dir, TMP: dir,
    XDG_CONFIG_HOME: dir, XDG_DATA_HOME: dir, XDG_CACHE_HOME: dir, XDG_STATE_HOME: dir,
    GEMINI_CLI_HOME: dir, GEMINI_CLI_NO_RELAUNCH: '1', GEMINI_FORCE_FILE_STORAGE: 'true',
    CODEBUDDY_CONFIG_DIR: dir, WORKBUDDY_CONFIG_DIR: dir, CODEBUDDY_DISABLE_COMPILE_CACHE: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_DISABLE_DEFAULT_PLUGINS: '1',
  }
  // A version check needs the catalog's runtime lookup paths, not proxy
  // credentials, shell agents, or the provider's account configuration.
  for (const key of ['PATH', 'LANG', 'SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT', 'ProgramFiles',
    'PROGRAMFILES(X86)', 'NoDefaultCurrentDirectoryInExePath', 'ELECTRON_RUN_AS_NODE']) {
    if (entry.env[key]) env[key] = entry.env[key]
  }
  if (process.platform === 'win32') Object.assign(env, {
    USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir,
    HOMEDRIVE: parse(dir).root.slice(0, 2), HOMEPATH: dir.slice(2),
  })
  return env
}

// ACP initialize advertises available login methods even when signed out.
// Neither creating a session nor calling authenticate is a read-only check.
async function checkVersion(entry, cwd, signal) {
  const dir = await mkdtemp(join(cwd, 'acp-probe-'))
  try {
    const { code, stdout } = await runAccountCommand(
      { ...entry, env: versionEnvironment(entry, dir) }, ['--version'], { cwd: dir, signal },
    )
    return code === 0 && /^v?\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(stdout.trim())
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 2 })
  }
}

export async function probeAcp(entry, { cwd, signal } = {}) {
  const failure = { state: 'error', detail: '无法确认 CLI 版本，请检查安装或稍后重试' }
  if (!Object.hasOwn(guidance, entry.id) || !cwd || !isAbsolute(cwd) || signal?.aborted) return failure
  try {
    if (!await checkVersion(entry, cwd, signal) || signal?.aborted) return failure
    return { state: 'unknown', detail: 'CLI 可启动，登录状态待确认。' + guidance[entry.id] }
  } catch {
    return failure
  }
}
