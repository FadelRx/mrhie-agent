const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');
const { INDEX, agentEnv, tmpDir, rmDir, freePort, startAgent, request } = require('./helpers/agent');

const preload = ['--require', path.join(__dirname, 'helpers', 'synthetic-sync.js')];
const config = {
  hospitalCode: 'SYNTHETIC', hub: { url: 'https://hub.invalid', apiKey: 'test' },
  hosxp: { host: 'hosxp.invalid', user: 'test', password: 'test' }, schedule: { enabled: true },
};

test('single-run exit code reflects batch outcome; malformed --limit cannot start a full job', t => {
  const dir = tmpDir();
  t.after(() => rmDir(dir));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(config));
  const once = (status, ...args) => {
    const env = agentEnv(dir, { TEST_RECEIPT: status, EXPECT_SYNC: args.length ? 'sample' : 'success' });
    const child = spawnSync(process.execPath, [...preload, INDEX, '--once', ...args], {
      env, cwd: dir, timeout: 10000, encoding: 'utf8',
    });
    assert.ifError(child.error);
    return child.status;
  };
  assert.equal(once('success', '--limit', '0'), 1);
  assert.equal(once('success', '--limit', 'oops'), 1);
  assert.equal(fs.existsSync(path.join(dir, '.sync-state.json')), false);
  assert.equal(once('success', '--limit', '1'), 0);
  assert.equal(once('failed'), 1);
  assert.equal(once('partial'), 1);
  assert.equal(once('success'), 0);
});

for (const status of ['success', 'partial', 'failed']) {
  test('setup sends a sample and reports ' + status + ' without changing sync history', async t => {
    const dir = tmpDir();
    t.after(() => rmDir(dir));
    const port = await freePort();
    const env = agentEnv(dir, {
      SETUP_PORT: String(port), SETUP_HOST: '127.0.0.1', EXPECT_SYNC: 'sample', TEST_RECEIPT: status,
    });
    const server = await startAgent({ env, port, nodeArgs: preload });
    t.after(() => server.stop());
    assert.ok(server.ready, server.output());
    const response = await request('127.0.0.1', port, {
      path: '/api/test-sync', method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...config, pushOne: true }),
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, status === 'success');
    const receipt = response.json.jobs[0].push;
    assert.equal(receipt.status, status);
    assert.equal(receipt.ok, status === 'success');
    assert.equal(receipt.ingested, status === 'success' ? 2 : status === 'partial' ? 1 : 0);
    assert.equal(fs.existsSync(env.AGENT_STATE), false);

    // Execute the setup page's inline renderer against the synthetic server response.
    const page = await request('127.0.0.1', port);
    const nodes = {};
    const context = {
      document: { getElementById(id) { return nodes[id] ||= { style: {} }; } },
      setInterval() {}, confirm: () => true,
      fetch: async url => ({ json: async () => url === '/api/test-sync' ? response.json : {} }),
    };
    vm.runInNewContext(page.body.match(/<script>([\s\S]*?)<\/script>/)[1], context);
    await context.runTestSync();
    assert.equal(nodes.st_test.className, status === 'success' ? 'status show ok' : 'status show bad');
    assert.match(nodes.test_result.innerHTML, status === 'success' ? /ส่งตัวอย่างสำเร็จ/
      : status === 'partial' ? /Hub รับตัวอย่างไม่ครบ/ : /ส่งตัวอย่างไม่สำเร็จ/);
    context.renderStatus({ hasConfig: true, jobs: { synthetic: { lastRun: receipt } } });
    assert.match(nodes.status_body.innerHTML, status === 'success' ? /รอบล่าสุดสำเร็จ/
      : status === 'partial' ? /รอบล่าสุดสำเร็จบางส่วน/ : /รอบล่าสุดไม่สำเร็จ/);
    assert.doesNotMatch(nodes.status_body.innerHTML, /undefined|NaN/);
  });
}
