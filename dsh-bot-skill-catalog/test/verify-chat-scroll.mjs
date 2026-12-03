import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const source = readFileSync(join(process.argv[2], 'client.js'), 'utf8');

function transcript() {
  const effects = [];
  let resized;
  let top = 0;
  const viewport = {
    clientHeight: 400,
    scrollHeight: 1000,
    get scrollTop() { return top; },
    set scrollTop(value) { top = Math.max(0, Math.min(this.scrollHeight - this.clientHeight, value)); },
  };
  const hook = runInNewContext(`${source.slice(source.indexOf('    function useStickToBottom('), source.indexOf('    // --- a bot\'s question'))}\nuseStickToBottom('initial')`, {
    useRef: (current) => ({ current }),
    useEffect: (effect) => effects.push(effect),
    ResizeObserver: class {
      constructor(callback) { resized = callback; }
      observe() {}
      disconnect() {}
    },
  });
  hook.box.current = viewport;
  hook.content.current = {};
  effects.forEach((effect) => effect());
  return {
    hook,
    viewport,
    scrollTo(value) {
      viewport.scrollTop = value;
      hook.onScroll({ currentTarget: viewport });
    },
    appendContent() {
      viewport.scrollHeight += 40;
      resized();
    },
  };
}

test('a small upward scroll stops following while output grows, and returning to the bottom resumes it', () => {
  const view = transcript();
  assert.equal(view.viewport.scrollTop, 600);
  view.scrollTo(576);
  view.appendContent();
  assert.equal(view.viewport.scrollTop, 576);

  view.scrollTo(640);
  view.appendContent();
  assert.equal(view.viewport.scrollTop, 680);
});

const senders = [
  ['main chat', '    function ChatTab(', '      // A pasted link previews'],
  ['reply thread', '    function ThreadPane(', '      const count = replies.filter'],
];

for (const [label, section, next] of senders) {
  test(`a delayed send acknowledgement respects scroll position in the ${label}`, async () => {
    const view = transcript();
    let acknowledge;
    const response = new Promise((resolve) => { acknowledge = resolve; });
    const end = source.indexOf(next, source.indexOf(section));
    const start = source.lastIndexOf('      const send = () => {', end);
    const send = runInNewContext(`${source.slice(start, end)}\nsend`, {
      text: 'A synthetic draft',
      canSend: true,
      att: { images: [], files: [], clear() {} },
      quote: null,
      rootId: 'fixture-thread',
      setText() {},
      setQuote() {},
      thread: view.hook,
      stick: view.hook,
      sendText: () => response,
      onSend: () => response,
      reload() {},
    });
    view.scrollTo(400);
    send();
    assert.equal(view.viewport.scrollTop, 600);
    view.scrollTo(400);
    acknowledge();
    await response;
    assert.equal(view.viewport.scrollTop, 400);
  });
}
