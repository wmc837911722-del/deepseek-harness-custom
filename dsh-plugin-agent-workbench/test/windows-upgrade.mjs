import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { canUpgrade } from '../windows/setup/upgrade.mjs'

test('Windows setup accepts the previous 1.9.2 release and preserves unknown installations', () => {
  const { name, version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  for (const previous of ['1.0.0', '1.6.1', '1.8.0', '1.9.2', '1.10.0', '1.10.1', '1.10.2', '1.10.3', '1.10.4', '1.10.5', '1.10.6', version]) {
    assert.equal(canUpgrade({ name, version:previous }, name, version), true)
  }
  for (const previous of ['1.9.1', '1.9.3', '1.9.2-custom', '2.0.0', null, undefined]) {
    assert.equal(canUpgrade({ name, version:previous }, name, version), false)
  }
  assert.equal(canUpgrade({ name:'other-plugin', version:'1.9.2' }, name, version), false)
  const readme = readFileSync(new URL('../windows/setup/README.txt', import.meta.url), 'utf8')
  assert.ok(readme.split('\n')[0].includes(' ' + version + ' '))
})
