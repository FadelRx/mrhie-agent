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
  const {config}=require('./helpers/keys').fixture(t);
  // Synthetic runner jobs isolate scheduling. The real outbox and receipt checks remain in use.
  t.mock.method(require('../src/protocol'),'ingest',value=>value);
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
  const phases = [];
  const cutoffs = [];
  const controls = {
    packs: [pack],
    keys: ['A', 'B'],
    skipKey: null,
    failKey: null,
    failDriver: false,
    respond: (items) => ({ ingested: items.length, errors: [] }),
  };
  t.mock.method(packModule, 'fetchPacks', async () => ({ packs: controls.packs, source: 'test' }));
  t.mock.method(mysql, 'createConnection', async (options) => ({
    async query(sql, binds) {
      assert.deepEqual(options.dateStrings, ['DATE']);
      if (sql === 'SET SESSION max_statement_time = ?') return [];
      if (sql === 'LIST_KEYS') {
        cutoffs.push(binds.since);
        if (controls.failDriver) throw new Error('synthetic driver error');
        return [controls.keys.map(key => ({ key }))];
      }
      assert.equal(sql, 'LOAD_ROWS');
      if (controls.skipKey === binds.key) return [[]];
      if (controls.failKey === 'all' || controls.failKey === binds.key) throw new Error();
      return [[{ value: binds.key }]];
    },
    async end() {},
  }));
  t.mock.method(push, 'sendPrepared', async (_hub,_hospital,entry)=>{
    const {job,items,sync}=entry.body;
    sent.push(items.map(item => item.key));
    phases.push(sync);
    const rec=controls.respond(items,job);
    return {job:'medrecon',messageIds:items.map(i=>i.messageId),received:items.length,
      status:rec.ingested===items.length?'success':rec.ingested?'partial':'failed',ingested:rec.ingested,
      errors:items.slice(rec.ingested).map((_,n)=>({index:n+rec.ingested,error:'item ingest failed'}))};
  });
  const { runSync } = require(syncPath);
  return {
    controls, sent, phases, cutoffs,
    run: (limit, batchSize) => runSync({ ...config,hosxp:{},
      _maxKeys: limit, sync: { overlapDays: 0, batchSize } }),
    state: () => JSON.parse(fs.readFileSync(statePath, 'utf8')).jobs?.synthetic,
  };
}

test('a per-key query failure preserves the watermark and retries the previous window', async (t) => {
  const fx = fixture(t, { jobs: { synthetic: previous } });
  fx.controls.failKey = 'B';
  assert.equal(await fx.run(), false);
  assert.deepEqual(fx.phases, ['partial']);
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

test('a failed driver query records a failure while preserving prior success timestamps', async (t) => {
  const fx = fixture(t, { jobs: { synthetic: previous } });
  fx.controls.failDriver = true;
  assert.equal(await fx.run(), false);
  const { lastRun, ...preserved } = fx.state();
  assert.deepEqual(preserved, previous);
  assert.equal(lastRun.status, 'failed');
  assert.equal(lastRun.ok, false);
  assert.deepEqual(fx.sent, []);
});

test('partial receipts retry next cycle without applying HTTP retry backoff', async (t) => {
  const fx = fixture(t, { jobs: { synthetic: previous } });
  fx.controls.respond = () => ({ ingested: 1, errors: [{ key: 'B', error: 'item ingest failed' }], status: 'partial' });
  assert.equal(await fx.run(), false);
  assert.equal(fx.state().lastRun.status, 'partial');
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
  assert.deepEqual(fx.phases, ['success', 'success']);
  assert.ok(fx.state().lastSyncStartedAt > previous.lastSyncStartedAt);
  assert.equal(fx.state().lastRun.ok, true);
});

test('a sample never advances either timestamp, even when the whole list fits', async t => {
  const fx = fixture(t, { jobs: { synthetic: previous } });
  for (const limit of [1, 5]) {
    assert.equal(await fx.run(limit), true);
    assert.equal(fx.state().lastRun.sample, true);
    assert.equal(fx.state().lastRun.driverTotal, 2);
    assert.equal(fx.state().lastSyncStartedAt, previous.lastSyncStartedAt);
    assert.equal(fx.state().lastSuccessAt, previous.lastSuccessAt);
  }
  assert.equal(await fx.run(), true);
  assert.deepEqual(fx.sent, [['A'], ['A', 'B'], ['A', 'B']]);
  assert.deepEqual(fx.phases, ['sample', 'sample', 'success']);
  assert.deepEqual(fx.cutoffs, Array(3).fill('2024-01-09'));
  assert.equal(fx.state().lastRun.sample, false);
});

test('only the final batch of a complete run signals success', async t => {
  const fx = fixture(t, { jobs: { synthetic: previous } });
  fx.controls.respond = () => fx.sent.length === 1 ? { status: 'failed', ingested: 0 } : { ingested: 1 };
  assert.equal(await fx.run(undefined, 1), false);
  assert.deepEqual(fx.phases, ['running', 'partial']);
  assert.equal(fx.state().lastSyncStartedAt, previous.lastSyncStartedAt);
  assert.equal(await fx.run(undefined, 1), true);
  assert.deepEqual(fx.phases.slice(2), ['running', 'success']);
});

test('missing required rows mark the whole cycle partial and do not skip the affected window', async t => {
  const fx = fixture(t);
  fx.controls.packs = [{ ...pack, datasets: [{ ...pack.datasets[0], required: true }] }];
  fx.controls.skipKey = 'B';
  assert.equal(await fx.run(), false);
  assert.deepEqual(fx.phases, ['partial']);
  assert.equal(fx.state().lastRun.skipped, 1);
  assert.equal(fx.state().lastSuccessAt, undefined);
});

test('failure of one job does not hide or block a successful sibling job', async t => {
  const fx = fixture(t);
  fx.controls.packs = [{ ...pack, job: 'other' }, pack];
  fx.controls.respond = (items, job) => ({ ingested: job === 'other' ? 0 : items.length });
  assert.equal(await fx.run(), false);
  assert.equal(fx.state().lastRun.ok, true);
  assert.equal(fx.sent.length, 2);
});

test('no rows needs no extra push, and a missing job is not a successful sync', async t => {
  const fx = fixture(t);
  fx.controls.keys = [];
  assert.equal(await fx.run(), true);
  assert.equal(fx.state().lastRun.keys, 0);
  assert.deepEqual(fx.phases, []);
  fx.controls.packs = [];
  assert.equal(await fx.run(), false);
});

test('an invalid batch size fails before any query or push and preserves the watermark', async t => {
  const fx = fixture(t, { jobs: { synthetic: previous } });
  assert.equal(await fx.run(undefined, -1), false);
  assert.equal(fx.state().lastSyncStartedAt, previous.lastSyncStartedAt);
  assert.deepEqual(fx.cutoffs, []);
  assert.deepEqual(fx.sent, []);
});

test('Thai calendar days apply to both incremental and full cutoffs across midnight', () => {
  const { computeCutoff } = require('../src/sync');
  const cfg = { sync: { overlapDays: 0, sinceDays: 1 } };
  const date = result => result.cutoff.toISOString().slice(0, 10);
  const state = { lastSyncStartedAt: '2026-12-31T16:59:59.999Z' };
  assert.equal(date(computeCutoff(cfg, {}, state, false)), '2026-12-31');
  state.lastSyncStartedAt = '2026-12-31T17:00:00.000Z';
  assert.equal(date(computeCutoff(cfg, {}, state, false)), '2027-01-01');
  assert.equal(date(computeCutoff(cfg, { sync: { overlapDays: 2 } }, state, false)), '2026-12-30');
  assert.equal(date(computeCutoff(cfg, {}, state, true, new Date('2024-02-29T17:00:00Z'))), '2024-02-29');
});
