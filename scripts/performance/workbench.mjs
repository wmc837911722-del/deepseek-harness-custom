// Run the real packaged host and the packaged client under jsdom in separate
// child processes. Only synthetic tabs are used. This does not measure GPU use.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'

const [root,output]=process.argv.slice(2)
const names=['legacy','stable','previous','next']
const directory=v=>resolve(root,v,'profiles/desktop/node_modules/dsh-plugin-agent-workbench')
const result={node:process.version,platform:process.platform,arch:process.arch,versions:{},ui:[],host:[]}
for (const name of names) {
  const read=f=>readFileSync(join(directory(name),f))
  const hash=f=>createHash('sha256').update(read(f)).digest('hex')
  result.versions[name]={version:JSON.parse(read('package.json')).version,ui:hash('dist/client.js'),host:hash('host.mjs')}
}
const home=mkdtempSync(join(tmpdir(),'workbench-trial-'))
try {
  const env={...process.env,HOME:home,USERPROFILE:home,DSH_HOME:home,NODE_ENV:'production',DSH_TELEMETRY_MODE:'OFF'}
  for(let i=0;i<8;i++) {
    const order=names.slice(i%names.length).concat(names.slice(0,i%names.length))
    for (const side of Math.floor(i/names.length)%2 ? order.reverse() : order) {
      for (const [key,script] of [['ui','renderer.cjs'],['host','histories.mjs']]) {
        const sample=JSON.parse(execFileSync(process.execPath,[
          '--expose-gc',join(import.meta.dirname,script),side,directory(side),i===0?"long":"quick"
        ],{env,cwd:home,timeout:60000,encoding:'utf8'}))
        assert.equal(sample.side,side)
        result[key].push(sample)
      }
    }
    writeFileSync(output,JSON.stringify(result,null,2))
  }
} finally { rmSync(home,{recursive:true,force:true}) }
