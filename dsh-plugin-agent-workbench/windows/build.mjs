import {execFileSync} from 'node:child_process'
import {copyFileSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {join} from 'node:path'

const cwd=fileURLToPath(new URL('bridge/',import.meta.url))
const dist=fileURLToPath(new URL('../dist/',import.meta.url))
mkdirSync(dist,{recursive:true})
function go(args,vars={}) {
  return execFileSync('go',args,{cwd,encoding:'utf8',env:{
    ...process.env,GOWORK:'off',CGO_ENABLED:'0',...vars,
  }}).trim()
}
go(['mod','download','golang.org/x/sys'])
go(['mod','verify'])
for(const [arch,GOARCH] of [['x64','amd64'],['arm64','arm64']]){
  const file=join(dist,'dsh-bridge-'+arch+'.exe')
  go(['build','-mod=readonly','-trimpath','-buildvcs=false','-ldflags=-s -w','-o',file,'.'],{GOOS:'windows',GOARCH})
  const pe=readFileSync(file)
  const offset=pe.readUInt32LE(60)
  if (pe.readUInt16LE()!==0x5a4d || pe.readUInt32LE(offset)!==0x4550 ||
      pe.readUInt16LE(offset+4)!==(arch==='x64'?0x8664:0xaa64))throw new Error('Windows PE 校验失败')
  console.log('Windows '+arch,pe.length,'bytes')
}
const goroot=go(['env','GOROOT'])
const sys=go(['list','-m','-f','{{.Dir}}','golang.org/x/sys'])
const license=path=>readFileSync(join(path,'LICENSE'),'utf8')
writeFileSync(join(dist,'windows-licenses.txt'),'Go runtime\n'+license(goroot)+'\ngolang.org/x/sys\n'+license(sys))


// Both packages can be installed independently. Keep the process supervision
// binary and the OS ACL check identical, including the third-party licenses.
const codexDist = fileURLToPath(new URL('../../dsh-plugin-codex-cli/dist/', import.meta.url))
mkdirSync(codexDist, {recursive:true})
for (const name of ['dsh-bridge-x64.exe','dsh-bridge-arm64.exe','windows-licenses.txt']) {
  copyFileSync(join(dist,name), join(codexDist,name))
}
copyFileSync(new URL('setup/home.mjs',import.meta.url),join(codexDist,'windows-home.mjs'))
copyFileSync(new URL('../terminal/windows-npm.mjs',import.meta.url),join(codexDist,'windows-npm.mjs'))
