import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './handoff-fixture.mjs';

const image = { type: 'image', attachment: { attachmentId: 'image-test01', name: '签收照片.png',
  mediaType: 'image/png', bytes: 384, width: 12, height: 16 } };
const file = { type: 'file', attachment: { attachmentId: 'file-test01', name: '十二月 对账单.xlsx', bytes: 476 } };
const duplicate = { type: 'file', attachment: { ...file.attachment, attachmentId: 'file-test02', bytes: 512 } };
const text = { type: 'text', text: '请核对附件。' };
const attachments = blocks => blocks.filter(block => block.type === 'image' || block.type === 'file');

for (const [name, content] of [['image only', [image]], ['file only', [file]], ['mixed', [text, image, file]]]) {
  test('mobile Weixin ' + name + ' reaches the worker and survives restart before tool/result', async t => {
    const h = await fixture(t, { content, imFirst: name === 'file only' });
    const { id } = await h.dispatch('mobile');
    assert.deepEqual(attachments(h.workerContent(id)), attachments(content));
    const scope = h.api.tickets.get(id).mediaScope;
    assert.match(scope, /^weixin:[a-f0-9]{64}$/);
    await h.restart();
    const saved = h.api.tickets.get(id);
    assert.equal(saved.mediaScope, scope);
    assert.deepEqual(saved.images ?? [], content.includes(image) ? [image.attachment.attachmentId] : []);
    assert.deepEqual(saved.fileAttachments ?? [], content.includes(file) ? [file.attachment] : []);
    assert.equal(h.ledger.getBinding(id).toUserId, 'synthetic-owner');
    assert.equal(h.sent.length, 1);
  });
}

for (const [name, selectors, expected] of [
  ['filename', { files: [file.attachment.name] }, [file]],
  ['file ID', { files: [file.attachment.attachmentId] }, [file]],
  ['image ID', { images: [image.attachment.attachmentId] }, [image]],
  ['no selection', {}, []],
]) {
  test('later Weixin turn selects only the requested attachments by ' + name, async t => {
    const h = await fixture(t, { content: [image, file] });
    h.receive([text]);
    const { id } = await h.dispatch('later', selectors);
    assert.deepEqual(attachments(h.workerContent(id)), expected);
  });
}

test('duplicate filenames require an explicit file ID', async t => {
  const h = await fixture(t, { content: [file, duplicate] });
  await assert.rejects(h.dispatch('ambiguous', { files: [file.attachment.name] }), /unique file/i);
  assert.equal(h.api.tickets.list().length, 0);
  const { id } = await h.dispatch('unique', { files: [duplicate.attachment.attachmentId] });
  assert.deepEqual(attachments(h.workerContent(id)), [duplicate]);
});

for (const changed of [{ sender: 'other-owner' }, { botId: 'other-channel' }]) {
  test('attachment selectors cannot cross Weixin ' + Object.keys(changed)[0] + ' in a shared router', async t => {
    const h = await fixture(t, { content: [image, file] });
    h.receive([text], changed);
    await assert.rejects(h.dispatch('image', { images: [image.attachment.attachmentId] }), /selected conversation/i);
    await assert.rejects(h.dispatch('file', { files: [file.attachment.attachmentId] }), /unique file/i);
    await assert.rejects(h.dispatch('name', { files: [file.attachment.name] }), /unique file/i);
    assert.equal(h.api.tickets.list().length, 0);
    assert.deepEqual(h.ledger.awaitingDispatches(), []);
  });
}

test('two earlier uploads with one filename must be selected by exact ID', async t => {
  const h = await fixture(t, { content: [file] });
  h.receive([duplicate]);
  h.receive([text]);
  await assert.rejects(h.dispatch('name', { files: [file.attachment.name] }), /unique file/i);
  const { id } = await h.dispatch('older', { files: [file.attachment.attachmentId] });
  assert.deepEqual(attachments(h.workerContent(id)), [file]);
});

test('eleven mobile images require explicit batches without dropping the first image', async t => {
  const content = Array.from({ length: 11 }, (_, i) => ({
    type: 'image', attachment: { ...image.attachment, attachmentId: 'mobile-image-' + i },
  }));
  const h = await fixture(t, { content });
  const ids = content.map(block => block.attachment.attachmentId);
  await assert.rejects(h.dispatch('implicit'), /Too many images/);
  await assert.rejects(h.dispatch('all', { images: ids }), /Too many images/);
  assert.equal(h.api.tickets.list().length, 0);
  for (const batch of [content.slice(0, 1), content.slice(1)]) {
    const images = batch.map(block => block.attachment.attachmentId);
    const { id } = await h.dispatch('batch-' + batch.length, { images });
    assert.deepEqual(attachments(h.workerContent(id)), batch);
    assert.deepEqual(h.api.tickets.get(id).images, images);
  }
});

test('a current file and an earlier namesake require a unique ID for an explicit selection', async t => {
  const h = await fixture(t, { content: [file] });
  h.receive([duplicate]);
  await assert.rejects(h.dispatch('ambiguous-name', { files: [file.attachment.name] }), /unique file/i);
  const exact = await h.dispatch('first-id', { files: [file.attachment.attachmentId] });
  assert.deepEqual(attachments(h.workerContent(exact.id)), [file]);
  const current = await h.dispatch('this-message');
  assert.deepEqual(attachments(h.workerContent(current.id)), [duplicate]);
});

test('a queued mobile assignment retains its ten original images on overflow', async t => {
  const content = Array.from({ length: 10 }, (_, i) => ({
    type: 'image', attachment: { ...image.attachment, attachmentId: 'queued-mobile-image-' + i },
  }));
  const h = await fixture(t, { content });
  h.api.slots.setMax(1);
  assert.equal(h.api.slots.acquire('occupied'), true);
  const { id, respond } = await h.dispatch('queue');
  respond();
  const before = structuredClone(h.api.tickets.get(id));
  assert.equal(before.startedAt, undefined);
  assert.deepEqual(before.images, content.map(block => block.attachment.attachmentId));
  h.receive([image]);
  await assert.rejects(h.dispatch('overflow', { ticket: id }), /Too many images on this queued task/);
  assert.deepEqual(h.api.tickets.get(id), before);
});
