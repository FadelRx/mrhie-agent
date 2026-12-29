'use strict';
const message=require('./envelope');
const protocol=require('./protocol');
const transport=require('./transport');
const {identity}=require('./identity');

const outbox=require('./outbox');
const health=require('./health');
async function sendPrepared(hub,hospitalCode,entry) {
  const ctx=identity(hub,hospitalCode,'ingest');
  const payload=protocol.ingest(entry.body);
  const envelope=await message.seal(ctx,'ingest',payload,{messageId:entry.id,timestamp:entry.created});
  const start=performance.now();
  const res=await transport.request(hub,hospitalCode,'ingest',envelope);
  if (!res.ok) throw Object.assign(new Error('Hub returned '+res.status),{status:res.status});
  const reply=await message.open(ctx,await res.json(),'ack',{replyTo:entry.id});
  const receipt=protocol.receipt(reply,payload.items);
  health.acknowledged(performance.now()-start);
  return receipt;
}

async function deliver(hub,code,spec,{onFinish,onProgress,waits=[]}={}) {
  const queue=outbox.connect(hub,code);
  try {
    const run=spec?queue.start(spec):queue.active();
    if (!run) return null;
    health.changed();
    if (run.details && !onFinish) throw new Error('scheduled run needs a checkpoint');
    for (;;) {
      const entry=queue.next(run.id);
      if (!entry) break;
      if (entry.expired) { console.error('[queue] expired batch isolated'); continue; }
      let result;
      for (let n=0;;n++) {
        try { result=await module.exports.sendPrepared(hub,code,entry); break; }
        catch (e) {
          if ((e.status && e.status!==429 && e.status<500) || n>=waits.length) throw e;
          health.retry();
          console.warn('[queue] temporary failure, retrying the same message');
          await new Promise(resolve=>setTimeout(resolve,waits[n]));
        }
      }
      const updated=queue.acknowledge(entry,result);
      if (onProgress) onProgress(updated);
    }
    const done=queue.active();
    if (done.id!==run.id || done.settled!==done.total) throw new Error('incomplete outbox');
    if (done.details) await onFinish(done);
    queue.complete(run.id);
    return done;
  } finally { queue.close(); health.changed(); }
}

async function pushItems(hub,hospitalCode,job,items,sync) {
  const done=await deliver(hub,hospitalCode,{job,items,sync,batchSize:items.length});
  if (!done.last) throw new Error('receipt unavailable');
  if (done.last.received===items.length) return done.last;
  return {job,received:done.total,ingested:done.ingested,errors:done.last.errors,
    status:done.failed?(done.ingested?'partial':'failed'):'success'};
}

function batchResult(receipt, sent) {
  const ingested = Number.isSafeInteger(receipt?.ingested) && receipt.ingested >= 0 ? receipt.ingested : 0;
  const errors = receipt?.errors ?? [];
  const ok = ingested === sent && receipt?.received === sent && receipt.status === 'success' &&
    Array.isArray(receipt.errors) && !receipt.errors.length;
  const status = ok ? 'success' : ingested > 0 ? 'partial' : 'failed';
  return { ok, status, sent, ingested, errorCount: Array.isArray(errors) ? errors.length : 0 };
}

module.exports = {pushItems,batchResult,deliver,sendPrepared};
