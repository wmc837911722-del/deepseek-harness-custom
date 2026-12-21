import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join, win32 } from 'node:path'
import { link, mkdtemp, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { codex } from '../core.mjs'
import { leaseWindowsLogin, windowsCli, windowsJob } from '../windows.mjs'
import { startCli } from '../transport.mjs'

const user = 'C:\\Users\\测试 用户'
const resources = 'D:\\Program Files\\DeepSeek Harness\\resources'
const node = win32.join(resources, 'runtime/primary-runtime/dependencies/node/bin/node.exe')
const root = win32.join(user, 'AppData/Roaming/npm/node_modules/@openai/codex')
const script = win32.join(root, 'bin/codex.js')

test('Codex Windows accepts only fixed installation locations and the declared npm entry', async () => {
  const candidates = new Set([node,'D:\\repo\\codex.exe'])
  const env = {PATH:'.;D:\\repo',LOCALAPPDATA:'\\\\server\\remote',ProgramFiles:'D:\\bad;D:\\repo'}
  let info = {name:'@openai/codex',bin:{codex:'./bin/codex.js'}}
  const io = {user,env,resources,isExe:path=>candidates.has(path),
    isFile:path=>path===script,manifest:path=>path===win32.join(root,'package.json') ? info : undefined}
  assert.deepEqual(await windowsCli(undefined,io),{command:node,args:[script]})
  info = { name: '@openai/codex', bin: { codex: 'bin/codex.js', other: 'x'.repeat(131072) },
    get readme() { throw new Error('unrelated metadata should not be serialized') } }
  assert.deepEqual(await windowsCli(undefined,io),{command:node,args:[script]})
  info = {name:'@openai/codex',bin:'./bin/codex.js'}
  assert.deepEqual(await windowsCli(undefined,io),{command:node,args:[script]})
  for (const data of [undefined,{name:'@openai/codex',bin:{other:'bin/codex.js'}},
      {name:'@openai/codex',bin:{codex:['bin/codex.js']}},{name:'other',bin:'bin/codex.js'},{name:'@openai/codex',bin:'../test.js'}]) {
    info = data
    await assert.rejects(windowsCli(undefined,io),{code:'INVALID_CONFIG'})
  }
  const local = win32.join(user,'.local/bin/codex.exe')
  candidates.add(local)
  assert.deepEqual(await windowsCli(undefined,io),{command:local})
  for (const bad of ['codex.exe','C:codex.exe','C:\\Temp\\codex.cmd','C:\\Temp\\..\\bad.exe',
      'C:\\bad.exe:ads.exe','\\\\server\\tool.exe','C:\\NUL\\codex.exe']) {
    await assert.rejects(windowsCli(bad,{...io,isExe:()=>true}),{code:'INVALID_CONFIG'})
  }
})

test('Windows Job Object receives literal arguments and both architectures from the package', async () => {
  for (const [arch,machine] of [['x64',0x8664],['arm64',0xaa64]]) {
    const args = ['-c', 'a&b "%PATH%"', 'C:\\中文 & work\\', '-']
    const launch = windowsJob({command:node,args:[script]},args,arch)
    assert.deepEqual(launch.args,['raw',String(process.pid),'0','0',node,script,...args])
    assert.ok(launch.file.endsWith('dsh-bridge-'+arch+'.exe'))
    const pe = await readFile(launch.file)
    assert.equal(pe.readUInt16LE(),0x5a4d)
    assert.equal(pe.readUInt16LE(pe.readUInt32LE(60)+4),machine)
  }
  assert.throws(()=>windowsJob(node,[],'ia32'),{code:'INVALID_CONFIG'})
  assert.ok((await readFile(new URL('../dist/windows-licenses.txt',import.meta.url),'utf8')).includes('golang.org/x/sys'))
  assert.equal(typeof (await import('../dist/windows-home.mjs')).requirePrivateDirectory,'function')
})

test('Codex image normalization is platform-specific, with no ADS or device paths', () => {
  const normalize = (path,windows) => codex('rpc',{op:'normalize',input:[{type:'localImage',path}],windows})
  for (const path of ['C:\\临时 目录\\image-1.png','d:/temp/image.webp']) {
    assert.equal(normalize(path,true)[0].path,path)
    assert.throws(()=>normalize(path,false),{code:'INVALID_REQUEST'})
  }
  for (const path of ['/tmp/a.png','C:\\temp\\a.png:payload.png','\\\\server\\a.png','C:relative.png','C:\\temp\\NUL.jpg']) {
    assert.throws(()=>normalize(path,true),{code:'INVALID_REQUEST'})
  }
  assert.equal(normalize('/tmp/a.png',false)[0].path,'/tmp/a.png')
})

test('Windows local login is released only after both lanes close, without overwriting a replacement', async t => {
  const dir = await mkdtemp(join(tmpdir(),'DSH login-'))
  t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:4}))
  const source = join(dir,'source.json')
  const dest = join(dir,'auth.json')
  const acquire = () => leaseWindowsLogin(source,dest)
  assert.equal(await acquire(),undefined)
  await writeFile(source,'{}')
  const [a,b] = await Promise.all([acquire(),acquire()])
  a()
  a()
  assert.equal((await stat(dest)).nlink,2)
  await unlink(source)
  await assert.rejects(acquire(),{code:'INVALID_CONFIG'})
  b()
  await assert.rejects(stat(dest),{code:'ENOENT'})
  await writeFile(source,'{}')
  const close = await acquire()
  await unlink(dest)
  await writeFile(dest,'{"new":true}')
  close()
  assert.equal(await readFile(dest,'utf8'),'{"new":true}')
  await assert.rejects(acquire(),{code:'INVALID_CONFIG'})
  await unlink(dest)
  await link(source,dest)
  const release = await acquire()
  release()
  assert.equal((await stat(dest)).nlink,2)
})

if (process.platform==='win32') {
  test('native Windows raw bridge keeps stdin EOF as input completion and reaps descendants', {timeout:20000}, async t => {
    const dir = await mkdtemp(win32.join(tmpdir(),'DSH 进程 & job-'))
    t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:4}))
    const controller = new AbortController()
    const launch = code => startCli(process.execPath,['-e',code],dir,
      {SystemRoot:process.env.SystemRoot},controller.signal,{reapGroupOnClose:true})
    const first=launch("let s=''; process.stdin.setEncoding('utf8').on('data',c=>s+=c).on('end',()=>console.log(s))")
    let output=''
    first.child.stdout.setEncoding('utf8').on('data',data=>{output+=data})
    first.child.stderr.resume()
    first.child.stdin.end('中文 & %PATH%')
    assert.equal(await first.closed,0)
    assert.equal(output.trim(),'中文 & %PATH%')
    const next=launch("const c=require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},30000)'],{stdio:'ignore'}); console.log(c.pid); setTimeout(()=>{},30000)")
    let pid
    next.child.stderr.resume()
    next.child.stdout.once('data',buf=>{pid=Number(buf.toString().trim());controller.abort()})
    await next.closed
    assert.ok(Number.isInteger(pid)&&pid>0)
    const deadline=Date.now()+3000
    for (;;) {
      try {process.kill(pid,0)} catch (e){assert.equal(e.code,'ESRCH'); break}
      assert.ok(Date.now()<deadline,'child remained after job cancellation')
      await new Promise(resolve=>setTimeout(resolve,50))
    }
  })
}
