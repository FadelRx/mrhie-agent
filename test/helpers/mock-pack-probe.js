// Test preloader used only by probe-bindings.test.js. Reject all unexpected calls.
const assert = require('node:assert/strict');
const mysql = require('mysql2/promise');
globalThis.fetch = async () => { throw new Error('no external services'); };
mysql.createConnection = async () => ({
  async query(input, binds) {
    const sql = typeof input === 'string' ? input : input.sql;
    if (sql === 'KEYS') return [[{ cid: 'PRIVATE_KEY' }]];
    if (sql === 'LOOKUP') {
      assert.equal(binds.cid, 'PRIVATE_KEY');
      return [[{ hn: 'PRIVATE_HN', verified_cid: 'PRIVATE_VERIFIED' }]];
    }
    if (sql === 'QUERY') {
      assert.deepEqual(binds, { cid: 'PRIVATE_VERIFIED', hn: 'PRIVATE_HN' });
      throw new Error('synthetic timeout');
    }
    if (sql === 'ANALYZE FORMAT=JSON QUERY') {
      assert.deepEqual(binds, { cid: 'PRIVATE_VERIFIED', hn: 'PRIVATE_HN' });
      console.log('analyze-ok');
      return [[{ ANALYZE: '{}' }]];
    }
    if (sql === 'EXPLAIN QUERY') {
      assert.deepEqual(binds, { cid: 'PRIVATE_CID', hn: 'PRIVATE_HN', vns: ['TEST_VN'], ans: ['TEST_AN'] });
      console.log('explain-ok');
      return [[]];
    }
    if (sql === 'EXPLAIN KEYS' || sql === 'EXPLAIN LOOKUP') return [[]];
    throw new Error('unexpected query');
  },
  async end() {},
});

// The probe runs a synthetic SQL dialect, restricted to this disposable process.
require('../../src/pack-manifest.json')['medrecon/3']=process.env.TEST_PACK_DIGEST;
