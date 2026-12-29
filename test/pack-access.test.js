const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir, rmDir } = require('./helpers/agent');

for (const status of [401, 403]) {
  test('a cached pack cannot override HTTP ' + status, async t => {
    const dir = tmpDir();
    t.after(() => rmDir(dir));
    const cache = path.join(dir, 'cache.json');
    fs.writeFileSync(cache, JSON.stringify([{ job: 'old' }]));
    t.mock.method(require('../src/identity'),'get',async()=>{throw Object.assign(new Error('denied'),{status});});
    delete require.cache[require.resolve('../src/pack')];
    const { fetchPacks }=require('../src/pack');
    const config = { hospitalCode:'TEST', hub:{ url:'https://example.invalid', apiKey:'fixture' } };
    await assert.rejects(fetchPacks(config, cache), { status });
    assert.equal(fs.existsSync(cache),false);
  });
}
