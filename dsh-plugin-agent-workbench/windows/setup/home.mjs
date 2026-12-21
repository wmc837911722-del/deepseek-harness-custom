import { homedir } from 'node:os'
import { lstatSync, realpathSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { win32 } from 'node:path'

// Use the same home in the desktop, ACP subprocess and setup, independently
// of their different working directories. A relative override is ambiguous.
export function windowsHome(value, user=homedir()) {
  const raw = value?.trim() ? value : win32.join(user,'.dsh')
  const home = raw==='~' ? user : /^~[\\/]/.test(raw) ? win32.join(user,raw.slice(2)) : raw
  if (!/^[a-z]:[\\/]/i.test(home) || /[:*?"<>|\x00-\x1f]/.test(home.slice(2)) ||
      home.slice(3).split(/[\\/]/).some(s=>/[. ]$/.test(s)) || win32.parse(home).root===home)
    throw new Error('DSH_HOME 请使用当前用户的本机绝对目录或 ~ 下的目录')
  return win32.normalize(home)
}

// Inspect inherited access before writing session data or backup files.
// No policy changes, permission grants, user-controlled PowerShell source,
// or names passed through a command interpreter.
const aclCheck = [
  "$ErrorActionPreference='Stop'",
  "$me=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
  "$trusted=@($me,'S-1-5-18','S-1-5-32-544')",
  "function Verify($item){",
  " $acl=$item.GetAccessControl()",
  " if($trusted -notcontains $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value){exit 2}",
  " foreach($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])){",
  "  if($rule.AccessControlType -eq 'Allow' -and $trusted -notcontains $rule.IdentityReference.Value -and $rule.IdentityReference.Value -ne 'S-1-3-0'){exit 3}",
  " }",
  "}",
  "$dir=[IO.DirectoryInfo]::new($env:WB_CHECK_DIR)",
  "Verify $dir",
  "if($env:WB_CHECK_DATA -eq '1'){",
  " foreach($file in $dir.GetFileSystemInfos('*.json')){",
  "  if($file.Attributes -band [IO.FileAttributes]::ReparsePoint){exit 4}",
  "  Verify $file",
  " }",
  "}",
  "[Console]::WriteLine('WB_ACL_OK')"
].join('\n')

export function requirePrivateDirectory(dir, checkData=false) {
  if (process.platform!=='win32') return
  let reason='directory'
  try {
    const st=lstatSync(dir)
    const path=win32.resolve(dir)
    if (!st.isDirectory() || st.isSymbolicLink()) throw new Error()
    reason='redirected'
    if (realpathSync.native(dir).toLowerCase()!==path.toLowerCase()) throw new Error()
    reason='powershell'
    const root=process.env.SystemRoot
    const ps=win32.join(root,'System32/WindowsPowerShell/v1.0/powershell.exe')
    const result=execFileSync(ps,['-NoLogo','-NoProfile','-NonInteractive','-Command',aclCheck],{
      cwd:root, windowsHide:true, timeout:15000, encoding:'utf8',
      stdio:['ignore','pipe','pipe'],
      env:{TEMP:process.env.TEMP,TMP:process.env.TMP,ProgramFiles:process.env.ProgramFiles,
        LOCALAPPDATA:process.env.LOCALAPPDATA,APPDATA:process.env.APPDATA,
        PSModulePath:win32.join(win32.dirname(ps),'Modules'),SystemRoot:root,WINDIR:root,USERPROFILE:homedir(),PATH:win32.join(root,'System32'),
        WB_CHECK_DIR:path,WB_CHECK_DATA:checkData?'1':'0'},
    })
    reason='response'
    if(result.trim()!=='WB_ACL_OK')throw new Error()
  } catch (err) {
    if (reason==='powershell') {
      reason=({2:'owner',3:'shared',4:'redirected-json'})[err.status] ??
        (err.code==='ETIMEDOUT'?'timeout':Number.isInteger(err.status)?'powershell-'+err.status:'powershell-start')
    }
    throw new Error(`无法验证 Windows 用户目录权限（${reason}）。请使用个人专用的本机 DSH_HOME，检查 Windows PowerShell 可用性。`)
  }
}
