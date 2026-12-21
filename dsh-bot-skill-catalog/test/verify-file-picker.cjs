const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const test = require('node:test');
const { runInNewContext } = require('node:vm');

const source = readFileSync(process.argv[2], 'utf8');
const marker = '    function FilePickerList(';
assert.ok(source.includes(marker));
const pdf = '印尼7天6晚(2).pdf';
const downloads = '/Users/fixture/Downloads';

function fixture({ attachments = [], pathFor } = {}) {
  let index = 0;
  const slots = [];
  const effects = [];
  const timers = new Set();
  const pending = [];
  const imageUploads = [];
  const notices = [];
  const files = [...attachments];
  const React = {
    createElement: (tag, props, ...children) => ({ tag, props: props ?? {}, children }),
    useState(initial) {
      const slot = index++;
      if (!(slot in slots)) slots[slot] = typeof initial === 'function' ? initial() : initial;
      return [slots[slot], value => { slots[slot] = typeof value === 'function' ? value(slots[slot]) : value; }];
    },
    useEffect(effect, deps) {
      const slot = index++;
      const previous = slots[slot];
      if (previous && previous.deps.every((value, i) => value === deps[i])) return;
      effects.push(() => {
        previous?.cleanup?.();
        slots[slot] = { deps, cleanup: effect() };
      });
    },
    useMemo(compute, deps) {
      const slot = index++;
      const previous = slots[slot];
      if (!previous || previous.deps.some((value, i) => value !== deps[i])) slots[slot] = { deps, value: compute() };
      return slots[slot].value;
    },
    useRef(initial) {
      const slot = index++;
      return slots[slot] ??= { current: initial };
    },
  };
  const context = {
    window: {
      __DSH_HOST_PATHS__: { pathFor },
      __ModuleLoader__: { load: ({ factory }) => factory(name => {
        if (name === 'react') return React;
        throw new Error(`Optional fixture module ${name}`);
      }) },
    },
    fetch: (url, options) => {
      if (url.endsWith('/images')) {
        imageUploads.push(JSON.parse(options.body));
        return Promise.resolve({ ok: true, json: () => ({ ok: true, image: { id: 'fixture-image' } }) });
      }
      return new Promise(resolve => pending.push({ url: new URL(url, 'http://fixture'), resolve }));
    },
    FileReader: class {
      readAsDataURL(file) {
        this.result = `data:${file.type};base64,eA==`;
        this.onload();
      }
    },
    setTimeout: callback => { timers.add(callback); return callback; },
    clearTimeout: callback => timers.delete(callback),
  };
  runInNewContext(source.replace(marker, `    globalThis.fixture = { FilePickerList, useAttachments, useImageDrop };\n${marker}`), context);
  const { FilePickerList, useAttachments, useImageDrop } = context.fixture;
  const att = { files, addFile: path => files.push(path), setPicking() {} };
  const t = key => key;
  const env = { pickDirectory: async () => '/tmp/other' };
  const nodes = node => node && typeof node === 'object' ? [node, ...node.children.flat(Infinity).flatMap(nodes)] : [];
  let searchFocused = 0;
  const picker = () => {
    index = 0;
    const page = nodes(FilePickerList({ t, att, attr: 'chat', scope: 'bot=atlas', env }));
    for (const run of effects.splice(0)) run();
    const input = page.find(node => node.tag === 'input');
    if (input.props.ref) input.props.ref.current = { focus: () => searchFocused++ };
    return { input, find: attr => page.find(node => node.props[`data-dsh-bots-file-${attr}`]) };
  };
  const key = (extra = {}) => {
    const seen = { stopped: false, prevented: false };
    picker().input.props.onKeyDown({ key: 'Enter', stopPropagation: () => { seen.stopped = true; }, preventDefault: () => { seen.prevented = true; }, ...extra });
    return seen;
  };
  const type = value => picker().input.props.onChange({ target: { value } });
  const advance = () => {
    picker();
    for (const run of timers) run();
    timers.clear();
    picker();
  };
  const reply = async (request, files, root = downloads) => {
    assert.ok(request, 'the picker requested files');
    request.resolve({ ok: true, json: () => ({ ok: true, root, files, elsewhere: root === downloads }) });
    await new Promise(setImmediate);
  };
  const drop = (documents, items) => {
    index = 0;
    const current = useAttachments(t, message => notices.push(message));
    useImageDrop(current).box.onDrop({ dataTransfer: { types: ['Files'], files: documents, items } });
    return draft();
  };
  const draft = () => {
    index = 0;
    return useAttachments(t, () => {});
  };
  return { picker, key, type, advance, reply, drop, draft, files, pending, imageUploads, notices, searchFocused: () => searchFocused };
}

test('searches Downloads by filename and adds the PDF with Enter without sending', async () => {
  const ui = fixture({ attachments: ['existing.mjs'] });
  ui.type(pdf);
  ui.advance();
  const shortcut = ui.picker().find('downloads');
  assert.ok(shortcut, 'the Downloads shortcut is visible even before a response');
  shortcut.props.onClick();
  ui.picker();
  assert.equal(ui.searchFocused(), 1);
  const request = ui.pending.at(-1);
  assert.equal(request.url.searchParams.get('dir'), '~/Downloads');
  assert.equal(request.url.searchParams.get('q'), pdf);
  await ui.reply(request, [pdf]);
  await ui.reply(ui.pending[0], ['stale.pdf'], '/workspace');
  assert.deepEqual(ui.key(), { stopped: true, prevented: true });
  ui.key();
  assert.deepEqual(ui.files, ['existing.mjs', `${downloads}/${pdf}`]);
});

test('does not add an obsolete, ambiguous, or IME result', async () => {
  const ui = fixture();
  ui.type('报告');
  ui.advance();
  await ui.reply(ui.pending.at(-1), ['报告甲.pdf', '报告乙.pdf'], '/workspace');
  ui.key();
  assert.deepEqual(ui.files, []);
  ui.type('报告甲');
  assert.equal(ui.picker().find('option'), undefined);
  ui.key();
  ui.advance();
  await ui.reply(ui.pending.at(-1), ['报告甲.pdf'], '/workspace');
  assert.equal(ui.key({ nativeEvent: { isComposing: true } }).prevented, false);
  assert.deepEqual(ui.files, []);
  ui.key();
  assert.deepEqual(ui.files, ['报告甲.pdf']);
});

test('references multiple desktop file types through the native bridge, once per file', () => {
  const calls = [];
  const documents = [
    { name: pdf, type: 'application/pdf' },
    { name: '行程.docx', type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
    { name: '说明.txt', type: 'text/plain' },
    { name: 'README', type: '' },
  ];
  const ui = fixture({ pathFor: file => { calls.push(file); return `${downloads}/${file.name}`; } });
  const result = ui.drop(documents);
  assert.deepEqual(calls, documents);
  assert.deepEqual(Array.from(result.files), documents.map(file => `${downloads}/${file.name}`));
  assert.equal(result.picking, false);
  assert.deepEqual(ui.notices, []);
});

test('keeps legacy desktop paths and falls back to lookup when a browser hides the path', () => {
  const ui = fixture({ pathFor: () => { throw new Error('No native path'); } });
  const result = ui.drop([{ name: 'legacy.pdf', path: `${downloads}/legacy.pdf` }, { name: pdf }]);
  assert.deepEqual(Array.from(result.files), [`${downloads}/legacy.pdf`]);
  assert.equal(result.picking, true);
  assert.equal(result.seek.q, pdf);
});

test('does not let a Finder folder invalidate the files in the same drop', () => {
  const ui = fixture({ pathFor: file => `${downloads}/${file.name}` });
  const dropped = [{ name: '行程' }, { name: '行程.txt' }];
  const items = dropped.map((file, i) => ({ kind: 'file', getAsFile: () => file, webkitGetAsEntry: () => ({ isDirectory: i === 0 }) }));
  const result = ui.drop(dropped, items);
  assert.deepEqual(Array.from(result.files), [`${downloads}/行程.txt`]);
});

test('a mixed drop keeps the image as an image attachment and the document as a file reference', async () => {
  const ui = fixture({ pathFor: file => `${downloads}/${file.name}` });
  ui.drop([{ name: '示意图.png', type: 'image/png' }, { name: '说明.txt', type: 'text/plain' }]);
  await new Promise(setImmediate);
  const result = ui.draft();
  assert.equal(ui.imageUploads[0].name, '示意图.png');
  assert.deepEqual(Array.from(result.images, image => image.id), ['fixture-image']);
  assert.deepEqual(Array.from(result.files), [`${downloads}/说明.txt`]);
});
