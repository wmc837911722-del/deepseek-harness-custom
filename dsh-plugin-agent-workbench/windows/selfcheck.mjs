// Run manually on Windows using the desktop's bundled Node. No model or account.
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,rmSync,realpathSync} from 'node:fs'
import {spawn} from 'node:child_process'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {windowsLaunch} from '../terminal/windows-bridge.mjs'
import {createTerminal,discoverAgents} from '../terminal/index.mjs'
import {openPipe} from '../engines/pipe.mjs'
import {inspectProject} from '../project/index.mjs'
import {windowsGit} from '../project/windows.mjs'

async function until(condition,timeout=15000){
  const deadline=Date.now()+timeout
  while(!condition()){
    if(Date.now()>=deadline) throw new Error('自检等待超时')
    await delay(75)
  }
}

async function chatCheck(cwd,env){
  const args=['-e',`
    const {spawn}=require('node:child_process')
    const path=require('node:path')
    const sub=spawn(process.execPath,['-e','setTimeout(()=>{},30000)'],{stdio:'ignore',windowsHide:true})
    process.stdin.on('data',msg=>console.log(JSON.stringify({id:sub.pid,reply:JSON.parse(msg).text,name:path.basename(process.cwd())})))
  `]
  let result, failure
  const pipe=openPipe({command:process.execPath,cwd,env,args},[],msg=>{result=msg},err=>{failure=err})
  try{
    pipe.write({text:'工作台 & | " %PATH% '+String.fromCharCode(92)})
    await until(()=>result||failure)
    if(failure)throw failure
    assert.equal(result.name,cwd.split('\\').at(-1))
    assert.equal(result.reply,'工作台 & | " %PATH% '+String.fromCharCode(92))
    assert.ok(Number.isInteger(result.id)&&result.id>0)
  }finally{
    pipe.close()
    await pipe.drained
  }
  await until(()=>{try{process.kill(result.id,0);return false}catch(e){return e.code==='ESRCH'}},3000)
}

// A synthetic console child verifies that the terminal is a real TTY,
// receives UTF-8 and a resize, and returns its exit code.
async function ttyCheck(cwd,env){
  const {terminalData,terminalSize}=await import('../terminal/windows-bridge.mjs')
  const script=join(cwd,'terminal-probe.cjs')
  writeFileSync(script,`
    if(!process.stdout.isTTY)process.exit(21)
    if(!process.stdin.isTTY)process.exit(22)
    if(!process.stderr.isTTY)process.exit(23)
    process.on('uncaughtException',()=>process.exit(24))
    process.stdin.setRawMode(true)
    process.stdin.setEncoding('utf8')
    let data=''
    process.stdin.on('data',s=>{data+=s})
    process.stdin.resume()
    console.log('START')
    // Windows does not always deliver SIGWINCH. Read the console dimensions
    // after refreshing Node 24’s cached window size.
    const timeout=setTimeout(()=>process.exit(data.includes('中文')?26:25),10000)
    const tick=setInterval(()=>{
      if(!data.includes('中文'))return
      process.stdout._refreshSize?.()
      const [width,height]=process.stdout.getWindowSize()
      if(width!==108 || height!==32)return
      clearTimeout(timeout)
      clearInterval(tick)
      console.log('TTY_OK')
      setTimeout(()=>process.exit(17),100)
    },150)
  `,{flag:'wx'})
  const launch=windowsLaunch('pty',process.execPath,[script],80,24)
  const proc=spawn(launch.exe,launch.args,{cwd,env,windowsHide:true,stdio:'pipe'})
  const end=new Promise(resolve=>proc.once('close',resolve))
  let output='',error
  proc.on('error',e=>{error=e})
  proc.stdin.on('error',e=>{error=e})
  proc.stdout.setEncoding('utf8').on('data',s=>{output=(output+s).slice(-8192)})
  let bridgeError=false
  proc.stderr.on('data',()=>{bridgeError=true})
  async function checkExit(expected) {
    const code=await end
    const stage=({21:'stdout',22:'stdin',23:'stderr',24:'child error',25:'UTF-8 input',26:'resize',125:'bridge'})[code]
    assert.equal(code,expected,'ConPTY '+(stage||'unexpected exit')+' code='+code+' bridgeError='+bridgeError)
  }
  try{
    await until(()=>error||proc.exitCode!==null||output.includes('START'))
    if(error)throw error
    if(proc.exitCode!==null)await checkExit(17)
    assert.ok(output.includes('START'),'ConPTY missing START')
    proc.stdin.write(terminalSize(Buffer.from([0,108,0,32])))
    proc.stdin.write(terminalData('中文'))
    await until(()=>error||proc.exitCode!==null)
    if(error)throw error
    await checkExit(17)
    assert.ok(output.includes('TTY_OK'),'ConPTY missing TTY_OK')
  }finally{
    if(proc.exitCode===null) proc.kill()
    await end
  }
}

export async function selfcheck(){
  assert.equal(process.platform,'win32','仅在 Windows 本机运行')
  const temp=mkdtempSync(join(tmpdir(),'DSH 测试 & files-'))
  try{
    const root=realpathSync.native(temp)
    const agents=discoverAgents()
    for(const a of agents) console.log(a.name+'  '+(a.chat?'聊天 ':'')+(a.terminal?'终端 ':'')+(a.reason||''))
    const shell=agents.find(a=>a.id==='shell')
    assert.ok(shell.terminal,shell.reason)
    const env={...shell.env,HOME:root,USERPROFILE:root}
    writeFileSync(join(root,'演示.txt'),'项目内容')
    assert.equal((await inspectProject(root,{action:'read',path:'演示.txt'})).text,'项目内容')
    console.log('通过 · 中文和空格目录、文件预览')
    console.log((await windowsGit())?'已检测到 Git for Windows':'未检测到 Git for Windows，Git 预览不可用')
    await chatCheck(root,env)
    console.log('通过 · 模拟聊天数据和作业对象子进程回收')
    await ttyCheck(root,env)
    console.log('通过 · 原生伪终端、调整尺寸、中文输入和退出状态')
    let output='',exited=false,code
    const term=createTerminal({...shell,agent:'shell',cwd:root,emit:e=>{
      if(e.type==='pty')output=(output+e.text).slice(-16384)
      if(e.type==='exit'){exited=true;code=e.code}
    }})
    try {
      term.write("Write-Output ('DSH_'+'SHELL_OK'); exit 13\r")
      await until(()=>exited)
      assert.equal(code,13)
      assert.match(output,/DSH_SHELL_OK/)
      console.log('通过 · PowerShell 本机终端')
    } finally {await term.dispose()}
  }finally{
    rmSync(temp,{force:true,recursive:true,maxRetries:4})
  }
}
