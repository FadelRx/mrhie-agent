const test = require('node:test');
const assert = require('node:assert/strict');
const mysql = require('mysql2/promise');
const pack = require('../src/pack');

test('conflicting HNs never fall back from a null verified CID to the requested CID', () => {
  const prev = { hn: [{ hn: 'FIRST_HN', verified_cid: null }] };
  const binds = pack.resolveBinds({ cid: '$hn.verified_cid' }, { key: 'UNVERIFIED', prev });
  assert.deepEqual(binds, { cid: null });
});

test('on-demand distinguishes missing required HN from a successful query returning no drugs', async t => {
  let found = false;
  t.mock.method(pack, 'fetchPacks', async () => ({
    packs: [{
      job: 'ondemand_visit_detail', on_demand: true, driver: {},
      datasets: [
        { name: 'hn', required: true, sql: 'FIND_HN' },
        { name: 'opd', sql: 'MEDS', bind: { hn: '$hn.hn' } },
        { name: 'visit_status', sql: 'STATUS', bind: { cid: '$hn.verified_cid', opdVns: '$req.opdVns' } },
      ],
    }],
  }));
  t.mock.method(mysql, 'createConnection', async options => {
    assert.deepEqual(options.dateStrings, ['DATE']);
    return {
      on() {}, async ping() {}, async end() {},
      async query(sql, binds) {
        if (sql === 'FIND_HN') return [found ? [{ hn: 'SYNTHETIC', verified_cid: 'VERIFIED' }] : []];
        if (sql === 'STATUS') {
          assert.deepEqual(binds, { cid: 'VERIFIED', opdVns: ['V1'] });
          return [[{ visit_date: '2026-12-12', med_count: 0 }]];
        }
        return [[]];
      },
    };
  });
  const { handleFetch } = require('../src/ondemand');
  const request = { cid: '0000000000000', visits: [{ visit_type: 'OPD', visit_no: 'V1' }] };
  await assert.rejects(handleFetch({ hosxp: {} }, request), { message: 'required dataset unavailable' });
  found = true;
  const response = await handleFetch({ hosxp: {} }, request);
  assert.deepEqual(response.datasets, {
    hn: [{ hn: 'SYNTHETIC', verified_cid: 'VERIFIED' }], opd: [], visit_status: [{ visit_date: '2026-12-12', med_count: 0 }],
  });
});
