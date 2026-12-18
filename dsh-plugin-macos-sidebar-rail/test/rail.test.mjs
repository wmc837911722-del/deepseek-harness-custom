import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const read = name => readFileSync(new URL('../' + name, import.meta.url), 'utf8')
const manifest = JSON.parse(read('package.json'))

// The rail owns only one stylesheet. No layout services or sidebar replacement
// are exposed to the plugin by this host.
function render() {
  let bundle
  runInNewContext(read('client.js'), {
    window: { __ModuleLoader__: { load: entry => { bundle = entry } } },
  })
  assert.equal(bundle.id, manifest.name)
  const plugin = bundle.factory(id => {
    assert.equal(id, 'react')
    return { createElement: (tag, props, text) => ({ tag, text }) }
  })
  assert.deepEqual([...plugin.inject], ['slots'])
  const entries = []
  let dispose
  plugin.apply({ slots: {
    inject(name, mount) {
      assert.equal(name, 'shell.overlay')
      dispose = mount()
    },
    register(options, component) {
      assert.deepEqual({ ...options }, { name: 'shell.overlay', id: 'macos-sidebar-rail' })
      entries.push(component())
      return () => entries.pop()
    },
  } })
  assert.equal(entries.length, 1)
  const [{ tag, text }] = entries
  assert.equal(tag, 'style')
  dispose()
  assert.equal(entries.length, 0)
  return text
}

test('targets both tested Harness versions and adds only an overlay stylesheet', () => {
  assert.equal(manifest.engines.dsh, '0.2.2-rc.5 || 0.3.0-rc.4')
  assert.deepEqual(manifest.dsh.client.inject, ['@deepseek-ai/dsh-client-ui-layout'])
  assert.doesNotMatch(render(), /data-dsh-bots|\.dshb-|\.wb-|grid-template-columns/)
})

const rules = [...render().replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]+)\}/g)]
  .map(([, selector, style]) => ({ selector: selector.trim(), style }))

test('only a collapsed native column can reserve width or hide the floating opener', () => {
  assert.ok(rules.some(({ style }) => style.includes('--dsh-macos-rail-width: 56px')))
  assert.ok(rules.some(({ selector, style }) => selector.endsWith('> [data-shell-leading]') && style.includes('display: none')))
  for (const { selector, style } of rules) {
    assert.ok(selector.startsWith("html[data-platform='darwin']"), selector)
    if (/app-region|user-select/.test(style)) continue
    for (const guard of ['[data-sidebar-collapsed]', '[data-rightbar-collapsed]', ':not([data-sidebar-drawer])',
      ':not([data-rightbar-fullscreen])', ':has(> [data-shell-leading])', '[data-window-drag] [data-sidebar-toggle]']) {
      assert.ok(selector.includes(guard), selector)
    }
  }
  assert.ok(rules.some(({ selector, style }) => selector.includes('[data-fullscreen]') && style.includes('--dsh-frame-leading-clearance: 0px')))
})

test('only the empty windowed workspace area drags, leaving rows and controls interactive', () => {
  const drag = rules.filter(({ style }) => style.includes('app-region: drag'))
  assert.equal(drag.length, 1)
  const [{ selector }] = drag
  for (const guard of [':not([data-fullscreen])', ':not([data-sidebar-drawer] *)', '[data-sidebar-scrollport]', ':not([data-sidebar-collapsed] *)']) {
    assert.ok(selector.includes(guard))
  }
  const controls = rules.find(({ style }) => style.includes('app-region: no-drag')).selector
  assert.ok(controls.includes(selector + ' > *'))
  assert.ok(controls.includes("[data-side='sidebar']"))
  assert.ok(controls.includes('[data-copy-version]'))
  assert.ok(rules.some(({ selector, style }) => selector.includes('input, textarea') && style.includes('user-select: text')))
})
