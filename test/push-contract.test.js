const test = require('node:test');
const assert = require('node:assert/strict');
const message=require('../src/envelope');
const {fixture,item}=require('./helpers/keys');

test('HPKE protects the batch, sync phase and receipt including calendar dates',async t=>{
  const {config,hub}=fixture(t);
  const {pushItems}=require('../src/push');
  const sample=item();
  sample.datasets.opd=[{visit_date:'2026-12-12'}];
  const received=[];
  let bad;
  t.mock.method(require('../src/transport'),'request',async (_hub,code,scope,env)=>{
    assert.equal(scope,'ingest');
    assert.equal(code,config.hospitalCode);
    assert.ok(!JSON.stringify(env).includes('2026-12-12'));
    received.push(await message.open(hub,env,'ingest'));
    const ack={job:'medrecon',status:'success',received:1,ingested:1,errors:[],messageIds:received.at(-1).items.map(i=>i.messageId)};
    if (bad==='plain') return Response.json(ack);
    const replyTo=bad==='different'?require('node:crypto').randomUUID():env.messageId;
    return Response.json(await message.seal(hub,'ack',ack,{replyTo}));
  });
  const send=sync=>pushItems(config.hub,config.hospitalCode,'medrecon',[sample],sync);
  for (const sync of ['running','partial','success','sample']) {
    assert.equal((await send(sync)).status,'success');
    const id=received.at(-1).items[0].messageId;
    assert.ok(message.uuid(id));
    assert.deepEqual(received.at(-1),{job:'medrecon',items:[{...sample,messageId:id}],sync});
  }
  bad='plain';
  await assert.rejects(send('sample'),/invalid authenticated/);
  bad='different';
  await assert.rejects(require('../src/push').deliver(config.hub,config.hospitalCode,null),/invalid authenticated/);
  assert.deepEqual(received.at(-1),received.at(-2),'retry does not recreate item IDs');
});

test('only internally consistent complete receipts pass including all mandatory fields', () => {
  const { batchResult } = require('../src/push');
  assert.equal(batchResult({ received:2, ingested:2, status:"success", errors:[] }, 2).ok, true);
  for (const receipt of [
    null, {}, {ingested:2,errors:[]}, { status: 'failed', ingested: 2 }, { status: 'partial', ingested: 2 },
    { ingested: 1 }, { ingested: '2' }, { received: 1, ingested: 2 }, { ingested: 2, errors: [{}] },
  ]) {
    assert.equal(batchResult(receipt, 2).ok, false);
  }
});
