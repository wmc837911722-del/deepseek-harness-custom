import assert from 'node:assert/strict'
import { createCipheriv } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'

const root = process.env.DSH_IM_PACKAGE || join(homedir(),'.dsh/profiles/desktop/node_modules/@xmanrui/dsh-im')
const { extractWeixinFiles, extractWeixinImages } = await import(pathToFileURL(join(root,'src/channels/weixin/weixin-api.mjs')))
const { WeixinHarnessBridge, weixinInboundMessage } = await import(pathToFileURL(join(root,'src/channels/weixin/weixin-bridge.mjs')))
const key = Buffer.alloc(16, 7)
const media = id => ({ encrypt_query_param:id, aes_key:key.toString('base64') })
const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jQioAAAAASUVORK5CYII=', 'base64')
function mockCdn(url) {
  assert.equal(new URL(url).hostname,'novac2c.cdn.weixin.qq.com')
  const enc = createCipheriv('aes-128-ecb',key,null)
  return Promise.resolve(new Response(Buffer.concat([enc.update(bytes),enc.final()])))
}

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
