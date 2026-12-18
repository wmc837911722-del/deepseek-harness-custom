import { build } from 'esbuild'
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
const out = await build({
  entryPoints:['ui/client.jsx'], bundle:true, write:false, outdir:'dist', platform:'browser',
  loader:{'.svg':'dataurl','.png':'dataurl'},
  format:'cjs', target:'chrome126', minify:true, external:['react','react-dom'],
  define:{'process.env.NODE_ENV':'"production"'}, legalComments:'inline'
})
const data = ext => out.outputFiles.find(f=>f.path.endsWith(ext)).text
const css = data('.css')
const code = data('.js')
const plugin = `window.__ModuleLoader__.load({id:"dsh-plugin-agent-workbench",factory(require){
const module={exports:{}}, exports=module.exports;
${code}
const {Menu,FishLogo}=require("@deepseek-ai/dsh-client-ui-primitives/client");
return module.exports.plugin(${JSON.stringify(css)},Menu,FishLogo);
}});`
mkdirSync('dist',{recursive:true})
writeFileSync('dist/client.js', plugin)
const licenses = ['@xterm/xterm','@xterm/addon-fit','lucide-react'].map(name=>{
  const file = ['LICENSE','LICENSE.md','LICENSE.txt'].map(n=>'node_modules/'+name+'/'+n).find(f=>existsSync(f))
  return name+'\n'+readFileSync(file,'utf8')
})
licenses.push(readFileSync('ui/brands/SOURCES.txt','utf8'))
writeFileSync('dist/licenses.txt',licenses.join('\n\n'))
