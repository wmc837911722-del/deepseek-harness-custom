import {windowsHome,requirePrivateDirectory} from './home.mjs'
import {createHash} from 'node:crypto'
import {existsSync,readFileSync,writeFileSync,mkdirSync,copyFileSync,constants} from 'node:fs'
import {dirname,join,isAbsolute} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {spawnSync} from 'node:child_process'
import {createInterface} from 'node:readline/promises'

const here=dirname(fileURLToPath(import.meta.url))
const json=p=>JSON.parse(readFileSync(p,'utf8'))
const hash=p=>createHash('sha256').update(readFileSync(p)).digest('hex')
const manifest=json(join(here,'manifest.json'))
const plugin='dsh-plugin-agent-workbench'
const pkg=plugin+'-'+manifest.version+'.tgz'
const exe=join(process.env.DSH_ROOT||'', 'DeepSeek Harness.exe')
const cli=join(dirname(exe),'resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js')
const home=windowsHome(process.env.DSH_HOME)
const profile=join(home,'profiles/desktop')
const installed=join(profile,'node_modules',plugin)
const archive=join(home,'plugin-packages','agent-workbench',manifest.sha256,pkg)

function check(ok,message){if(!ok)throw new Error(message)}
function execute(file,args,extra={}){
  const run=spawnSync(file,args,{windowsHide:true,shell:false,timeout:120000,
    encoding:'utf8',cwd:dirname(exe),env:{...process.env,...extra}})
  if(run.error)throw run.error
  if(run.status!==0)throw new Error('命令返回 '+run.status+' '+(run.stderr||run.stdout||'').slice(-600))
  return run.stdout.trim()
}
function manage(action,params){
  // The manager owns its lock, subprocesses, timeouts and rollback. Let it
  // finish even if waiting for an existing profile operation takes minutes.
  const result=spawnSync(exe,['--expose-internals',cli,'plugin','--profile','desktop',action,...params],{
    cwd:dirname(exe),windowsHide:true,stdio:'inherit',shell:false,env:{
      ...process.env,DSH_HOME:home,ELECTRON_RUN_AS_NODE:'1',npm_config_offline:'true',npm_config_ignore_scripts:'true'
    }
  })
  if(result.error)throw result.error
  check(result.status===0,'请检查 Harness 插件管理器的提示与备份。')
}
function verify(){
  check(existsSync(join(installed,'package.json')),'尚未安装当前工作台')
  const meta=json(join(installed,'package.json'))
  check(meta.name===plugin&&meta.version===manifest.version,'插件版本不同，请使用与已安装版本对应的工具')
  for(const [file,sha] of Object.entries(manifest.files)){
    check(hash(join(installed,file))===sha,'已安装文件校验失败 '+file)
  }
  check(json(join(profile,'package.json')).dsh?.profile?.bundles?.includes(plugin),'工作台未注册到 desktop')
  console.log('工作台 '+manifest.version+' 文件和配置校验通过。')
}
function backup(){
  const dir=join(home,'backups','agent-workbench-'+Date.now())
  mkdirSync(dir,{recursive:true})
  requirePrivateDirectory(dir)
  for(const file of ['package.json','pnpm-lock.yaml','pnpm-workspace.yaml','cordis.yml','cordis.patch.yml']){
    if(existsSync(join(profile,file)))copyFileSync(join(profile,file),join(dir,file),constants.COPYFILE_EXCL)
  }
  console.log('原有配置已备份到 '+dir)
}
async function main(){
  check(process.platform==='win32'&&['arm64','x64'].includes(process.arch),'仅适用于 64 位 Windows')
  check(isAbsolute(exe)&&existsSync(exe)&&isAbsolute(home),'找不到安装目录或 DSH_HOME 无效')
  check(existsSync(join(profile,'package.json')),'请先启动一次 Harness，完成初始化，再从托盘退出')
  requirePrivateDirectory(home)
  check(hash(join(here,pkg))===manifest.sha256,'安装包哈希不匹配，请重新解压')
  const rl=createInterface({input:process.stdin,output:process.stdout})
  let choice
  try {
    console.log('DeepSeek Harness 多助手工作台 '+manifest.version+'  '+process.arch)
    choice=(await rl.question('1 安装或更新   2 已安装版本自检   3 卸载当前版本   其他键退出\n请选择 > ')).trim()
  }finally{rl.close()}
  if(!['1','2','3'].includes(choice))return
  if(choice==='2'){
    verify()
    const {selfcheck}=await import(pathToFileURL(join(installed,'windows/selfcheck.mjs')).href)
    await selfcheck()
    return
  }
  const tasks=execute(join(process.env.SystemRoot,'System32/tasklist.exe'),['/FI','IMAGENAME eq DeepSeek Harness.exe','/FO','CSV','/NH'])
  check(!tasks.toLowerCase().includes('deepseek harness.exe'),'请保存任务并从系统托盘退出 Harness，然后重试。')
  const version=execute(exe,['--expose-internals',cli,'--version'],{ELECTRON_RUN_AS_NODE:'1'})
  check(manifest.hosts.includes(version),'该包尚未适配此宿主版本 '+version)
  const before=json(join(profile,'package.json'))
  if(choice==='1'){
    const meta=join(installed,'package.json')
    if(existsSync(meta)){
      const old=json(meta)
      check(old.name===plugin&&['1.0.0','1.1.0','1.2.0','1.3.0','1.4.0','1.5.0','1.5.1','1.6.0','1.6.1','1.7.0','1.7.1','1.8.0',manifest.version].includes(old.version),'已有其他版本，已停止以免覆盖。')
      if(old.version===manifest.version){verify();return}
    }
    mkdirSync(dirname(archive),{recursive:true})
    if(!existsSync(archive))writeFileSync(archive,readFileSync(join(here,pkg)),{flag:'wx'})
    check(hash(archive)===manifest.sha256,'本地存档校验失败')
    backup()
    manage('add',['--offline','--ignore-scripts',archive])
    verify()
  }else{
    verify()
    backup()
    manage('remove',[plugin])
    const after=json(join(profile,'package.json'))
    check(!after.dependencies?.[plugin]&&!after.dsh?.profile?.bundles?.includes(plugin),'请核对插件是否已移除')
  }
  const after=json(join(profile,'package.json'))
  for(const [key,value] of Object.entries(before.dependencies||{})){
    if(key!==plugin)check(after.dependencies?.[key]===value,'原有依赖发生变化，请核对备份 '+key)
  }
  console.log(choice==='1'?'已安装。重新启动 Harness 即可使用。':'已卸载工作台，保留会话记录。')
}
main().catch(e=>{console.error('未完成。'+e.message);process.exitCode=1})
