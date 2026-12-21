import { imPackage } from './candidate.mjs';
import assert from 'node:assert/strict'
import { createCipheriv } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'

const root = imPackage
const { extractWeixinFiles, extractWeixinImages } = await import(pathToFileURL(join(root,'src/channels/weixin/weixin-api.mjs')))
const { WeixinHarnessBridge, weixinInboundMessage } = await import(pathToFileURL(join(root,'src/channels/weixin/weixin-bridge.mjs')))
const key = Buffer.alloc(16, 7)
const media = id => ({ encrypt_query_param:id, aes_key:key.toString('base64') })
const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jQioAAAAASUVORK5CYII=', 'base64')
function encryptedResponse(url, data) {
  assert.equal(new URL(url).hostname,'novac2c.cdn.weixin.qq.com')
  const enc = createCipheriv('aes-128-ecb',key,null)
  return Promise.resolve(new Response(Buffer.concat([enc.update(data),enc.final()])))
}
const mockCdn = url => encryptedResponse(url, bytes)

test('a selected one-level quoted image delivers actual decrypted bytes without fetching unrelated references', async () => {
  const quoted = {type:2,image_item:{media:media('quote')}}
  const input = {item_list:[{type:1,text_item:{text:'看引用的图'},ref_msg:{message_item:quoted}},
    {type:1,ref_msg:{message_item:{type:2,image_item:{media:media('other')}}}}]}
  const images = extractWeixinImages(input,{fetchImpl:mockCdn})
  assert.equal(images.length,1)
  assert.match(images[0].name,/quoted/)
  assert.deepEqual(await images[0].load({maxBytes:1024}),bytes)
  const placeholder = {item_list:[{ref_msg:{message_item:{type:2,image_item:{}}}}]}
  assert.equal(extractWeixinImages(placeholder).length,0)
  const [preview] = extractWeixinImages({item_list:[{type:2,image_item:{thumb_media:media('thumb')}}]}, {fetchImpl:mockCdn})
  assert.match(preview.name,/preview/)
  assert.deepEqual(await preview.load({maxBytes:1024}),bytes)
  const [legacy] = extractWeixinImages({item_list:[{image_item:{aeskey:key.toString('hex'),thumb_media:{encrypt_query_param:'thumb'}}}]},{fetchImpl:mockCdn})
  assert.deepEqual(await legacy.load({maxBytes:1024}),bytes)
})

test('untranscribed voice and video originals survive as readable files, and video preview enters the image path', async () => {
  const audio = {type:3,voice_item:{encode_type:6,media:media('voice')}}
  const video = {type:5,video_item:{media:media('video'),thumb_media:media('preview')}}
  const input = {item_list:[audio,video]}
  const files = extractWeixinFiles(input,{fetchImpl:mockCdn})
  assert.equal(files.length,2)
  assert.match(files[0].name,/\.silk$/)
  for (const f of files) {
    const {stream} = await f.load({})
    const chunks = []
    for await (const c of stream) chunks.push(c)
    assert.deepEqual(Buffer.concat(chunks),bytes)
  }
  const images = extractWeixinImages(input,{fetchImpl:mockCdn})
  assert.equal(images.length,1)
  assert.match(images[0].name,/video-preview/)
  assert.deepEqual(await images[0].load({maxBytes:1024}),bytes)
  const spoken = weixinInboundMessage({item_list:[{type:3,voice_item:{text:'转写',media:media('voice')}}]})
  assert.equal(spoken.content,'转写')
  assert.equal(spoken.files.length,1)
})

test('incoming message reaches Harness and receives its result even when typing configuration has not returned', async () => {
  let release, asked = 0
  const sent = [], statuses = [], seen = new Set()
  const gate = new Promise(r=>{release=r})
  const bridge = new WeixinHarnessBridge({
    api:{getConfig:async()=>{await gate;return {typingTicket:'test-ticket'}},sendTyping:async ({status})=>{statuses.push(status)},sendText:async({text})=>{sent.push(text)}},
    baseUrl:'https://ilinkai.weixin.qq.com/',token:'fixture',ownerUserId:'user',
    state:{hasSeen:k=>seen.has(k),markSeen:async k=>{seen.add(k)},sessionFor:()=> 'bound-session'},
    harness:{sessionExists:async()=>true,ask:async()=>{asked++;return 'done'}},
  })
  const turn = bridge.accept({message_id:'input',message_type:1,from_user_id:'user',context_token:'ctx',item_list:[{type:1,text_item:{text:'派单'}}]})
  try {
    await new Promise(resolve=>setImmediate(resolve))
    assert.equal(asked,1)
    assert.deepEqual(sent,['done'])
  } finally { release(); await turn }
  assert.deepEqual(statuses,[])
})

for (const blockedStatus of [1,2]) {
  test(`a stalled typing status ${blockedStatus} allows the final answer to be delivered`,async () => {
    const statuses = [], sent = []
    const typing = Promise.withResolvers(), answer = Promise.withResolvers(), gate = Promise.withResolvers()
    const bridge = new WeixinHarnessBridge({
      api:{
        getConfig:async()=>({typingTicket:'fixture'}),
        sendTyping:async({status})=>{statuses.push(status);if(status===1)typing.resolve();if(status===blockedStatus)await gate.promise},
        sendText:async({text})=>{sent.push(text)},
      },
      baseUrl:'https://ilinkai.weixin.qq.com/',token:'fixture',ownerUserId:'user',
      state:{hasSeen:()=>false,markSeen:async()=>{},sessionFor:()=> 'bound-session'},
      harness:{sessionExists:async()=>true,ask:async()=>answer.promise},
    })
    const turn = bridge.accept({message_id:'input',message_type:1,from_user_id:'user',context_token:'ctx',item_list:[{type:1,text_item:{text:'派单'}}]})
    try {
      await typing.promise
      answer.resolve('result')
      await new Promise(r=>setImmediate(r))
      assert.deepEqual(sent,['result'])
    } finally { gate.resolve(); await turn; await new Promise(r=>setImmediate(r)) }
    assert.deepEqual(statuses,[1,2])
  })
}

const caption = text => ({ type: 1, text_item: { text } })
const photo = { type: 2, image_item: { media: media('photo') } }
const report = id => ({ type: 4, file_item: { file_name: '明细.csv', media: media(id) } })

function mobileBridge(t, harness) {
  const seen = new Set(), replies = [], downloads = []
  const fetchImpl = url => {
    const id = new URL(url).searchParams.get('encrypted_query_param')
    downloads.push(id)
    return encryptedResponse(url, id === 'photo' ? bytes : Buffer.from(id))
  }
  const bridge = new WeixinHarnessBridge({
    baseUrl: 'https://fixture.invalid/', token: 'fixture', ownerUserId: 'owner', botId: 'fixture',
    api: {
      inboundImages: message => extractWeixinImages(message, { fetchImpl }),
      inboundFiles: message => extractWeixinFiles(message, { fetchImpl }),
      sendText: async ({ text }) => { replies.push(text) },
    },
    state: { hasSeen: id => seen.has(id), markSeen: async id => { seen.add(id) }, sessionFor: () => 'home' },
    harness,
  })
  t.after(() => bridge.close())
  return {
    replies, downloads,
    send: (id, ...items) => bridge.accept({
      message_id: id, message_type: 1, from_user_id: 'owner', item_list: items,
    }),
  }
}

test('plain commands and ticket decisions still require their original text shapes', async t => {
  const calls = [], prompts = []
  const { send, replies } = mobileBridge(t, {
    ensureRunning: async () => {},
    sessionExists: async () => true,
    ask: async (_session, prompt) => { prompts.push(prompt); return 'done' },
    answerWeixinTicketApproval: async (...args) => { calls.push(args); return '已确认' },
  })
  const decision = '批准 #A0123456789abcdef'
  await send('status', caption('/status'), caption('另一段'))
  assert.match(replies.at(-1), /连接正常/)
  await send('multi', caption(decision), caption('另一段'))
  await send('attached', caption(decision), report('unused'))
  assert.deepEqual(calls, [])
  await send('plain', caption(decision))
  assert.deepEqual(calls, [['fixture', 'owner', decision]])
  assert.deepEqual(prompts, [])
})

test('mobile files, photos and mixed captions reach session.prompt in order with distinct same-name bytes', async t => {
  const { HarnessClient } = await import(pathToFileURL(join(root, 'src/channels/weixin/harness-client.mjs')))
  const { createHarnessSessionExecutors } = await import(pathToFileURL(join(root, 'plugin-src/host/harness-session-coordinator.mjs')))
  const cwd = await mkdtemp(join(tmpdir(), 'mobile-inbound-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const prompts = [], uploads = [], events = []
  const fileUploads = {
    async uploadStream({ sessionId, data, name }) {
      const chunks = []
      for await (const chunk of data) chunks.push(chunk)
      uploads.push([sessionId, name, Buffer.concat(chunks).toString()])
      return { receiptId: 'receipt-' + uploads.length }
    },
  }
  const { fileIngressExecutor } = createHarnessSessionExecutors({ get: key => key === 'fileUploads' ? fileUploads : undefined })
  class FixtureHost extends HarnessClient {
    async ensureRunning() {}
    async sessionExists() { return true }
    async watchInteractions(_session, { onOpen }) { onOpen() }
    async rpc(method, payload, _timeout, options) {
      if (method === 'workspace.list') return { archivedSessionIds: [] }
      if (method === 'session.list') return { items: [{ sessionId: 'home', cwd }] }
      if (method === 'session.history') return { events }
      assert.equal(method, 'session.prompt')
      const { content } = payload
      const manifest = content.find(part => part.text?.includes('<dsh_im_files>')).text
      const { files } = JSON.parse(manifest.split('<dsh_im_files>')[1].split('</dsh_im_files>')[0])
      const staged = await Promise.all(files.map(file => readFile(join(cwd, file.path))))
      prompts.push({ content, files, staged })
      const turn = prompts.length
      for (const [type, data] of [
        ['turn/start', {}],
        ['user/message', { source: { rpcId: options.rpcId } }],
        ['assistant/message', { step: 1, message: { content: [captionPart('收到')] } }],
        ['turn/end', { reason: 'completed' }],
      ]) events.push({ event: { seq: events.length, type, data: { turn, ...data } } })
      return {}
    }
  }
  const captionPart = text => ({ type: 'text', text })
  const { send, replies } = mobileBridge(t, new FixtureHost({ apiProxy: {}, fileIngressExecutor }))
  await Promise.all([
    send('1', report('first')),
    send('2', photo),
    send('3', caption(' 看图 '), photo, caption('  '), report('second'), caption('核对金额'), report('third'), caption('标出差异')),
    send('3', report('duplicate')),
  ])
  assert.equal(replies.filter(text => text === '收到').length, 3, JSON.stringify(replies))
  assert.deepEqual(prompts.map(p => p.staged), [[Buffer.from('first')], [bytes], [Buffer.from('second'), Buffer.from('third'), bytes]])
  const paths = prompts.flatMap(p => p.files.map(f => f.path))
  assert.equal(new Set(paths).size, 5)
  assert.deepEqual(uploads, ['first', 'second', 'third'].map(id => ['home', '明细.csv', id]))
  assert.deepEqual(prompts.map(p => p.content.filter(c => c.type === 'file').map(c => c.receiptId)),
    [['receipt-1'], [], ['receipt-2', 'receipt-3']])
  assert.deepEqual(prompts[1].content[0], captionPart('请分析这张图片。'))
  assert.deepEqual(prompts[2].content[0], captionPart('看图\n核对金额\n标出差异'))
  for (const { content } of prompts.slice(1)) {
    assert.deepEqual(Buffer.from(content.find(c => c.type === 'image').data, 'base64'), bytes)
  }
})

for (const kind of ['question', 'approval']) {
  test('a pending ' + kind + ' ignores mobile attachments and captions and still accepts the next text reply', async t => {
    const shown = Promise.withResolvers(), finish = Promise.withResolvers()
    const responses = [], tickets = []
    const sessionId = 'home', callId = 'fixture-call'
    const { send, replies, downloads } = mobileBridge(t, {
      sessionExists: async () => true,
      answerWeixinTicketApproval: (...args) => { tickets.push(args) },
      async ask(_session, _prompt, { onInteraction }) {
        await onInteraction({
          kind, sessionId, rpcId: 'fixture-rpc', interactionId: 'fixture-id',
          toolCall: { callId, name: 'write', arguments: {} },
          payload: kind === 'question'
            ? { questions: [{ id: 'field', question: '按哪个字段？' }] }
            : { type: 'approval/requested', sessionId, approvalId: 'fixture-id', callId, toolName: 'write' },
          respond: async result => { responses.push(result) },
        })
        shown.resolve()
        await finish.promise
        return '完成'
      },
    })
    const turn = send('task', caption('检查这份报表'))
    try {
      await shown.promise
      for (const [id, items] of [
        ['caption', [report('unused'), caption('同意')]],
        ['photo', [photo]],
        ['file', [report('unused')]],
        ['decision', [caption('批准 #A0123456789abcdef'), photo]],
      ]) {
        await send(id, ...items)
        assert.deepEqual(responses, [])
        assert.match(replies.at(-1), /附件和文字都未处理.*单独发文字.*重发附件/)
        assert.match(replies.at(-1), kind === 'question' ? /回答当前问题/ : /回复审批/)
      }
      assert.deepEqual(downloads, [])
      assert.deepEqual(tickets, [])
      await send('answer', caption(kind === 'question' ? '含税金额' : '拒绝'))
      assert.equal(responses.length, 1)
      if (kind === 'question') assert.equal(responses[0].value.answer.answers[0].custom, '含税金额')
      else assert.equal(responses[0].value.outcome, 'rejected')
    } finally {
      finish.resolve()
      await turn
    }
  })
}
