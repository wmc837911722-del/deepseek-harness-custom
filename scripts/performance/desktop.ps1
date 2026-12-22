# Disposable GitHub-hosted Windows runner only. No user's Desktop profile.
param(
  [Parameter(Mandatory)][string]$Root,
  [Parameter(Mandatory)][string]$Profiles,
  [Parameter(Mandatory)][string]$Output
)
$ErrorActionPreference = 'Stop'
$roles = @('all','main','renderer','host','helper')
$report = [ordered]@{
  status='failed'; reason='not-started'; unit='bytes'; platform='win32-x64'
  runs=[Collections.Generic.List[object]]::new()
}
function Save-Report {
  $report | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $Output -Encoding utf8
}
function Assert-TemporaryPath([string]$Path) {
  $full = (Resolve-Path -LiteralPath $Path).ProviderPath
  if (!$full.StartsWith($tempPrefix,[StringComparison]::OrdinalIgnoreCase)) { throw 'not-temporary' }
  $item = Get-Item -LiteralPath $full
  while ($item -and $item.FullName.StartsWith($tempPrefix,[StringComparison]::OrdinalIgnoreCase)) {
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'linked-folder' }
    if ($item.PSIsContainer) { $item = $item.Parent } else { $item = $item.Directory }
  }
  return $full
}
function Get-DesktopFrame([Diagnostics.Process]$App,[Diagnostics.Stopwatch]$Clock, [hashtable]$WindowState) {
  $renderers = @()
  $App.Refresh()
  if ($App.HasExited) { throw 'early-exit' }
  if ($App.MainWindowHandle -eq [IntPtr]::Zero) { throw 'window-unavailable' }
  $frame = [ordered]@{elapsedMs=$Clock.ElapsedMilliseconds}
  foreach ($name in $roles) {
    $frame[$name] = @{count=0; privateBytes=0L; workingBytes=0L}
  }
  # Follow only this launch, never aggregate or terminate by image name.
  # Keep command lines and process identities entirely out of the artifact.
  $rows = @(Get-CimInstance -ClassName Win32_Process -Filter "Name='DeepSeek Harness.exe' OR Name='node.exe'" -Property ProcessId,ParentProcessId,CreationDate,ExecutablePath,CommandLine |
    Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($rootPrefix,[StringComparison]::OrdinalIgnoreCase) })
  $owned = @{}
  $owned[[int]$App.Id] = $true
  do {
    $added = $false
    foreach ($row in $rows) {
      if (!$owned.ContainsKey([int]$row.ProcessId) -and $owned.ContainsKey([int]$row.ParentProcessId) -and $row.CreationDate -ge $App.StartTime) {
        $owned[[int]$row.ProcessId] = $true
        $added = $true
      }
    }
  } while ($added)
  foreach ($row in $rows) {
    if (!$owned.ContainsKey([int]$row.ProcessId)) { continue }
    if ($row.ProcessId -eq $App.Id) { $role = 'main' }
    elseif ($row.CommandLine -match '--type=renderer\b') { $role = 'renderer' }
    elseif ($row.ParentProcessId -eq $App.Id -and $row.CommandLine -and $row.CommandLine -notmatch '--type=') { $role = 'host' }
    else { $role = 'helper' }
    $p = Get-Process -Id $row.ProcessId
    try {
      if ($p.Path -ne $row.ExecutablePath -or $p.StartTime -lt $App.StartTime) { throw 'process-changed' }
      if ($role -eq 'renderer') { $renderers += "$($p.Id)-$($p.StartTime.Ticks)" }
      $privateBytes = $p.PrivateMemorySize64
      $workingBytes = $p.WorkingSet64
      if ($privateBytes -le 0 -or $workingBytes -le 0) { throw 'invalid-counter' }
      foreach ($key in @('all',$role)) {
        $frame[$key]['count']++
        $frame[$key].privateBytes += $privateBytes
        $frame[$key].workingBytes += $workingBytes
      }
    } finally { $p.Dispose() }
  }
  if ($frame['main']['count'] -ne 1 -or $frame['renderer']['count'] -lt 1 -or $frame['host']['count'] -ne 1) { throw 'incomplete-tree' }
  # Reject closed welcome windows or a replaced renderer. Keep IDs local.
  $identity = ($renderers | Sort-Object) -join ','
  if ($renderers.Count -ne 2 -or ($WindowState.identity -and $WindowState.identity -ne $identity)) {
    throw 'renderer-changed'
  }
  $WindowState.identity = $identity
  return $frame
}
# Chromium may delay disk caching on an idle welcome screen. Observe it
# after all samples, without changing the plugin bundle or opening a route.
function Test-WorkbenchClientCache([string]$Data) {
  $cache = Join-Path $Data 'Code Cache/js'
  if (!(Test-Path -LiteralPath $cache -PathType Container)) { return $false }
  foreach ($file in (Get-ChildItem -LiteralPath $cache -File -ErrorAction SilentlyContinue)) {
    if ($file.Length -gt 20000000 -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)) { continue }
    try {
      $bytes = [IO.File]::ReadAllBytes($file.FullName)
      if ([Text.Encoding]::ASCII.GetString($bytes).Contains('dsh-plugin-agent-workbench')) { return $true }
    } catch [IO.IOException] { continue }
  }
  return $false
}
function Measure-Desktop([string]$Variant,[int]$Round) {
  $entry = [ordered]@{ variant=$Variant; round=$Round; status='failed'; reason='profile'; samples=[Collections.Generic.List[object]]::new() }
  $report.runs.Add($entry)
  $folder = if ($Round -eq 1) { $Variant } else { "$Variant-second" }
  $profileRoot = Assert-TemporaryPath (Join-Path $Profiles $folder)
  $profileDir = Assert-TemporaryPath (Join-Path $profileRoot 'profiles/desktop')
  $packages = @('@kadaliao/dsh-bots','@xmanrui/dsh-im','@jingyi0605/codingns4dsh',
     'dsh-plugin-agent-workbench','dsh-plugin-codex-cli','dsh-plugin-git-env')
  $meta = Get-Content -Raw -LiteralPath (Join-Path $profileDir 'package.json') | ConvertFrom-Json -AsHashtable
  foreach ($name in $packages) {
    if ($meta.dsh.profile.bundles -notcontains $name -or !(Test-Path -LiteralPath (Join-Path $profileDir "node_modules/$name/package.json"))) {
      throw 'missing-plugin'
    }
  }
  if (Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue) { throw 'existing-instance' }
  $info = [Diagnostics.ProcessStartInfo]::new()
  $info.FileName = $exe
  $info.WorkingDirectory = $Root
  $info.UseShellExecute = $false
  $info.RedirectStandardOutput = $true
  $info.RedirectStandardError = $true
  $info.Environment.Clear()
  foreach ($name in @('SystemRoot','windir','Path','PATHEXT','TEMP','TMP','ComSpec','SystemDrive',
    'ProgramFiles','ProgramFiles(x86)','ProgramData','APPDATA','LOCALAPPDATA','USERPROFILE',
    'RUNNER_TRACKING_ID','USERNAME','USERDOMAIN','HOMEDRIVE','HOMEPATH','PROCESSOR_ARCHITECTURE','NUMBER_OF_PROCESSORS')) {
    $value = [Environment]::GetEnvironmentVariable($name)
    if ($value) { $info.Environment[$name]=$value }
  }
  $info.Environment['DSH_HOME']=$profileRoot
  $info.Environment['DSH_TELEMETRY_MODE']='OFF'
  $data = Join-Path $env:RUNNER_TEMP ('electron-'+[guid]::NewGuid())
  $info.ArgumentList.Add("--user-data-dir=$data")
  $entry.reason='launch'
  $clock=[Diagnostics.Stopwatch]::StartNew()
  $app=[Diagnostics.Process]::Start($info)
  try {
    # Drain and discard application logs, including any nested host output.
    $app.BeginOutputReadLine()
    $app.BeginErrorReadLine()
    $entry.reason='sampling'
    $windowState = @{}
    for ($second=30; $second -le 50; $second++) {
      $delay = [Math]::Max(0L, $second*1000L - $clock.ElapsedMilliseconds)
      if ($app.WaitForExit([int]$delay)) { throw 'early-exit' }
      $frame = Get-DesktopFrame $app $clock $windowState
      if ($frame.elapsedMs -gt $second*1000L+750) { throw 'sampling-overrun' }
      $entry.samples.Add($frame)
    }
    if ($app.HasExited -or !$app.Responding) { throw 'window-unresponsive' }
    $entry.initialized = @{
      bots = Test-Path -LiteralPath (Join-Path $profileRoot 'cache/bots/bots.json') -PathType Leaf
      im = Test-Path -LiteralPath (Join-Path $profileRoot 'integrations/dsh-im') -PathType Container
      workbench = Test-Path -LiteralPath (Join-Path $profileRoot 'agent-workbench') -PathType Container
    }
    # 1.9.2 eagerly creates the workbench. All Rust versions explicitly
    # defer opening storage until an authenticated request. Do not force a
    # request during idle measurements. Record the storage and UI signals
    # separately, and exercise actual history access in the workbench job.
    $entry.workbenchClientCache = Test-WorkbenchClientCache $data
    $entry.workbenchStorageRequired = $Variant -eq 'legacy'
    if (!$entry.initialized.bots -or !$entry.initialized.im -or
        ($entry.workbenchStorageRequired -and !$entry.initialized.workbench)) {
      throw 'plugin-not-initialized'
    }
    $entry.median = @{}
    foreach ($role in $roles) {
      $entry.median[$role] = @{}
      foreach ($counter in @('privateBytes','workingBytes','count')) {
        $values=@($entry.samples | ForEach-Object { $_[$role][$counter] } | Sort-Object)
        $entry.median[$role][$counter]=$values[10]
      }
    }
  } finally {
    try {
      # The live handle belongs to our own isolated launch. Never attach to
      # a pre-existing desktop or kill a replacement process by name.
      if (!$app.HasExited) {
        $app.Kill($true)
        if (!$app.WaitForExit(8000)) { throw 'shutdown-timeout' }
      }
    } finally { $app.Dispose() }
  }
  $entry.status='ok'
  $entry.reason=$null
  Save-Report
  Start-Sleep -Seconds 1
}
try {
  if (!$IsWindows -or $env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or
      $env:RUNNER_OS -ne 'Windows' -or $env:RUNNER_ARCH -ne 'X64' -or !$env:RUNNER_TEMP) { throw 'unsupported-runner' }
  $tempPrefix = (Resolve-Path -LiteralPath $env:RUNNER_TEMP).ProviderPath.TrimEnd('\')+'\'
  $Root = Assert-TemporaryPath $Root
  $Profiles = Assert-TemporaryPath $Profiles
  $rootPrefix = $Root.TrimEnd('\')+'\'
  $exe = Assert-TemporaryPath (Join-Path $Root 'DeepSeek Harness.exe')
  $report.reason='incomplete'
  foreach ($name in @('legacy','stable','previous','next')) { Measure-Desktop $name 1 }
  foreach ($name in @('next','previous','stable','legacy')) { Measure-Desktop $name 2 }
  $report.status='ok'
  $report.reason=$null
} catch {
  $reason=$_.Exception.Message
  $report.errorLine=$_.InvocationInfo.ScriptLineNumber
  if ($reason -notin @('unsupported-runner','not-temporary','linked-folder','existing-instance','missing-plugin','plugin-not-initialized',
    'early-exit','window-unavailable','window-unresponsive','invalid-counter','incomplete-tree',
    'sampling-overrun','renderer-changed','process-changed','shutdown-timeout')) { $reason='runner-error' }
  if ($reason -in @('unsupported-runner','window-unavailable','existing-instance')) { $report.status='unavailable' }
  $report.reason=$reason
  if ($report.runs.Count -and $report.runs[-1].status -ne 'ok') {
    $report.runs[-1].stage=$report.runs[-1].reason
    $report.runs[-1].reason=$reason
    $report.runs[-1].status=$report.status
  }
}
Save-Report
if ($report.status -ne 'ok') { exit 1 }
