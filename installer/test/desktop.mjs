// Exercise the packaged manager with the official CLI and a brand new, empty
// DSH_HOME. A running unrelated desktop profile must not be used by this test.
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'

const bundle = resolve(process.argv[2],'installer')
const {manage}=await import(pathToFileURL(join(bundle,'manager.mjs')))
const win = process.platform==='win32'
const root=process.env.DSH_DESKTOP_DIR||'/Applications/DeepSeek Harness.app'
const exe=join(root,win?'DeepSeek Harness.exe':'Contents/MacOS/DeepSeek Harness')
const cli=join(root,win?'resources':'Contents/Resources','app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js')
const home=mkdtempSync(join(tmpdir(),'DSH 测试 & '))
const profile=join(home,'profiles','desktop')
function run(...args) {
  return execFileSync(exe,['--expose-internals',cli,...args],{
    cwd:root,encoding:'utf8',
    env:{...process.env,ELECTRON_RUN_AS_NODE:'1',DSH_HOME:home,DSH_TELEMETRY_MODE:'OFF',npm_config_ignore_scripts:'true'},
    timeout:300000
  }).trim()
}
try {
  mkdirSync(profile,{recursive:true})
  const before={name:'dsh-profile-desktop',private:true,dependencies:{},
    dsh:{profile:{bundles:['@deepseek-ai/dsh-base','@deepseek-ai/dsh-web-app','@deepseek-ai/dsh-desktop-host']}}}
  writeFileSync(join(profile,'package.json'),JSON.stringify(before))
  writeFileSync(join(profile,'pnpm-workspace.yaml'),"packages: ['.']\nnodeLinker: hoisted\nautoInstallPeers: false\n")
  for(const name of ['cordis.yml','cordis.patch.yml']) writeFileSync(join(profile,name),'[]\n')
  const adapter={home,bundle,platform:process.platform,arch:process.arch,version:run('--version'),busy:()=>false,
    install: paths=>run('plugin','--profile','desktop','add','--ignore-scripts',...paths)}
  const changeCount = win ? 6 : 7
  assert.equal(manage('status',adapter).changes.length,changeCount)
  assert.equal(manage('install',adapter).phase,'committed')
  assert.equal(manage('install',adapter).phase,'unchanged')
  assert.equal(manage('status',adapter).changes.length,0)
  assert.equal(manage('rollback',adapter).phase,'restored')
  assert.deepEqual(JSON.parse(readFileSync(join(profile,'package.json'))),before)
  assert(!existsSync(join(profile,'node_modules')))
  // Interrupt rollback between the two package.json renames and exercise
  // the same entry point as a double click, with only the busy probe isolated.
  process.env.DSH_DESKTOP_DIR=root
  process.env.DSH_HOME=home
  const {launch}=await import(pathToFileURL(join(bundle,'launch.mjs')))
  assert.equal((await launch('install',()=>false)).phase,'committed')
  const journal=join(home,'custom-installer/snapshot.json')
  writeFileSync(journal,JSON.stringify({...JSON.parse(readFileSync(journal)),phase:'restoring'}))
  rmSync(join(profile,'package.json'))
  assert.equal((await launch('rollback',()=>false)).phase,'restored')
  assert.deepEqual(JSON.parse(readFileSync(join(profile,'package.json'))),before)
  // An optional previous bundle exercises an upgrade, including adding CodingNS
  // in this same isolated profile. The Mac sidebar should stay untouched.
  if (process.argv[3]) {
    const previous = { ...adapter, bundle: resolve(process.argv[3], 'installer') }
    const {manage: oldManager}=await import(pathToFileURL(join(previous.bundle,'manager.mjs')))
    const versions=JSON.parse(readFileSync(join(previous.bundle,'manifest.json'))).packages
    const targets=JSON.parse(readFileSync(join(bundle,'manifest.json'))).packages
    assert.equal(oldManager('install', previous).phase, 'committed')
    const plan = manage('status', adapter)
    const expected=Object.keys(targets).filter(name=>versions[name]?.version!==targets[name].version)
    assert.deepEqual(plan.changes.toSorted(),expected.toSorted())
    for(const row of plan.rows) assert.equal(row.state, !versions[row.name]?'install':expected.includes(row.name)?'upgrade':'healthy')
    assert.equal(plan.blocked.length, 0)
    assert.equal(manage('install', adapter).phase, 'committed')
    assert.equal(manage('install', adapter).phase, 'unchanged')
    assert.equal(manage('status', adapter).changes.length, 0)
    assert.equal(manage('rollback', adapter).phase, 'restored')
    const restored = oldManager('status', previous)
    assert.equal(restored.rows.filter(row => row.state === 'healthy').length, Object.keys(versions).length)
    console.log('previous bundle upgrade, duplicate install and rollback passed')
  }
  console.log(process.platform,adapter.version,changeCount,'plugins: fresh registration, duplicate install, health and rollback passed')
} finally { rmSync(home,{recursive:true,force:true}) }
