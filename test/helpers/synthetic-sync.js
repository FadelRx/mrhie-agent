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
// Exercise the real queue. Only the source, test-only pack schema and remote transport are simulated.
const transport=require('../../src/transport');
transport.device=()=>({agentId:'synthetic'});
transport.read=name=>{ if(name!=='queue.key') throw new Error('unexpected secret'); return Buffer.alloc(32,27); };
require('../../src/protocol').ingest=value=>value;
push.sendPrepared = async (_hub, _code, entry) => {
  const {items,sync}=entry.body;
  if (sync !== process.env.EXPECT_SYNC) throw Object.assign(new Error('unexpected sync marker'), { status: 400 });
  const status = process.env.TEST_RECEIPT;
  const ingested = status === 'success' ? items.length : status === 'partial' ? 1 : 0;
  return { job:'medrecon',status,received:items.length,ingested,
    messageIds:items.map(i=>i.messageId),
    errors:items.slice(ingested).map((_,n)=>({index:n+ingested,error:'item ingest failed'})) };
};
