import { lstat, realpath } from 'node:fs/promises'
import { win32 } from 'node:path'

import { rustCall } from '../rust-core.mjs'

export const isWindowsComponent = name => rustCall('workbench.project.component', name ?? null)
export const isWindowsProject = path => rustCall('workbench.project.windows', path ?? null)

// Let NTFS resolve the requested spelling first. Only the last component
// may differ by case. A junction or short alias must not redirect a lookup.
export function matchesWindowsEntry(parent, name, actual) {
  return win32.dirname(actual) === parent && win32.basename(actual).toLowerCase() === name.toLowerCase()
}

// Git worktree links may be relative to their metadata directory. Resolve
// only after excluding UNC, device namespaces, drive-relative paths and ADS.
export function windowsPointer(base, value) {
  if (isWindowsProject(value)) return win32.normalize(value)
  if (!value.split(/[\\/]/).every(part => part === '.' || part === '..' || isWindowsComponent(part))) return null
  const path = win32.resolve(base, value)
  return isWindowsProject(path) ? path : null
}

async function installed(file) {
  try {
    return (await lstat(file)).isFile() && (await realpath(file)).toLowerCase() === file.toLowerCase()
  } catch { return false }
}

// Resolve the real Git for Windows launcher without searching cwd, PATH,
// shell aliases, .cmd wrappers or project-local package managers.
export async function windowsGit(env = process.env, hasFile = installed) {
  const trusted = path => isWindowsProject(path) && !path.includes(';')
  const systemRoot = env.SystemRoot || env.SYSTEMROOT
  if (!trusted(systemRoot)) return null
  const roots = [env.ProgramW6432, env.ProgramFiles, env['ProgramFiles(x86)']].filter(trusted)
  if (trusted(env.LOCALAPPDATA)) roots.push(win32.join(env.LOCALAPPDATA, 'Programs'))
  for (const base of new Set(roots)) {
    const bin = win32.join(base, 'Git', 'cmd')
    const command = win32.join(bin, 'git.exe')
    if (await hasFile(command)) {
      return { command, env: {
        SystemRoot: systemRoot, WINDIR: systemRoot, PATH: [bin, win32.join(systemRoot, 'System32')].join(';'),
        NoDefaultCurrentDirectoryInExePath: '1',
      } }
    }
  }
  return null
}
