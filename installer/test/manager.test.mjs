import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { mkdtempSync, mkdirSync, rmSync, existsSync, readFileSync, writeFileSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { manage } from '../manager.mjs'

const sha = data=>createHash('sha256').update(data).digest('hex')
const bots = '@kadaliao/dsh-bots'
const json = path=>JSON.parse(readFileSync(path))
function fixture(t,platform='win32') {
  const home=mkdtempSync(join(tmpdir(),'管理 & 插件-'))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const bundle=join(home,'bundle'), profile=join(home,'profiles/desktop')
  mkdirSync(bundle)
  mkdirSync(profile,{recursive:true})
  const packages = {}
  const names = [bots,'@xmanrui/dsh-im','dsh-plugin-git-env','dsh-plugin-codex-cli','dsh-plugin-agent-workbench','@jingyi0605/codingns4dsh']
  if(platform==='darwin') names.push('dsh-plugin-macos-sidebar-rail')
  const file=join(profile,'package.json')
  const before=JSON.stringify({dependencies:{other:'^1'},dsh:{profile:{bundles:['other']}}})
  writeFileSync(file,before)
  const data=join(profile,'plugin-data')
  mkdirSync(data)
  writeFileSync(join(data,'fixture'),'unchanged')
  const path=name=>join(profile,'node_modules',name,'package.json')
  function pkg(name,version) {return JSON.stringify({name,version})}
  function add(name,version) {
    mkdirSync(join(profile,'node_modules',name),{recursive:true})
    writeFileSync(path(name),pkg(name,version))
  }
  add('other','1.0.0')
  for(const [index,name] of names.entries()){
    const archive='plugin-'+index+'.tgz'
    writeFileSync(join(bundle,archive),name)
    packages[name]={archive,version:'2.0.0',sha256:sha(name),files:{'package.json':sha(pkg(name,'2.0.0'))}}
  }
  writeFileSync(join(bundle,'manifest.json'),JSON.stringify({packages,platform}))
  const host={home,bundle,platform,arch:'x64',version:'0.3.0-rc.4',busy:()=>false,install(paths){
    const meta=json(file)
    for(const archive of paths){
      const name=readFileSync(archive,'utf8')
      add(name,'2.0.0')
      meta.dependencies[name]='file:'+archive
      if(!meta.dsh.profile.bundles.includes(name))meta.dsh.profile.bundles.push(name)
    }
    writeFileSync(file,JSON.stringify(meta))
  }}
  return {host,path,file,profile,bundle,add,before,data}
}
for(const platform of ['darwin','win32']){
  test(platform+' upgrade, repair, idempotence, rollback preserves data and unrelated packages',t=>{
    const {host,file,path,add,data,before}=fixture(t,platform)
    add(bots,'1.0.21')
    assert.equal(manage('install',host).phase,'committed')
    assert.equal(manage('install',host).phase,'unchanged')
    assert.equal(manage('status',host).rows.length,platform==='win32'?6:7)
    assert.equal(manage('rollback',host).phase,'restored')
    assert.equal(json(path(bots)).version,'1.0.21')
    assert.equal(json(path('other')).version,'1.0.0')
    assert.equal(readFileSync(file,'utf8'),before)
    assert.equal(readFileSync(join(data,'fixture'),'utf8'),'unchanged')
    assert.throws(()=>manage('rollback',host),/暂无/)
    manage('install',host)
    writeFileSync(path(bots),JSON.stringify({name:bots,version:'2.0.0',broken:true}))
    assert.deepEqual(manage('status',host).changes,[bots])
    assert.equal(manage('install',host).phase,'committed')
  })
}
test('failed partial install or collateral dependency change restores entire prior snapshot',t=>{
  const {host,path,file,before}=fixture(t)
  const original=host.install
  for(const reason of ['throw','other','missing','nested']){
    host.install=paths=>{
      original(paths)
      if(reason==='throw')throw Error('CLI failed')
      if(reason==='other')writeFileSync(file,JSON.stringify({...json(file),dependencies:{}}))
      if(reason==='missing')rmSync(path(bots))
      if(reason==='nested')manage('install',host)
    }
    assert.throws(()=>manage('install',host),/已恢复原配置/)
    assert.equal(readFileSync(file,'utf8'),before)
    assert.equal(existsSync(path(bots)),false)
    assert.equal(json(path('other')).version,'1.0.0')
  }
})
test('refuses unsupported host, running desktop, unknown versions and modified archives',t=>{
  const {host,file,before,add,bundle}=fixture(t)
  assert.throws(()=>manage('install',{...host,version:'other'}),/已适配/)
  assert.throws(()=>manage('install',{...host,busy:()=>true}),/退出/)
  add(bots,'5.0.0')
  assert.throws(()=>manage('install',host),/未知版本/)
  add(bots,'1.0.21')
  writeFileSync(join(bundle,'plugin-0.tgz'),'changed')
  assert.throws(()=>manage('install',host),/校验失败/)
  assert.equal(readFileSync(file,'utf8'),before)
})
test('rollback refuses profile edits and compromised backups',t=>{
  const {host,file,profile}=fixture(t)
  manage('install',host)
  writeFileSync(join(profile,'cordis.patch.yml'),'user edits')
  assert.throws(()=>manage('rollback',host),/变更/)
  rmSync(join(profile,'cordis.patch.yml'))
  const root=join(host.home,'custom-installer')
  const state=json(join(root,'snapshot.json'))
  writeFileSync(join(root,state.id,'package.json'),'corrupt')
  assert.throws(()=>manage('rollback',host),/备份/)
  assert.ok(json(file).dependencies[bots])
})
test('failure interrupted during install requires explicit recovery',t=>{
  const {host, file, before}=fixture(t)
  let active=false
  host.busy=()=>active
  host.install=()=>{active=true;writeFileSync(file,'{}');throw Error('interrupted')}
  assert.throws(()=>manage('install',host),/执行回滚/)
  active=false
  assert.throws(()=>manage('install',host),/上次安装/)
  assert.equal(manage('rollback',host).phase,'restored')
  assert.equal(readFileSync(file,'utf8'),before)
})
test('linked root rejected before any write',{skip:process.platform==='win32'},t=>{
  const {host,profile,file,before}=fixture(t)
  symlinkSync(file,join(profile,'cordis.patch.yml'))
  assert.throws(()=>manage('install',host),/链接/)
  assert.equal(readFileSync(file,'utf8'),before)
})

test('an interrupted restore can recover when the manifest was already moved',t=>{
  const {host,file,before}=fixture(t)
  manage('install',host)
  const journal=join(host.home,'custom-installer/snapshot.json')
  writeFileSync(journal,JSON.stringify({...json(journal),phase:'restoring'}))
  rmSync(file)
  assert.equal(manage('rollback',host).phase,'restored')
  assert.equal(readFileSync(file,'utf8'),before)
})
test('never replaces a declared dependency without a verifiable installed version',t=>{
  const {host,file}=fixture(t)
  const meta=json(file)
  meta.dependencies[bots]='file:other-location'
  writeFileSync(file,JSON.stringify(meta))
  assert.throws(()=>manage('install',host),/未知版本/)
  assert.deepEqual(json(file),meta)
})
