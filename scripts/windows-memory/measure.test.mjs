import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { measure, summarize } from './measure.mjs'

const start = 1800000000000
const exe = 'C:\\测试 & data\\DeepSeek Harness.exe'
function fixture(t) {
  const folder = mkdtempSync(join(tmpdir(), 'dsh-samples-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  return folder
}
function rows(offset = 0, delta = 0) {
  return Array.from({ length: 31 }, (_, i) => ({
    main: 123, started: start + offset - 1000, at: start + offset + 1000 * i, processes: 4,
    privateBytes: 1000 + delta + i, workingBytes: 900 + delta - i, ignored: 'private text',
  }))
}

test('medians, latest matching baseline, restart with PID reuse and local redaction', t => {
  const dir = fixture(t)
  measure('before', exe, dir, () => rows(0, 200))
  const before = measure('before', exe, dir, () => rows(60000))
  assert.deepEqual(before.median, { processes: 4, privateBytes: 1015, workingBytes: 885 })
  const after = measure('after', exe.toLowerCase(), dir, (_, end) => {
    assert.equal(end, start + 90000)
    return rows(120000, -100)
  })
  assert.equal(after.baseline, before.file)
  assert.deepEqual(after.delta, { privateBytes: -100, workingBytes: -100 })
  for (const file of readdirSync(dir)) {
    const source = readFileSync(join(dir, file), 'utf8')
    assert.doesNotMatch(source, /private text|测试|started|"main"/)
    assert.equal(JSON.parse(source).samples.length, 31)
  }
})

test('missing, mismatched, stale or damaged baseline cannot create a comparison', t => {
  const dir = fixture(t)
  const compare = path => measure('after', path, dir, () => rows(5000))
  assert.throws(() => compare(exe), /未找到/)
  const before = measure('before', exe, dir, () => rows())
  assert.throws(() => compare('other'), /不匹配/)
  assert.throws(() => compare(exe), /完全退出/)
  before.samples.pop()
  writeFileSync(join(dir, before.file), JSON.stringify(before))
  assert.throws(() => compare(exe), /不完整/)
  assert.deepEqual(readdirSync(dir), [before.file])
})

test('rejects interrupted, sparse or corrupted runs without publishing partial results', t => {
  const dir = fixture(t)
  for (const change of [{ main: 124 }, { started: start }, { processes: 0 }, { at: start + 55000 },
    { privateBytes: -1 }, { workingBytes: NaN }]) {
    const data = rows()
    Object.assign(data[20], change)
    assert.throws(() => measure('before', exe, dir, () => data))
  }
  assert.throws(() => summarize(rows().slice(1)), /不完整/)
  assert.deepEqual(readdirSync(dir), [])
})

test('both launchers use the same bundled runtime as the installer', () => {
  const read = path => readFileSync(new URL(path, import.meta.url), 'utf8').replaceAll('\r', '')
  const prefix = read('../../installer/windows.cmd').split('if not exist "%DSH_NODE%"')[0]
  for (const phase of ['Before', 'After']) {
    const source = read('./Measure-' + phase + '.cmd')
    assert.ok(source.startsWith(prefix))
    assert.ok(source.includes('"%DSH_NODE%" "%~dp0measure.mjs" ' + phase + '\n'))
  }
})
