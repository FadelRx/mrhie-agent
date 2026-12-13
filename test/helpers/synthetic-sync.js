// Preload in test subprocesses before src/index.js imports its dependencies.
// No external database or HTTP service is required.
const mysql = require('mysql2/promise');
const pack = require('../../src/pack');
const push = require('../../src/push');

pack.fetchPacks = async () => ({
  source: 'synthetic',
  packs: [{
    job: 'synthetic', driver: { sql: 'KEYS', key: 'key' },
    datasets: [{ name: 'rows', sql: 'DETAIL' }],
  }],
});
mysql.createConnection = async () => ({
  async query(sql) { return sql === 'KEYS' ? [[{ key: 'A' }, { key: 'B' }]] : [[]]; },
  async end() {},
});
push.pushItems = async (_hub, _code, _job, items, sync) => {
  if (sync !== process.env.EXPECT_SYNC) throw Object.assign(new Error('unexpected sync marker'), { status: 400 });
  const status = process.env.TEST_RECEIPT;
  const ingested = status === 'success' ? items.length : status === 'partial' ? 1 : 0;
  return { status, received: items.length, ingested, errors: [] };
};
