// System adapter. Only the official Desktop plugin manager performs installations.
// No conversation, account, plugin-data or project directories belong in a snapshot.
import { createHash, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { join, basename, isAbsolute, resolve } from 'node:path'
import { lstatSync, readFileSync, readlinkSync, readdirSync, renameSync,
  cpSync, mkdirSync, writeFileSync, rmSync, realpathSync, statfsSync } from 'node:fs'
import { rustCall } from './rust-core.mjs'
import { requirePrivateDirectory } from '../dsh-plugin-agent-workbench/windows/setup/home.mjs'

const decide = (op, args) => rustCall('installer.' + op, args)
const files = ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'cordis.yml', 'cordis.patch.yml', 'node_modules']
const read = path => JSON.parse(readFileSync(path, 'utf8'))
const sha = data => createHash('sha256').update(data).digest('hex')
const info = path => lstatSync(path, { throwIfNoEntry: false })
const check = (value, msg) => { if (!value) throw new Error(msg) }
const copy = (src, dst) => cpSync(src, dst, {
  recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true, preserveTimestamps: true,
})
function directory(dir, create=false) {
  if (create && !info(dir)) mkdirSync(dir, { mode: 0o700 })
  const actual = info(dir)
  check(actual?.isDirectory() && !actual.isSymbolicLink(), '目录不存在或为符号链接，请检查 ' + dir)
  return dir
}
function privateDir(dir) {
  directory(dir,true)
  if (process.platform === 'win32') requirePrivateDirectory(dir)
  else {
    const st = info(dir)
    check(st.uid===process.getuid() && !(st.mode & 0o077), '安装备份目录必须仅当前用户可访问')
  }
  return dir
}
function safeFile(base, name) {
  const parts = name.split('/')
  check(parts.every(v => v && v!=='.' && v!=='..' && !/[:\\\x00-\x1f]/.test(v)), '无效文件路径')
  let dir = base
  for (const part of parts.slice(0,-1)) dir = directory(join(dir,part))
  const file = join(dir,parts.at(-1))
  check(info(file)?.isFile(), '缺少文件或不是普通文件 ' + name)
  return file
}
function inspect(profile, names, manifest) {
  const meta = read(safeFile(profile, 'package.json'))
  const installed = Object.create(null)
  for (const name of names) {
    const root = 'node_modules/' + name
    const registered = meta.dsh?.profile?.bundles?.filter(x=>x===name).length === 1 && !!meta.dependencies?.[name]
    if (!info(join(profile,root))) {
      if (Object.hasOwn(meta.dependencies ?? {}, name)) installed[name] = {missing:true}
      continue
    }
    const pkg = read(safeFile(profile,root+'/package.json'))
    const expected = manifest.packages[name]
    let verified = pkg.version===expected.version
    if (verified) {
      for (const [file, digest] of Object.entries(expected.files)) {
        try {
          if (sha(readFileSync(safeFile(profile,root+'/'+file))) !== digest) verified = false
        } catch { verified = false }
        if (!verified) break
      }
    }
    installed[name] = {name:pkg.name, version:pkg.version, registered, verified}
  }
  return {meta,installed}
}
function fingerprint(base) {
  const hash = createHash('sha256')
  let bytes = 0
  function visit(rel, top) {
    const file = join(base,rel)
    const st = info(file)
    const add = value => hash.update(JSON.stringify([rel,value])+'\n')
    if (!st) { check(top,'文件正在变化'); add(null); return }
    if (top) check(rel==='node_modules' ? st.isDirectory() : st.isFile(), '不支持链接配置 '+rel)
    if (st.isSymbolicLink()) add(['link', readlinkSync(file)])
    else if (st.isDirectory()) {
      add('dir')
      for (const name of readdirSync(file).sort()) visit(join(rel,name),false)
    } else {
      check(st.isFile(),'备份中出现特殊文件')
      bytes += st.size
      add(['file',sha(readFileSync(file))])
    }
  }
  for (const file of files) visit(file,true)
  return {digest:hash.digest('hex'),bytes}
}
function put(path, data) {
  const temp = path+'.'+randomUUID()
  writeFileSync(temp,JSON.stringify(data),{flag:'wx',mode:0o600,flush:true})
  renameSync(temp,path)
}
// Let the OS release the exclusive lock even after a crash. No PID reuse,
// stale-file deletion race or socket listener. The database contains no data.
function acquire(root) {
  const lock = join(root,'manager.sqlite')
  const st = info(lock)
  check(!st || (st.isFile() && st.nlink===1),'安装锁异常')
  const db = new DatabaseSync(lock)
  try { db.exec('BEGIN EXCLUSIVE') }
  catch (error) {
    db.close()
    if (error.errcode===5 || error.errcode===6) throw new Error('另一个安装任务正在运行')
    throw error
  }
  return () => db.close()
}
function archive(bundle, pkg) {
  check(pkg.archive===basename(pkg.archive) && /^[\w.+-]+\.tgz$/.test(pkg.archive), '安装清单路径无效')
  const bytes = readFileSync(safeFile(bundle,pkg.archive))
  check(sha(bytes)===pkg.sha256,'安装包校验失败 '+pkg.archive)
  return bytes
}

export function manage(action, host) {
  const {home,bundle,platform,arch,version, busy, install} = host
  check(['install','status','rollback'].includes(action),'未知操作')
  check(isAbsolute(home) && resolve(home)!==resolve(home,'..'),'DSH_HOME 无效')
  directory(home)
  const profile = directory(join(directory(join(home,'profiles')),'desktop'))
  check(realpathSync(profile)===join(realpathSync(home),'profiles','desktop'),'不支持链接配置目录')
  const manifest = read(safeFile(bundle,'manifest.json'))
  const args = {host:version,platform,arch,manifest}
  const names = decide('plugins',args)
  const readState = () => inspect(profile,names,manifest)
  const rootPath = join(home,'custom-installer')
  if (action==='status') {
    const report = decide('plan',{...args,installed:readState().installed})
    const record = join(rootPath,'snapshot.json')
    return {...report,phase:info(record)?.isFile()?read(record).phase:'none'}
  }
  function quiet() { check(!busy(),'请等待任务完成，完全退出 DeepSeek Harness（包括托盘）后重试。') }
  quiet()
  const root = privateDir(rootPath)
  const unlock = acquire(root)
  const journal = join(root,'snapshot.json')
  function restore(record) {
    check(/^[0-9a-f-]{36}$/.test(record.id),'备份标识无效')
    const backup = directory(join(root,record.id))
    const valid = fingerprint(backup).digest===record.before
    const unchanged = record.phase!=='committed' || fingerprint(profile).digest===record.after
    decide('restore',{phase:record.phase,backupValid:valid,unchanged,busy:busy()})
    // Copy before touching the profile. Preserve both the original backup and
    // displaced files in case power is lost between individual renames.
    const staging = privateDir(join(root,randomUUID()))
    const displaced = privateDir(join(root,randomUUID()))
    for (const file of files) if (info(join(backup,file))) copy(join(backup,file),join(staging,file))
    check(fingerprint(staging).digest===record.before,'恢复副本校验失败')
    quiet()
    if (record.phase==='committed') check(fingerprint(profile).digest===record.after,'备份后配置已变化')
    put(journal,{...record,phase:'restoring'})
    for (const file of files) {
      const dest = join(profile,file)
      if (info(dest)) renameSync(dest,join(displaced,file))
      if (info(join(staging,file))) renameSync(join(staging,file),dest)
    }
    check(fingerprint(profile).digest===record.before,'恢复后校验失败，已保留备份')
    put(journal,{...record,phase:'restored'})
    rmSync(staging,{recursive:true})
    return {phase:'restored'}
  }
  try {
    const previous = info(journal) ? read(safeFile(root,'snapshot.json')) : null
    if (action==='rollback') {
      check(previous && ['pending','restoring','committed'].includes(previous.phase),'暂无可回滚版本')
      return restore(previous)
    }
    check(!previous || ['restored','committed'].includes(previous.phase),'上次安装未完成，请先执行回滚')
    const {meta:before,installed} = readState()
    const plan = decide('plan',{...args,installed})
    check(!plan.blocked.length, '保留未知版本或同名冲突，未安装 '+plan.blocked.join(', '))
    if (!plan.changes.length) return {...plan,phase:'unchanged'}
    const cache = directory(join(root,'packages'),true)
    const paths = plan.changes.map(name=>{
      const pkg = manifest.packages[name]
      const bytes = archive(bundle,pkg)
      const dir = directory(join(cache,pkg.sha256),true)
      const file = join(dir,pkg.archive)
      if (!info(file)) writeFileSync(file,bytes,{flag:'wx',mode:0o600,flush:true})
      check(sha(readFileSync(safeFile(dir,pkg.archive)))===pkg.sha256,'本地安装存档校验失败')
      return file
    })
    const {digest,bytes} = fingerprint(profile)
    const disk = statfsSync(home)
    check(disk.bavail*disk.bsize>bytes*3+200*1024*1024,'剩余空间不足以安全备份和恢复')
    const id = randomUUID()
    const backup = privateDir(join(root,id))
    for (const file of files) if (info(join(profile,file))) copy(join(profile,file),join(backup,file))
    check(fingerprint(backup).digest===digest && fingerprint(profile).digest===digest,'配置正在变化，未安装')
    quiet()
    const record = {id,before:digest,phase:'pending'}
    put(journal,record)
    try {
      install(paths)
      const {meta:after,installed:updated} = readState()
      const observed = {...args,before,after,installed:updated}
      decide('validate',observed)
      const current = decide('plan',observed)
      put(journal,{...record,phase:'committed',after:fingerprint(profile).digest})
      return {...current,phase:'committed'}
    } catch (err) {
      try { restore(record) }
      catch (failure) { throw new Error('安装未完成。请关闭客户端后执行回滚。'+failure.message) }
      if (previous) put(journal,previous)
      throw new Error('安装失败，已恢复原配置。'+err.message)
    }
  } finally { unlock() }
}
