import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { build } from 'esbuild'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { JSDOM } from 'jsdom'

test('assistant marks use the host whale and the bundled product assets',async()=>{
  const {outputFiles}=await build({entryPoints:['ui/common.jsx'],bundle:true,write:false,
    loader:{'.svg':'dataurl','.png':'dataurl'},format:'cjs',platform:'browser',external:['react','react-dom']})
  const module={exports:{}}
  Function('module','exports','require',outputFiles[0].text)(module,module.exports,createRequire(import.meta.url))
  const {Logo,setHarnessLogo}=module.exports
  setHarnessLogo(()=>React.createElement('svg',{'data-whale':''}))
  const mark=agent=>JSDOM.fragment(renderToStaticMarkup(React.createElement(Logo,{agent})))
  assert.ok(mark('dsh').querySelector('svg[data-whale]'))
  assert.equal(mark('unknown').childElementCount,0)
  const sources={codex:['codex.png'],claude:['claude-code.png'],gemini:['gemini-cli.png'],
    opencode:['opencode-light.svg','opencode-dark.svg'],codebuddy:['codebuddy.svg'],workbuddy:['workbuddy.svg']}
  for(const [agent,files] of Object.entries(sources)){
    const images=mark(agent).querySelectorAll('img')
    assert.equal(images.length,files.length)
    for(const [i,file] of files.entries()){
      const src=images[i].getAttribute('src')
      assert.ok(src.startsWith('data:image/'))
      const bytes=Buffer.from(await (await fetch(src)).arrayBuffer())
      const expected=readFileSync(new URL('../ui/brands/'+file,import.meta.url))
      assert.ok(bytes.equals(expected),agent+' must load '+file)
    }
  }
})
