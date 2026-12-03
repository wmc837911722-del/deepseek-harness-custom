const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { runInNewContext } = require('node:vm');

const directory = process.argv[2];
const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
const client = readFileSync(join(directory, 'client.js'), 'utf8');
const marker = '    // <<< kadaliao-dsh-updates';
assert.ok(client.includes(marker));
assert.equal(manifest.name, '@kadaliao/dsh-bots');
assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
assert.equal(manifest.homepage, 'https://github.com/wmc837911722-del/deepseek-harness-custom');

let entry;
const globals = { window: { __ModuleLoader__: { load(value) { entry = value; } } } };
const expose = '    globalThis.releaseFixture = { create: kadaliaoUpdates, version: BOTS_VERSION, repository: BOTS_REPOSITORY };\n';
runInNewContext(client.replace(marker, expose + marker), globals);
const react = {
  createElement(type, props, ...children) { return { type, props, children }; },
  useEffect() {},
  useState() {},
};
entry.factory((id) => {
  if (id === 'react') return react;
  throw new Error('Optional module omitted');
});
const { create, version, repository } = globals.releaseFixture;
assert.equal(version, manifest.version);
assert.equal(repository, manifest.homepage);
assert.equal(manifest.repository.url, `git+${repository}.git`);
const release = `${repository}/releases/tag/v${version}`;
const unsupportedUpdater = () => assert.fail('A repository release must not register the stock npm updater');
const fork = create({ effect: unsupportedUpdater, inject: unsupportedUpdater }, {
  React: react, name: manifest.name, version, repo: repository, release,
});
const panel = () => {};
assert.equal(fork.opens(panel), panel);
const footer = fork.About();
assert.equal(footer.children[0].props.href, release);
assert.equal(footer.children[0].children[0], `v${version}`);
assert.equal(footer.children[1].props.href, repository);
console.log('Package version, footer links and independent GitHub release source verified.');
