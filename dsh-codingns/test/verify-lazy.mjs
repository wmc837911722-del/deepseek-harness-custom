// Installed package test only. No connection is signaled and no account
// settings, disk credentials or relay endpoints are used.
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
import assert from 'node:assert/strict'

const root=resolve(process.argv[2],'data/build/dist/host')
const load=name=>import(pathToFileURL(resolve(root,name+'.js')))
const loaded=new Set()
const hooks=registerHooks({load(url,context,next){
  for(const name of ['werift','yaml','mdast-util-from-markdown']){
    if(url.includes('/node_modules/'+name+'/')) loaded.add(name)
  }
  return next(url,context)
}})
try {
  const relay=await load('relay-tunnel-runtime')
  const skills=await load('cli-adapters/skill-filesystem')
  const {CodexFileCitationNormalizer}=await load('cli-adapters/codex-file-citations')
  const {protectText}=await load('features/session-translation-protection')
  await load('cli-adapters/zcode-update')
  assert.equal(loaded.size,0)
  assert.deepEqual(skills.parseSkillFrontmatter('name: demo\nitems: [1,2]'),{name:'demo',items:[1,2]})
  assert.equal(skills.parseSkillFrontmatter('name: [bad'),null)
  const text=new CodexFileCitationNormalizer()
  const blocks=[...text.push('test **text** [file](/tmp/demo.txt)'),...text.flush()]
  assert.ok(JSON.stringify(blocks).includes('text'))
  protectText('test with `code`')
  assert.deepEqual([...loaded].sort(),['mdast-util-from-markdown','yaml'])
  const identity=await relay.generateHostDtlsIdentity()
  assert.ok(loaded.has('werift'))
  const peer=relay.createWeriftPeerConnectionFactory(identity)({iceServers:[]})
  try { assert.equal(typeof peer.createAnswer,'function') } finally { peer.close() }
} finally { hooks.deregister() }
console.log('Deferred WebRTC, Markdown and YAML load and offline first use verified')
