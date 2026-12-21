# Disposable CI directory. No permissions on the real profile are changed.
$ErrorActionPreference = 'Stop'
$private = Join-Path $env:RUNNER_TEMP ('harness-private-' + [guid]::NewGuid())
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User
$acl = [Security.AccessControl.DirectorySecurity]::new()
$acl.SetOwner($me)
$acl.SetAccessRuleProtection($true,$false)
$rule = [Security.AccessControl.FileSystemAccessRule]::new($me,'FullControl','ContainerInherit, ObjectInherit','None','Allow')
$acl.AddAccessRule($rule)
[IO.FileSystemAclExtensions]::Create([IO.DirectoryInfo]::new($private), $acl)
$actual = Get-Acl -LiteralPath $private
if (!$actual.AreAccessRulesProtected -or $actual.GetOwner([Security.Principal.SecurityIdentifier]) -ne $me) {
    throw 'Private CI directory was not created'
}
$env:TEMP = $private
$env:TMP = $private
