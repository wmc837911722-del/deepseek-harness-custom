import {test} from 'node:test'
import assert from 'node:assert/strict'
import {bridgePath,windowsLaunch,terminalData,terminalSize} from '../terminal/windows-bridge.mjs'
import {selfcheck} from '../windows/selfcheck.mjs'

test('Windows launches fixed native bridges without interpreting arguments',()=>{
  const program='C:\\Program Files\\工具 & more\\node.exe'
  for(const arch of ['arm64','x64']){
    const args=['C:\\代码 & 测试\\bin.js','--model','a/b','%PATH%','trailing\\']
    const launch=windowsLaunch('chat',program,args,0,0,arch)
    assert.equal(launch.exe,bridgePath(arch))
    assert.ok(launch.exe.endsWith('dsh-bridge-'+arch+'.exe'))
    assert.deepEqual(launch.args,['chat',String(process.pid),'0','0',program,...args])
    assert.deepEqual(windowsLaunch('pty',program,[],80,24,arch).args,['pty',String(process.pid),'80','24',program])
  }
  assert.throws(()=>windowsLaunch('chat',program,[],0,0,'ia32'))
  for(const bad of ['helper.exe','D:relative.exe','C:\\evil.cmd','\\\\server\\app.exe','\\\\?\\C:\\run.exe']){
    assert.throws(()=>windowsLaunch('chat',bad,[],0,0,'x64'))
  }
})
test('Windows terminal input preserves UTF-8 and arbitrary control characters with separate resize frames',()=>{
  const input=terminalData('中\x03\r')
  assert.equal(input.toString('hex'),'0100000005e4b8ad030d')
  assert.equal(terminalSize(Buffer.from([0,140,0,39])).toString('hex'),'0200000004008c0027')
})
if(process.platform==='win32'){
  test('Windows native Job, ConPTY, PowerShell and file checks',{timeout:60000},selfcheck)
}
