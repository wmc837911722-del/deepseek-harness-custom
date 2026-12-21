import { spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import { createInterface } from 'node:readline/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { existsSync } from 'node:fs'
import { windowsHome } from '../dsh-plugin-agent-workbench/windows/setup/home.mjs'
import { manage } from './manager.mjs'

const bundle = dirname(fileURLToPath(import.meta.url))
const win = process.platform === 'win32'
const root = process.env.DSH_DESKTOP_DIR || ''
const exe = join(root,win?'DeepSeek Harness.exe':'Contents/MacOS/DeepSeek Harness')
const resources = join(root,win?'resources':'Contents/Resources')
const cli = join(resources,'app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js')
function run(file,args,options={}) {
  const child = spawnSync(file,args,{cwd:dirname(exe),windowsHide:true,encoding:'utf8',
    timeout:15000,maxBuffer:8*1024*1024,...options})
  if (child.error || child.status!==0) throw new Error('命令执行失败。请检查客户端版本、依赖下载和安装日志。')
  return child.stdout?.trim()
}
function busy() {
  if (win) {
    const tasklist = join(process.env.SystemRoot,'System32/tasklist.exe')
    return run(tasklist,['/FI','IMAGENAME eq DeepSeek Harness.exe','/FO','CSV','/NH'])
      .toLowerCase().includes('deepseek harness.exe')
  }
  return run('/bin/ps',['-A','-o','comm=']).split('\n').some(name=>
    /(?:^|\/)DeepSeek Harness(?: Helper(?: \([^)]+\))?)?$/.test(name.trim()))
}
function desktop(args,home,mutate=false) {
  return run(exe,['--expose-internals',cli,...args],{
    stdio:mutate?'inherit':'pipe',timeout:mutate?0:15000,
    env:{...process.env,DSH_HOME:home,DSH_TELEMETRY_MODE:'OFF',ELECTRON_RUN_AS_NODE:'1',
      npm_config_ignore_scripts:'true',npm_config_prefer_offline:'true'},
  })
}
async function updates(){
  const url='https://github.com/wmc837911722-del/deepseek-harness-custom/releases/latest'
  try{
    const response=await fetch('https://api.github.com/repos/wmc837911722-del/deepseek-harness-custom/releases/latest',
      {signal:AbortSignal.timeout(5000),redirect:'error'})
    if (!response.ok) throw new Error()
    const {tag_name}=await response.json()
    if (!/^v\d+\.\d+\.\d+$/.test(tag_name)) throw new Error()
    console.log('GitHub 最新发布',tag_name,url)
  }catch{ console.log('未能在线获取版本，可访问',url) }
}
export async function launch(action, isBusy=busy) {
  const raw=(process.env.DSH_HOME||'').replace(/^~(?=\/|$)/,homedir())
  const home=win?windowsHome(process.env.DSH_HOME):raw||join(homedir(),'.dsh')
  if (!isAbsolute(root)||!existsSync(exe)) throw new Error('请先安装官方 DeepSeek Harness Desktop。')
  if (action!=='rollback' && !existsSync(join(home,'profiles/desktop/package.json')))
    throw new Error('请先启动一次 DeepSeek Harness Desktop 完成初始化，然后完全退出再运行安装器。')
  const version=desktop(['--version'],home)
  console.log('DeepSeek Harness',version,process.platform,process.arch)
  const report=manage(action,{home,bundle,platform:process.platform,arch:process.arch,version,busy:isBusy,
    install(paths) {
      console.log('正在通过官方插件管理器安装，首次使用可能需要联网下载依赖，请等待完成。')
      desktop(['plugin','--profile','desktop','add','--ignore-scripts',...paths],home,true)
    }})
  const states={install:'待安装',upgrade:'可更新',healthy:'正常',repair:'需修复',conflict:'版本冲突'}
  for(const row of report.rows||[]) console.log(row.name,row.installed||'—','→',row.target,states[row.state])
  if(action==='status'){
    console.log('备份状态',report.phase)
    await updates()
    if (process.stdin.isTTY) {
      const rl=createInterface({input:process.stdin,output:process.stdout})
      let choice
      try { choice=(await rl.question('1 安装或修复此版本    2 回滚上次安装    回车退出  > ')).trim() }
      finally { rl.close() }
      if (choice==='1' || choice==='2') return launch(choice==='1'?'install':'rollback',isBusy)
    }
    if(report.changes.length||report.blocked.length||['pending','restoring'].includes(report.phase)) process.exitCode=1
  } else console.log({committed:'安装和校验完成。',unchanged:'全部插件均已安装并通过校验。',restored:'已恢复安装前的插件和配置。'}[report.phase],
    '请重新打开 Harness。')
  return report
}
if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  try { await launch(process.argv[2]) }
  catch(error) { console.error('未完成。'+error.message); process.exitCode=1 }
}
