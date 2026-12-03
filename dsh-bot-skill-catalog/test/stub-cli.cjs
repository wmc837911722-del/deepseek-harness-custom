#!/usr/bin/env node
const {readFileSync, writeFileSync} = require('node:fs')
const {join} = require('node:path')
const {createInterface} = require('node:readline')
const emit = value => console.log(JSON.stringify(value))
const args = process.argv.slice(2)
if (args[0] === 'app-server') {
  createInterface({input:process.stdin}).on('line', line => {
    const {id, method} = JSON.parse(line)
    if (method === 'initialize') emit({id,result:{}})
    if (method === 'model/list') emit({id,result:{data:[{
      model:'fixture',displayName:'Fixture',supportedReasoningEfforts:[],inputModalities:['text'],
    }],nextCursor:null}})
  })
} else if (args[0] === 'debug') {
  emit({models:[{slug:'fixture',tool_mode:'direct',shell_type:'disabled',experimental_supported_tools:[],input_modalities:['text']}]})
} else if (args[0] === '--no-daemon' && args.includes('exec')) {
  const {conversation} = JSON.parse(readFileSync(0,'utf8'))
  const label = conversation.flatMap(m => m.content ?? []).findLast(b => b.text?.startsWith('probe:'))?.text.slice(6)
  if (!/^[a-zA-Z0-9_-]+$/.test(label ?? '')) throw Error('Missing test label')
  writeFileSync(join(__dirname,'wire-'+label+'.json'),JSON.stringify(conversation))
  writeFileSync(join(__dirname,'instructions-'+label+'.txt'),readFileSync('instructions.md'),{mode:0o600})
  const needsLoad = label === 'new-panel' && !conversation.some(m => m.role==='tool' &&
    m.content?.some(b => b.text?.includes('New worker trusted long body')))
  const reply = needsLoad
    ? {text:'',toolCalls:[{name:'skill',arguments:'{"name":"fixture-contact-long-skill"}'}]}
    : {text:'Verified',toolCalls:[]}
  writeFileSync(args[args.indexOf('--output-last-message')+1],JSON.stringify(reply))
  emit({type:'turn.completed'})
} else {
  throw Error('Unexpected CLI operation')
}
