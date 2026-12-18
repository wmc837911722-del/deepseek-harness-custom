import assert from 'node:assert/strict'
import test from 'node:test'
import { isWindowsComponent, isWindowsProject, matchesWindowsEntry, windowsGit, windowsPointer } from '../project/windows.mjs'

test('Windows names reject devices, data streams, traversal, aliases and ambiguous suffixes', () => {
  for (const name of ['', '.', '..', 'foo/bar', 'foo\\bar', 'test:', 'test:secret:$DATA', 'A?B', 'a*b',
    'a<b', 'a>b', 'foo|bar', 'a"b', 'file.', 'file ', 'line\nbreak', 'a\0b', 'file\u202etxt',
    'nul', 'CON.txt', 'nul .log', 'LPT9.csv', 'AUX', 'PRN', 'com¹.txt', 'Lpt²', 'CONIN$', 'conout$.txt',
    'CREDEN~1.JSO', 'GIT~1', 'ｅｎｖ：ａｄｓ', '．', 'a＼b']) {
    assert.equal(isWindowsComponent(name), false, name)
  }
  for (const name of ['普通文件 名.ts', 'assets', 'com10.json', 'config.ts', 'Project (2)', 'a & b %!.txt', '[a].md']) {
    assert.equal(isWindowsComponent(name), true, name)
  }
})

test('Windows project roots and Git worktree pointers exclude remote or device paths', () => {
  const root = 'D:\\项目 目录\\checkout'
  for (const path of [root, 'd:/My Code/中文/', 'C:\\test\\']) assert.ok(isWindowsProject(path))
  for (const path of ['C:\\', 'C:', 'D:folder', '\\\\server\\share', '//server/share', '\\\\?\\C:\\file',
    '\\\\.\\pipe\\test', '/drive', 'C:/dir/../foo', 'c:/foo/NUL/bar', 'C:/dir/x:y', 'C:/folder.']) {
    assert.equal(isWindowsProject(path), false, path)
  }
  assert.equal(windowsPointer(root, '../主目录/.git/worktrees/checkout'), 'D:\\项目 目录\\主目录\\.git\\worktrees\\checkout')
  assert.equal(windowsPointer(root, 'c:/另一个 盘/.git'), 'c:\\另一个 盘\\.git')
  for (const path of ['\\\\server\\repo', '\\\\?\\C:\\metadata', 'D:query', '\\.git', '../.git/HEAD:stream', 'nul']) {
    assert.equal(windowsPointer(root, path), null, path)
  }
})

test('Windows realpath can resolve a different case but cannot cross a sibling or alias boundary', () => {
  const folder = 'D:\\项目\\Work'
  assert.ok(matchesWindowsEntry(folder, 'readme.md', folder + '\\README.md'))
  assert.ok(!matchesWindowsEntry(folder, 'readme.md', 'D:\\项目\\work\\README.md'))
  assert.ok(!matchesWindowsEntry(folder, 'readme.md', 'D:\\项目\\Work2\\README.md'))
  assert.ok(!matchesWindowsEntry(folder, 'readme.md', '\\\\server\\share\\README.md'))
  assert.ok(!matchesWindowsEntry(folder, 'env', folder + '\\.env'))
  assert.ok(!matchesWindowsEntry(folder, 'CREDEN~1.JSO', folder + '\\credentials.json'))
})

test('Git for Windows uses only trusted launchers and excludes inherited config, secrets and PATH', async () => {
  const env = {
    ProgramW6432: 'C:\\Program Files', ProgramFiles: 'C:\\Program Files (x86)', SystemRoot: 'C:\\Windows',
    LOCALAPPDATA: 'D:\\用户 甲\\AppData\\Local', PATH: '.;D:\\project\\tools',
    GIT_SSH_COMMAND: 'unexpected', GIT_CONFIG_GLOBAL: 'D:\\unexpected', TOKEN: 'secret',
  }
  const probes = []
  const git = await windowsGit(env, file => {
    probes.push(file)
    return file.startsWith('D:')
  })
  assert.deepEqual(probes, [
    'C:\\Program Files\\Git\\cmd\\git.exe', 'C:\\Program Files (x86)\\Git\\cmd\\git.exe',
    'D:\\用户 甲\\AppData\\Local\\Programs\\Git\\cmd\\git.exe',
  ])
  assert.equal(git.command, probes[2])
  assert.deepEqual(git.env, {
    PATH: 'D:\\用户 甲\\AppData\\Local\\Programs\\Git\\cmd;C:\\Windows\\System32',
    SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows', NoDefaultCurrentDirectoryInExePath: '1',
  })
  assert.equal((await windowsGit(env, () => true)).command, probes[0])
  assert.equal(await windowsGit(env, () => false), null)
  const malformed = {
    SystemRoot:'C:\\Windows', ProgramW6432:'C:\\bin;.', ProgramFiles:'..\\bin',
    LOCALAPPDATA:'\\\\server\\share', PATH:'C:\\Untrusted',
  }
  assert.equal(await windowsGit(malformed, () => assert.fail('unsafe path probe')), null)
})
