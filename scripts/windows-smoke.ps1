# Run only on a disposable Windows CI worker. Extract, never install, the pinned vendor client.
$ErrorActionPreference = 'Stop'
$work = Join-Path $env:RUNNER_TEMP ('harness-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $work | Out-Null
$installer = Join-Path $work 'desktop.exe'
$url = 'https://download.deepseek.com/dsh-desk/bin/win-x64/stable/deepseek-harness-0.3.0-rc.4-win-x64.exe'
Invoke-WebRequest -Uri $url -OutFile $installer
$expected = 'bf5ef14186bcc44253f8c718ec3e0f266acc3bf473f91da1e38ee002d1026353953bc016875d2dcc5a8429cf48e375e18bbb94e6bf4c5e96b3c8664402196cd8'
if ((Get-FileHash -Algorithm SHA512 $installer).Hash -ne $expected) { throw 'Unexpected desktop binary' }
& python scripts/windows_payload.py $installer (Join-Path $work 'app.7z')
if ($LASTEXITCODE -ne 0) { throw 'Cannot verify embedded desktop archive' }
$env:DSH_DESKTOP_DIR = Join-Path $work 'app'
& 7z x (Join-Path $work 'app.7z') "-o$env:DSH_DESKTOP_DIR" '-y' | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Cannot extract desktop' }
Expand-Archive -LiteralPath 'dist/DeepSeek-Harness-Windows.zip' -DestinationPath $work
$payload = Join-Path $work 'DeepSeek-Harness-Windows'
$runtime = Join-Path $env:DSH_DESKTOP_DIR 'resources/runtime/primary-runtime/dependencies/node/bin/node.exe'
# Keep fixture data private even on workers with an inherited shared temp ACL.
$private = Join-Path $work 'fixture'
New-Item -ItemType Directory -Path $private | Out-Null
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
& icacls $private '/inheritance:r' '/grant:r' "*$($sid):(OI)(CI)F" | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Cannot prepare isolated fixture' }
$env:TEMP = $private
$env:TMP = $private
& $runtime 'installer/test/desktop.mjs' $payload
if ($LASTEXITCODE -ne 0) { throw 'Desktop round-trip failed' }
foreach ($plugin in @('dsh-plugin-agent-workbench', 'dsh-plugin-codex-cli')) {
    $tgz = Get-ChildItem (Join-Path $payload 'installer') -Filter "$plugin-*.tgz"
    & tar -xzf $tgz.FullName -C $plugin --strip-components 1
    if ($LASTEXITCODE -ne 0) { throw 'Cannot unpack test files' }
}
& $runtime --test dsh-plugin-codex-cli/test/windows.test.mjs dsh-plugin-agent-workbench/test/windows-discover.mjs dsh-plugin-agent-workbench/test/windows-project.mjs dsh-plugin-agent-workbench/test/windows-bridge.mjs
if ($LASTEXITCODE -ne 0) { throw 'Windows plugin checks failed' }
