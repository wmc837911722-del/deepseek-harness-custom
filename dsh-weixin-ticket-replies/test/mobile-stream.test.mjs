import assert from 'node:assert/strict';
import { createCipheriv } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { imPackage } from './candidate.mjs';

const load = file => import(pathToFileURL(join(imPackage, 'src/channels', file)));
const { extractWeixinFiles } = await load('weixin/weixin-api.mjs');
const { prefetchInboundFiles } = await load('shared/inbound-file.mjs');
const contents = Buffer.alloc(3 * 1024 * 1024 + 5, 17);
function upload(size, signal) {
  const key = Buffer.alloc(16, 8);
  const input = { item_list: [{ type: 4, file_item: {
    media: { encrypt_query_param: 'fixture', aes_key: key.toString('base64') },
    file_name: '附件.zip', len: String(size),
  } }] };
  let opens = 0;
  async function fetchImpl() {
    opens++;
    return { ok: true, status: 200, arrayBuffer() { throw new Error('unexpected whole-file read'); },
      body: (async function* () {
        const enc = createCipheriv('aes-128-ecb', key, null);
        for (let i = 0; i < contents.length; i += 65539) yield enc.update(contents.subarray(i, i + 65539));
        yield enc.final();
      })() };
  }
  const files = extractWeixinFiles(input, { fetchImpl });
  const prefetched = prefetchInboundFiles({ files }, { signal });
  return { get: () => prefetched.files[0].load({ signal }), opens: () => opens };
}

test('queued mobile files stay lazy and can be staged again without an empty second upload', async () => {
  const input = upload(contents.length);
  const { stream } = await input.get();
  assert.equal(input.opens(), 0);
  for (let pass = 1; pass <= 2; pass++) {
    let offset = 0;
    for await (const chunk of stream) {
      assert.ok(chunk.length <= 65552);
      assert.deepEqual(chunk, contents.subarray(offset, offset + chunk.length));
      offset += chunk.length;
    }
    assert.equal(offset, contents.length);
    assert.equal(input.opens(), pass);
  }
});

test('an incomplete or cancelled mobile upload never completes staging', async () => {
  const bad = await upload(contents.length + 1).get();
  await assert.rejects(async () => { for await (const chunk of bad.stream) assert.ok(chunk.length); }, /Incomplete/);
  const controller = new AbortController();
  const { stream } = await upload(contents.length, controller.signal).get();
  const it = stream[Symbol.asyncIterator]();
  assert.equal((await it.next()).done, false);
  controller.abort();
  await assert.rejects(it.next(), { name: 'AbortError' });
});
