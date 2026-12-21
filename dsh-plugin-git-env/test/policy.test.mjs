import test from 'node:test'
import assert from 'node:assert/strict'
import { rustCall } from '../rust-core.mjs'

test('select the complete inherited Git group by key, keeping other Git settings', () => {
  const group = ['GIT_CONFIG_COUNT','git_config_KEY_0','Git_Config_Value_17']
  const keys = [...group, 'GIT_CONFIG_GLOBAL','GIT_CONFIG_KEY_','GIT_CONFIG_VALUE_1\n',
    'GIT_CONFIG_COUNT_0', 'GIT_CONFIG_KEY_０', 'GIT_CONFIG_VALUE_1_suffix']
  assert.deepEqual(rustCall('workbench.gitEnv', keys), group)
  assert.deepEqual(rustCall('workbench.gitEnv', []), [])
})

test('Git package excludes the terminal and workbench implementation', () => {
  assert.throws(() => rustCall('workbench.terminal.size', { cols: 100, rows: 33 }), /Unsupported domain/)
})
