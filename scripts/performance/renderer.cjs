const {readFileSync}=require('node:fs')
const {createRequire}=require('node:module')
const {runInNewContext}=require('node:vm')
const assert=require('node:assert/strict')
const side=process.argv[2]
const {resolve}=require('node:path')
const req=createRequire(resolve(__dirname,'../../dsh-plugin-agent-workbench/build.mjs'))
const {JSDOM}=req('jsdom')
const {window}=new JSDOM('<div id="root"></div>',{url:'http://localhost/',pretendToBeVisual:true})
Object.assign(globalThis,{window,document:window.document,IS_REACT_ACT_ENVIRONMENT:true})
const React=req('react')
const ReactDOM=req('react-dom')
const {createRoot}=req('react-dom/client')
const {createElement:el}=React
async function act(fn){
  ReactDOM.flushSync(()=>void fn())
  await new Promise(r=>setImmediate(r))
  await new Promise(r=>setImmediate(r))
  await new Promise(r=>setTimeout(r,50))
}
const root=createRoot(document.getElementById('root'))
const slots={},results={side}
let loader,canvases=0,visits=0
window.__ModuleLoader__={load:value=>loader=value}
window.HTMLCanvasElement.prototype.getContext=()=>{canvases++;return null}
window.ResizeObserver=class{observe(){} disconnect(){}}
window.localStorage.setItem('dsh.wb.layouts',JSON.stringify({project:{ids:['0','1','2','3']}}))
const tabs=Array.from({length:24},(_,index)=>({
  id:String(index),projectId:'project',open:true,mode:'chat',title:'tab'+index,
  agent:'dsh',active:false,status:'idle',hasHistory:true
}))
const fetch=async (url,{body})=>{
  const {method,params}=JSON.parse(body)
  const value=method==='sync'?{
    instance:'test',serial:1,
    ...(params.serial===1?{}:{tabs,projects:[{id:'project',name:'project',path:'/test'}],agents:[]}),
    details:Object.fromEntries(params.views.filter(v=>v.rev===undefined).map(({id})=>{
      visits++
      return [id,{items:Array.from({length:120},(_,i)=>({type:i%4===0?'tool':'text',text:id+'-'+i+' **代码**  `工具`  '+('工具结果 '+i+' 12345678 ').repeat(116)})),rev:1}]
    }))
  }:method==='accountList'?{providers:[]}:true
  return {ok:true,json:async()=>JSON.parse(JSON.stringify({value}))}
}
function count(root,klass) {
  let n=0
  for(let child=root.firstElementChild;child;child=child.nextElementSibling) {
    if(!klass||child.className===klass)n++
    n+=count(child,klass)
  }
  return n
}
async function sample(name){
  for(let i=0;i<3;i++){await new Promise(resolve=>setImmediate(resolve));global.gc()}
  const {heapUsed,rss}=process.memoryUsage()
  results[name]={heapUsed,rss,canvases,visits,nodes:count(document)}
}
const mount=panel=>act(async()=>root.render(el(React.Fragment,null,el(slots['shell.overlay']),
  el(slots['sidebar.footer.action']),panel?el(slots.main):null)))
async function main(){
  await sample('base')
  runInNewContext(readFileSync(resolve(process.argv[3],'dist/client.js'),'utf8'),{
    window,self:window,document,navigator:window.navigator,fetch,AbortSignal,console,queueMicrotask,
    setTimeout,clearTimeout,setInterval,clearInterval,ResizeObserver:window.ResizeObserver,
    localStorage:window.localStorage,sessionStorage:window.sessionStorage
  },{contextCodeGeneration:{strings:false,wasm:false}})
  loader.factory(name=>name==='react'?React:name==='react-dom'?ReactDOM:{Menu:()=>null}).apply({
    get:name=>name==='remote'?{$host:{isLoopback:true}}:undefined,
    slots:{inject:(_,cb)=>cb(),register:({name},c)=>{slots[name]=c}}
  })
  await mount(false)
  await sample('shell')
  const t=process.cpuUsage()
  await mount(true)
  results.firstCpuMs=Object.values(process.cpuUsage(t)).reduce((a,b)=>a+b,0)/1000
  await sample('first')
  assert.equal(visits,4)
  assert.equal(count(document,'wb-answer'),['previous','next'].includes(side)?144:360)
  async function visible(yes){
    await act(()=>{Object.defineProperty(document,'visibilityState',{configurable:true,value:yes?'visible':'hidden'})
      document.dispatchEvent(new window.Event('visibilitychange'))})
  }
  await visible(false)
  await sample('hidden')
  const r=process.cpuUsage()
  await visible(true)
  results.restoreCpuMs=Object.values(process.cpuUsage(r)).reduce((a,b)=>a+b,0)/1000
  await sample('back')
  assert.equal(count(document,'wb-answer'),['previous','next'].includes(side)?144:360)
  if (process.argv[4]==='long') {
    await visible(false)
    await new Promise(resolve=>setTimeout(resolve,8150))
    await sample('longHidden')
    const before=process.cpuUsage()
    await visible(true)
    results.longRestoreCpuMs=Object.values(process.cpuUsage(before)).reduce((a,b)=>a+b,0)/1000
    await sample('longBack')
    assert.equal(count(document,'wb-answer'),['previous','next'].includes(side)?144:360)
  }
  await mount(false)
  await sample('closed')
  await new Promise(r=>setTimeout(r,400))
  await sample('rest')
  await act(async()=>root.unmount())
  window.close()
  console.log(JSON.stringify(results))
}
main().catch(e=>{console.error(e);process.exit(1)})
