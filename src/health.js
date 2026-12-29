'use strict';
const {EventEmitter}=require('node:events');
const {transport}=require('./agent-policy.json');
const signals=new EventEmitter();
let retries=0,ackMs=null,fault=false;
const cap=n=>Math.min(0x7fffffff,Math.max(0,Math.floor(n)));
function changed() { signals.emit('change'); }
function failed(value) { fault=!!value; changed(); }
function retry() { retries=cap(retries+1); changed(); }
function acknowledged(ms) { ackMs=cap(ms); changed(); }
function snapshot(seq) {
  const report={t:'notification',seq,pending:0,held:0,expired:0,oldestSeconds:0,queueBytes:0,retries,ackMs,sync:'idle'};
  try {
    const q=require('./outbox').inspect();
    Object.assign(report,{pending:q.pending,held:q.rejected,expired:q.expired,
      oldestSeconds:cap(q.oldestAgeMs/1000),queueBytes:q.bytes});
    const sync=require('./sync');
    const last=sync.loadState().jobs?.medrecon?.lastRun?.status;
    report.sync=sync.isRunning()?'running':fault?'failed':last || 'idle';
    return require('./protocol').notification(report);
  } catch {
    return {t:'notification',seq,pending:0,held:0,expired:0,oldestSeconds:0,queueBytes:0,retries,ackMs,sync:'unreadable'};
  }
}
// Report on change, coalesce bursts, and heartbeat even when the queue is idle.
function subscribe(send,onError) {
  let seq=0,timer=null,closed=false,busy=false,dirty=false;
  async function publish() {
    if (closed) return;
    if (busy) { dirty=true; return; }
    busy=true;
    try { await send(snapshot(++seq)); }
    catch { if (!closed) onError(); }
    finally {
      busy=false;
      if (!closed && dirty) { dirty=false; schedule(); }
    }
  }
  function schedule() {
    if (closed || timer) return;
    timer=setTimeout(()=>{timer=null;publish();},2000);
    timer.unref();
  }
  const periodic=setInterval(publish,transport.heartbeatMs);
  periodic.unref();
  signals.on('change',schedule);
  publish();
  return ()=>{ closed=true; clearInterval(periodic); clearTimeout(timer); signals.off('change',schedule); };
}
module.exports={snapshot,subscribe,retry,acknowledged,failed,changed};
