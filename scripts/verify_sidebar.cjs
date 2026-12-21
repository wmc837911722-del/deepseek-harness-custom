const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { runInNewContext } = require('node:vm');

const [, , rail, bots] = process.argv;
let entry, css;
const window = { __ModuleLoader__: { load(plugin) { entry = plugin; } } };
runInNewContext(readFileSync(join(rail, 'client.js'), 'utf8'), { window });
const plugin = entry.factory(id => {
  assert.equal(id, 'react');
  return { createElement(type, props, content) { assert.equal(type, 'style'); return content; } };
});
plugin.apply({ slots: {
  inject(slot, fn) { assert.equal(slot, 'shell.overlay'); fn(); },
  register({ name }, render) { assert.equal(name, 'shell.overlay'); css = render(); },
} });
assert.match(css, /data-sidebar-collapsed/);
assert.match(css, /data-fullscreen/);
assert.match(css, /data-window-drag/);
assert.doesNotMatch(css, /dsh-bots|--bots-/);
function rules(sheet, property) {
  return Array.from(sheet.matchAll(/([^{}]+)\{([^{}]*)\}/g))
    .filter(([, , body]) => body.includes(property)).map(([, selector]) => selector.trim());
}
const workspace = rules(css, '-webkit-app-region: drag');
assert.equal(workspace.length, 1);
for (const guard of [':not([data-fullscreen])', ':not([data-sidebar-drawer] *)',
  '[data-sidebar-scrollport]:not([data-sidebar-collapsed] *)']) assert.ok(workspace[0].includes(guard));
const interactive = rules(css, '-webkit-app-region: no-drag').join(',');
assert.ok(interactive.includes(workspace[0] + ' > *'));
assert.match(interactive, /data-side='sidebar'/);
assert.match(interactive, /data-copy-version/);
assert.match(rules(css, 'user-select: none').join(','), /data-sidebar-toggle/);
assert.match(rules(css, 'user-select: text').join(','), /input, textarea, \[contenteditable/);
const client = readFileSync(join(bots, 'client.js'), 'utf8');
assert.match(client, /--bots-canvas/);
assert.doesNotMatch(client, /__DSH_BOTS_THEME__|__MODEL_ROUTES__/);
assert.match(client, /'data-dsh-bots-rail-head': true, 'data-window-drag': true/);
assert.match(client, /'data-dsh-bots-detail': bot.id[^\n]*\n\s+h\(\s*'header',\s*\{ 'data-window-drag': true/);
const drag = rules(client, '-webkit-app-region: drag');
assert.equal(drag.length, 2);
assert.ok(drag.every(rule => rule.includes(":not([data-fullscreen])") && rule.includes(':not([data-sidebar-drawer] *)')));
assert.match(drag[0], /:is\(\[data-dsh-bots-rail-head\], \[data-dsh-bots-detail\] > header\)$/);
assert.match(drag[1], /\[data-dsh-bots-rail\] > \.dshb-scroll::after$/);
assert.ok(rules(client, 'user-select: none').includes(drag[1].replace('::after', '')));
const exclusions = rules(client, '-webkit-app-region: no-drag').join(',');
for (const part of ['button', 'input', 'textarea', 'tablist', 'menu', 'dialog', 'data-fullscreen', 'data-sidebar-drawer']) assert.ok(exclusions.includes(part));
assert.doesNotMatch(exclusions, /nth-child|bots-avatar/);
console.log('macOS drag regions, native resize handle, interactive exclusions and independent theme ownership verified.');
