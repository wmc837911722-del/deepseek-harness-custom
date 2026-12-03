import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, rename, symlink } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'

const root = process.env.DSH_IM_PACKAGE || join(homedir(),'.dsh/profiles/desktop/node_modules/@xmanrui/dsh-im')
const { createHarnessSessionExecutors } = await import(pathToFileURL(join(root,'plugin-src/host/harness-session-coordinator.mjs')))
const { appendInboundFilesToPrompt } = await import(pathToFileURL(join(root,'src/channels/shared/inbound-file.mjs')))

test('WeChat attachments stream exact scoped bytes, ignore supplied paths and retain ordinary staged files', async t => {
  const workspace = await mkdtemp(join(tmpdir(),'dsh-weixin-file-'))
  t.after(() => rm(workspace,{recursive:true,force:true}))
  const chunks = [Buffer.alloc(65536,9), Buffer.alloc(65536,11), Buffer.alloc(3,0)]
  const uploadCalls = []
  const services = { agents:{get:()=>({session:{header:{cwd:workspace}}})}, fileUploads:{
    async uploadStream({sessionId,data,name,signal}) {
      assert.equal(sessionId,'one')
      assert.equal(name,'report.pdf')
      assert.ok(data[Symbol.asyncIterator])
      assert.ok(signal)
      // Replace the path after its creation. Native bytes come from the open original inode.
      const {readdir} = await import('node:fs/promises')
      const [batch] = await readdir(join(workspace,'.dsh-im/inbound'))
      const staging = join(workspace,'.dsh-im/inbound',batch,'01-report.pdf')
      await rename(staging,staging+'.original')
      await symlink('/dev/null',staging)
      const digest = createHash('sha256')
      for await (const chunk of data) digest.update(chunk)
      uploadCalls.push(digest.digest('hex'))
      return {receiptId:'session-one-receipt'}
    }
  }}
  const {fileIngressExecutor} = createHarnessSessionExecutors({get:name=>services[name]})
  const files = [{ name:'../../report.pdf', path:'/dev/null',load:()=>({stream:(async function*(){yield* chunks})()}) }]
  const staged = await fileIngressExecutor({sessionId:'one',files,signal:new AbortController().signal,nativeFiles:true})
  t.after(()=>staged.cleanup())
  assert.deepEqual(uploadCalls,[createHash('sha256').update(Buffer.concat(chunks)).digest('hex')])
  assert.deepEqual(await readFile(join(workspace,staged.files[0].path+'.original')),Buffer.concat(chunks))
  const content = appendInboundFilesToPrompt('read this',staged)
  assert.deepEqual(content.filter(part=>part.type==='file'),[{type:'file',receiptId:'session-one-receipt'}])
  assert.doesNotMatch(content.find(part=>part.text?.includes('<dsh_im_files>')).text,/receipt/)

  // Non-WeChat ingress uses the same workspace behaviour without a native upload.
  const other = await fileIngressExecutor({sessionId:'two',files:[{name:'example.dat',data:Buffer.from('plain')}]})
  t.after(()=>other.cleanup())
  assert.equal(typeof appendInboundFilesToPrompt('ok',other),'string')
  assert.equal(uploadCalls.length,1)
})

test('hosts without native uploads keep workspace-file access for WeChat', async t => {
  const workspace = await mkdtemp(join(tmpdir(),'dsh-weixin-file-old-host-'))
  t.after(() => rm(workspace,{recursive:true,force:true}))
  const {fileIngressExecutor} = createHarnessSessionExecutors({get:()=>undefined})
  const staged = await fileIngressExecutor({sessionId:'old',workspace,nativeFiles:true,files:[{name:'x',data:Buffer.alloc(0)}]})
  t.after(()=>staged.cleanup())
  assert.equal(typeof appendInboundFilesToPrompt('read',staged),'string')
  assert.equal((await readFile(join(workspace,staged.files[0].path))).length,0)
})
