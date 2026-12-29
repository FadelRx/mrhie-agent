'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const {fixture,item}=require('./helpers/keys');
const {connect,inspect,queuePath}=require('../src/outbox');
const {deliver}=require('../src/push');
const {lifetime}=require('../src/agent-policy.json');
const spec=(items,batchSize=1)=>({items,batchSize,job:'medrecon',sync:'success'});
const ack=(entry,fail=[])=>({
  job:'medrecon',status:fail.length===entry.body.items.length?'failed':fail.length?'partial':'success',
  received:entry.body.items.length,ingested:entry.body.items.length-fail.length,
  messageIds:entry.body.items.map(i=>i.messageId),errors:fail.map(index=>({index,error:'item ingest failed'})),
});

test('queue commits each run before sending, remains encrypted, refuses wrong key and altered records',t=>{
  const {config}=fixture(t);
  const patient=item();
  patient.datasets.summary.push({fullname:'CONFIDENTIAL_MARKER'});
  const open=()=>connect(config.hub,config.hospitalCode);
  let q=open();
  const work=q.start(spec([patient,item('0000000000001')]));
  const a=q.next(work.id);
  assert.equal(q.stats().pending,2);
  assert.throws(()=>q.complete(work.id),/unconfirmed/);
  assert.throws(()=>q.start(spec([patient])),/unfinished/);
  q.close();
  const file=queuePath();
  const saved=fs.readFileSync(file);
  assert.equal(saved.includes(Buffer.from('CONFIDENTIAL_MARKER')),false);
  assert.equal(saved.includes(Buffer.from(patient.key)),false);
  const key=path.join(process.env.MRHIE_AGENT_DIR,'queue.key'),prior=fs.readFileSync(key);
  fs.writeFileSync(key,crypto.randomBytes(32));
  q=open();
  assert.throws(()=>q.active(),/authentication failed/);
  q.close();
  fs.writeFileSync(key,prior);
  q=open();
  assert.deepEqual(q.next(work.id),a);
  const wrong=ack(a);
  wrong.messageIds[0]=crypto.randomUUID();
  assert.throws(()=>q.acknowledge(a,wrong));
  assert.equal(q.stats().pending,2);
  q.close();
  const db=new (require('node:sqlite').DatabaseSync)(file);
  db.exec('UPDATE messages SET data=randomblob(length(data)) WHERE seq=1');
  db.close();
  q=open();
  assert.throws(()=>q.next(work.id),/authentication failed/);
  q.close();
});

test('quota, number of batches and a single oversized item fail atomically without a partial run',t=>{
  const {config}=fixture(t);
  for(const quota of [{maxQueueEntries:1,maxQueueBytes:65536},{maxQueueEntries:5,maxQueueBytes:1}]) {
    const q=connect(config.hub,config.hospitalCode,quota);
    assert.throws(()=>q.start(spec([item(),item()])),/capacity exceeded/);
    assert.equal(q.stats().entries,0);
    assert.equal(q.active(),null);
    q.close();
  }
  const q=connect(config.hub,config.hospitalCode);
  const huge=item();
  huge.datasets.summary=[{fullname:'x'.repeat(4200000)}];
  assert.throws(()=>q.start(spec([item(),huge])),/too large/);
  assert.equal(q.stats().entries,0);
  huge.datasets.summary=[{fullname:'x'.repeat(2100000)}];
  q.start(spec([huge,huge],2));
  assert.equal(q.stats().entries,2);
  q.close();
});

test('partial ACK retains only rejected units and never upgrades a failed run to success',t=>{
  const {config}=fixture(t);
  const q=connect(config.hub,config.hospitalCode);
  const work=q.start(spec([item(),item('0000000000001'),item('0000000000002')],2));
  const a=q.next(work.id);
  q.acknowledge(a,ack(a,[1]));
  const b=q.next(work.id);
  assert.equal(b.body.sync,'partial');
  q.acknowledge(b,ack(b));
  assert.equal(q.active().ingested,2);
  assert.equal(q.stats().pending,0);
  assert.equal(q.stats().rejected,1);
  assert.deepEqual(q.listHeld(),[{id:a.id,reason:'rejected',created:a.created,units:[a.body.items[1].messageId]}]);
  assert.equal(q.quarantine(a.id).body.items.length,1);
  assert.equal(q.quarantine(a.id).body.items[0].messageId,a.body.items[1].messageId);
  q.complete(work.id);
  q.close();
  assert.equal(inspect().active,false);
});

test('expired work goes to quarantine without sending and without losing its original IDs',async t=>{
  const {config}=fixture(t);
  const q=connect(config.hub,config.hospitalCode);
  const work=q.start(spec([item()]));
  const a=q.next(work.id);
  q.close();
  const now=Date.now();
  t.mock.method(Date,'now',()=>now+lifetime.offlineMs+5000);
  const send=t.mock.method(require('../src/push'),'sendPrepared',async()=>assert.fail());
  const done=await deliver(config.hub,config.hospitalCode,null);
  assert.ok(done.failed);
  assert.equal(done.ingested,0);
  assert.equal(done.pushed,0);
  assert.equal(send.mock.callCount(),0);
  const later=connect(config.hub,config.hospitalCode);
  assert.equal(later.stats().expired,1);
  assert.equal(later.quarantine(a.id).id,a.id);
  later.close();
});

test('a crash after final ACK and before checkpoint resumes the checkpoint only',async t=>{
  const {config}=fixture(t);
  const send=t.mock.method(require('../src/push'),'sendPrepared',async (_,__,entry)=>ack(entry));
  const details={at:new Date().toISOString(),keys:1};
  await assert.rejects(deliver(config.hub,config.hospitalCode,{...spec([item()]),details},
    {onFinish:()=>{throw new Error('simulated crash');}}),/simulated crash/);
  assert.equal(inspect().pending,0);
  assert.equal(inspect().active,true);
  let saved;
  await deliver(config.hub,config.hospitalCode,null,{onFinish:r=>{saved=r.details;}});
  assert.deepEqual(saved,details);
  assert.equal(send.mock.callCount(),1);
  assert.equal(inspect().active,false);
});
