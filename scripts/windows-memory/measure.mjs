import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(import.meta.url)
const count = 31
const digest = value => createHash('sha256').update(value).digest('hex')
const positive = n => Number.isSafeInteger(n) && n > 0
const mib = bytes => (bytes / 1048576).toFixed(2)
class MeasurementError extends Error {}
function check(condition, message) {
  if (!condition) throw new MeasurementError(message)
}

// No paths interpolated into PowerShell code. Keep process identity in memory
// only, and transmit numeric counters, never command lines or window titles.
const command = String.raw`
$ErrorActionPreference = 'Stop'
$session = [System.Diagnostics.Process]::GetCurrentProcess().SessionId
for ($i = 0; $i -lt ${count}; $i++) {
  if ($i) { Start-Sleep -Milliseconds 1000 }
  $group = @(Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue |
    Where-Object { $_.SessionId -eq $session -and $_.Path -eq $env:DSH_MEMORY_EXE })
  if (!$group.Count) { exit 2 }
  $main = @($group | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero })
  if ($main.Count -ne 1) { exit 3 }
  $started = ([DateTimeOffset]$main[0].StartTime).ToUnixTimeMilliseconds()
  if ($started -le [long]$env:DSH_MEMORY_PREVIOUS_END) { exit 4 }
  $privateBytes = 0L
  $workingBytes = 0L
  foreach ($p in $group) {
    if ($p.PrivateMemorySize64 -le 0 -or $p.WorkingSet64 -le 0) { exit 5 }
    $privateBytes += $p.PrivateMemorySize64
    $workingBytes += $p.WorkingSet64
  }
  [pscustomobject]@{
    at = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    main = $main[0].Id
    started = $started
    processes = $group.Count
    privateBytes = $privateBytes
    workingBytes = $workingBytes
  } | ConvertTo-Json -Compress
}`

const restart = '请在升级前测量完成后完全退出客户端，再重新打开进行升级后测量。'
const incomplete = '采样不完整或间隔异常。请保持电脑唤醒、客户端主窗口打开，重新测量。'
function capture(exe, previousEnd) {
  const system = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0')
  const result = spawnSync(join(system, 'powershell.exe'), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command], {
    cwd: system, windowsHide: true, timeout: 65000, encoding: 'utf8',
    env: { ...process.env, PSModulePath: join(system, 'Modules'), DSH_MEMORY_EXE: exe, DSH_MEMORY_PREVIOUS_END: String(previousEnd) },
  })
  const errors = {
    2: '未找到指定安装目录中的客户端。请先启动并检查 DSH_DESKTOP_DIR。',
    3: '无法唯一识别主进程。请保持一个客户端实例的主窗口可见。',
    4: restart, 5: incomplete,
  }
  check(!result.error && result.status === 0, errors[result.status] ?? 'Windows PowerShell 读取进程失败或超时，请检查系统权限和可用性。')
  try { return result.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line)) }
  catch { throw new MeasurementError(incomplete) }
}

export function summarize(samples) {
  check(Array.isArray(samples) && samples.length === count, incomplete)
  for (const [i, row] of samples.entries()) {
    check(row && [row.at, row.processes, row.privateBytes, row.workingBytes].every(positive), incomplete)
    const gap = i && row.at - samples[i - 1].at
    if (i) check(gap >= 800 && gap <= 2500, incomplete)
  }
  const median = key => samples.map(row => row[key]).sort((a, b) => a - b)[Math.floor(count / 2)]
  return { processes: median('processes'), privateBytes: median('privateBytes'), workingBytes: median('workingBytes') }
}

export function measure(phase, exe, folder, sample = capture) {
  check(phase === 'before' || phase === 'after', '请选择 Measure-Before.cmd 或 Measure-After.cmd。')
  const installation = digest(exe.toLowerCase())
  mkdirSync(folder, { recursive: true })
  let baseline, before, previousEnd = 0
  if (phase === 'after') {
    baseline = readdirSync(folder).filter(name => /^before-\d{13}\.json$/.test(name)).sort().at(-1)
    check(baseline, '未找到升级前数据。请先在同一目录运行 Measure-Before.cmd。')
    const data = JSON.parse(readFileSync(join(folder, baseline), 'utf8'))
    check(data?.phase === 'before' && data.installation === installation, '升级前数据与当前安装目录不匹配。')
    before = summarize(data.samples)
    previousEnd = data.samples.at(-1).at
  }
  const frames = sample(exe, previousEnd)
  check(Array.isArray(frames) && frames.length === count, incomplete)
  const samples = frames.map(row => {
    check(row && positive(row.main) && positive(row.started) && row.started <= row.at, incomplete)
    check(row.main === frames[0].main && row.started === frames[0].started, '采样期间主进程发生变化，请重新测量。')
    check(row.started > previousEnd, restart)
    const { at, processes, privateBytes, workingBytes } = row
    return { at, processes, privateBytes, workingBytes }
  })
  const median = summarize(samples)
  const report = { phase, installation, samples, median }
  if (before) {
    const delta = { privateBytes: median.privateBytes - before.privateBytes, workingBytes: median.workingBytes - before.workingBytes }
    Object.assign(report, { baseline, before, delta })
  }
  const file = phase + '-' + samples[0].at + '.json'
  writeFileSync(join(folder, file), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
  return { file, ...report }
}

function show(label, row) {
  console.log(label, '私有提交量', mib(row.privateBytes), 'MiB，工作集之和', mib(row.workingBytes), 'MiB')
}

if (process.argv[1] && resolve(process.argv[1]) === script) {
  try {
    check(process.platform === 'win32', '请在 Windows 电脑上运行本脚本。')
    const exe = realpathSync.native(join(process.env.DSH_DESKTOP_DIR, 'DeepSeek Harness.exe'))
    console.log('正在采样约 30 秒，请保持当前页面和窗口状态，不要发起新任务。')
    const result = measure(process.argv[2]?.toLowerCase(), exe, join(dirname(script), 'results'))
    if (result.before) show('升级前', result.before)
    show(result.before ? '升级后' : '升级前', result.median)
    if (result.delta) show('变化（负值为减少）', result.delta)
    console.log('本轮进程数中位数', result.median.processes, '，已保存到 results/' + result.file)
  } catch (error) {
    console.error('未完成。' + (error instanceof MeasurementError ? error.message : '请检查安装路径、升级前数据及解压目录读写权限。'))
    process.exitCode = 1
  }
}
