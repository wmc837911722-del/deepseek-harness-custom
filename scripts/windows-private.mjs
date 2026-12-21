// Only synthetic, disposable files under the Windows CI fixture.
import {execFileSync} from 'node:child_process'
import {join,basename} from 'node:path'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {pathToFileURL} from 'node:url'
import assert from 'node:assert/strict'
import {requirePrivateDirectory} from '../dsh-plugin-agent-workbench/windows/setup/home.mjs'

assert.equal(process.platform,'win32')
assert.match(basename(tmpdir()),/^harness-private-[0-9a-f-]{36}$/i)
const grantRead = p => execFileSync(join(process.env.SystemRoot,'System32/icacls.exe'),
  [p,'/grant','*S-1-1-0:R'],{stdio:'pipe'})
const dir=mkdtempSync(join(tmpdir(),'测试 & [data] '))
try {
  const file=join(dir,'session.json')
  writeFileSync(file,'{}')
  requirePrivateDirectory(dir,true)
  grantRead(file)
  assert.throws(()=>requirePrivateDirectory(dir,true),/（shared）/)
  requirePrivateDirectory(dir)
  if (process.argv[2]) {
    const {openLedger}=await import(pathToFileURL(join(process.argv[2],'plugin-src/host/weixin-ticket-replies/ledger.mjs')))
    openLedger(dir).close()
    openLedger(dir).close()
    grantRead(join(dir,'deliveries.sqlite3'))
    assert.throws(()=>openLedger(dir),/ledger privacy/)
  }
  grantRead(dir)
  assert.throws(()=>requirePrivateDirectory(dir),/（shared）/)
  console.log('Private directory accepted, shared access rejected')
} finally { rmSync(dir,{recursive:true,force:true}) }
