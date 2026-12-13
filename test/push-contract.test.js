const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { tmpDir, rmDir } = require('./helpers/agent');

test('the encrypted batch carries the sync phase and preserves calendar dates', async t => {
  const dir = tmpDir();
  const original = process.env.AGENT_KEYPIN;
  process.env.AGENT_KEYPIN = path.join(dir, 'synthetic-keypin.json');
  t.after(() => {
    if (original == null) delete process.env.AGENT_KEYPIN;
    else process.env.AGENT_KEYPIN = original;
    delete require.cache[require.resolve('../src/push')];
    rmDir(dir);
  });
  const { pushItems } = require('../src/push');
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const fingerprint = crypto.createHash('sha256')
    .update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
  const received = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.endsWith('/pubkey')) {
      return Response.json({ publicKey: publicKey.export({ type: 'spki', format: 'pem' }), fingerprint });
    }
    assert.equal(url, 'https://hub.invalid/api/ingest');
    const { enc } = JSON.parse(init.body);
    const key = crypto.privateDecrypt({ key: privateKey, oaepHash: 'sha256' }, Buffer.from(enc.k, 'base64'));
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(enc.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(enc.tag, 'base64'));
    received.push(JSON.parse(Buffer.concat([decipher.update(enc.d, 'base64'), decipher.final()]).toString()));
    return Response.json({ status: 'success', received: 1, ingested: 1 });
  });
  const items = [{ key: 'A', datasets: { opd: [{ visit_date: '2026-12-12' }] } }];
  for (const sync of ['running', 'partial', 'success', 'sample']) {
    await pushItems({ url: 'https://hub.invalid', apiKey: 'test' }, 'TEST', 'synthetic', items, sync);
    assert.deepEqual(received.at(-1), { job: 'synthetic', items, sync });
  }
});

test('only internally consistent complete receipts pass; legacy receipts remain supported', () => {
  const { batchResult } = require('../src/push');
  assert.equal(batchResult({ ingested: 2, errors: [] }, 2).ok, true);
  for (const receipt of [
    null, {}, { status: 'failed', ingested: 2 }, { status: 'partial', ingested: 2 },
    { ingested: 1 }, { ingested: '2' }, { received: 1, ingested: 2 }, { ingested: 2, errors: [{}] },
  ]) {
    assert.equal(batchResult(receipt, 2).ok, false);
  }
});
