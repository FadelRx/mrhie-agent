const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const mysql = require('mysql2/promise');
const packModule = require('../src/pack');
const push = require('../src/push');

const previous = { lastSyncStartedAt: '2024-01-09T00:00:00.000Z', lastSuccessAt: '2024-01-09T00:01:00.000Z' };
const pack = {
  job: 'synthetic',
  driver: { sql: 'LIST_KEYS', key: 'key', bind: { since: '$since' } },
  datasets: [{ name: 'rows', sql: 'LOAD_ROWS', bind: { key: '$key' } }],
};

function fixture(t, startingState = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'mrhie-sync-test-'));
  const oldStatePath = process.env.AGENT_STATE;
  const statePath = process.env.AGENT_STATE = path.join(temp, 'state.json');
  fs.writeFileSync(statePath, JSON.stringify(startingState));
  const syncPath = require.resolve('../src/sync');
  t.after(() => {
    delete require.cache[syncPath];
    if (oldStatePath === undefined) delete process.env.AGENT_STATE;
    else process.env.AGENT_STATE = oldStatePath;
    fs.rmSync(temp, { recursive: true, force: true });
  });

  const sent = [];
  const cutoffs = [];
  const controls = {
    failKey: null,
    failDriver: false,
    respond: (items) => ({ ingested: items.length, errors: [] }),
  };
  t.mock.method(packModule, 'fetchPacks', async () => ({ packs: [pack], source: 'test' }));
  t.mock.method(mysql, 'createConnection', async () => ({
    async query(sql, binds) {
      if (sql === 'SET SESSION max_statement_time = ?') return [];
      if (sql === 'LIST_KEYS') {
        cutoffs.push(binds.since);
        if (controls.failDriver) throw new Error('synthetic driver error');
        return [[{ key: 'A' }, { key: 'B' }]];
      }
      assert.equal(sql, 'LOAD_ROWS');
      if (controls.failKey === 'all' || controls.failKey === binds.key) throw new Error();
      return [[{ value: binds.key }]];
    },
    async end() {},
  }));
  t.mock.method(push, 'pushItems', async (_hub, _hospital, _job, items) => {
    sent.push(items.map(item => item.key));
    return controls.respond(items);
  });
  const { runSync } = require(syncPath);
  return {
    controls, sent, cutoffs,
    run: () => runSync({ hospitalCode: 'SYNTHETIC', hosxp: {}, hub: {}, sync: { overlapDays: 0 } }),
    state: () => JSON.parse(fs.readFileSync(statePath, 'utf8')).jobs?.synthetic,
  };
}

test('a per-key query failure preserves the watermark and retries the previous window', async (t) => {
  const fx = fixture(t, { jobs: { synthetic: previous } });
  fx.controls.failKey = 'B';
  await fx.run();
  assert.equal(fx.state().lastSyncStartedAt, previous.lastSyncStartedAt);
  assert.equal(fx.state().lastSuccessAt, previous.lastSuccessAt);
  assert.equal(fx.state().lastRun.ok, false);
  assert.equal(fx.state().lastRun.buildErrors, 1);
  assert.deepEqual(fx.sent, [['A']]);

  fx.controls.failKey = null;
  await fx.run();
  assert.deepEqual(fx.sent, [['A'], ['A', 'B']]);
  assert.deepEqual(fx.cutoffs, ['2024-01-09', '2024-01-09']);
  assert.ok(fx.state().lastSyncStartedAt > previous.lastSyncStartedAt);
  assert.ok(fx.state().lastSuccessAt > previous.lastSuccessAt);
  assert.equal(fx.state().lastRun.ok, true);
});

test('all per-key queries failing on the first run does not create a watermark', async (t) => {
  const fx = fixture(t);
  fx.controls.failKey = 'all';
  await fx.run();
  assert.equal(fx.state().lastSyncStartedAt, undefined);
  assert.equal(fx.state().lastSuccessAt, undefined);
  assert.equal(fx.state().lastRun.buildErrors, 2);
  assert.equal(fx.state().lastRun.ok, false);
  assert.deepEqual(fx.sent, []);
});

test('a failed driver query leaves the saved successful state intact', async (t) => {
  const fx = fixture(t, { jobs: { synthetic: previous } });
  fx.controls.failDriver = true;
  await fx.run();
  assert.deepEqual(fx.state(), previous);
  assert.deepEqual(fx.sent, []);
});

test('partial receipts retry next cycle without applying HTTP retry backoff', async (t) => {
  const fx = fixture(t, { jobs: { synthetic: previous } });
  fx.controls.respond = () => ({ ingested: 1, errors: [{ key: 'B', error: 'item ingest failed' }], status: 'partial' });
  await fx.run();
  assert.equal(fx.state().lastSyncStartedAt, previous.lastSyncStartedAt);
  assert.equal(fx.state().lastRun.ok, false);
  assert.equal(fx.state().lastRun.ingested, 1);
  assert.deepEqual(fx.sent, [['A', 'B']]);

  fx.controls.respond = (items) => ({ ingested: items.length, errors: [] });
  await fx.run();
  assert.deepEqual(fx.cutoffs, ['2024-01-09', '2024-01-09']);
  assert.equal(fx.state().lastRun.ok, true);
});

test('retryable HTTP failures still retry the same batch before advancing', async (t) => {
  const fx = fixture(t, { jobs: { synthetic: previous } });
  fx.controls.respond = (items) => {
    if (fx.sent.length === 1) throw Object.assign(new Error('synthetic HTTP failure'), { status: 503 });
    return { ingested: items.length, errors: [] };
  };
  await fx.run();
  assert.deepEqual(fx.sent, [['A', 'B'], ['A', 'B']]);
  assert.ok(fx.state().lastSyncStartedAt > previous.lastSyncStartedAt);
  assert.equal(fx.state().lastRun.ok, true);
});
