'use strict';
// Durable state machine. Only sealed records enter SQLite, including its rollback journal.
const { DatabaseSync }=require('node:sqlite');
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const transport=require('./transport');
const protocol=require('./protocol');
const {lifetime,transport:limits}=require('./agent-policy.json');

const queuePath=()=>process.env.AGENT_QUEUE || path.join(
  process.env.AGENT_STATE ? path.dirname(process.env.AGENT_STATE) : path.join(__dirname,'..'),'.outbox','queue.sqlite');
const failure=(code)=>Object.assign(new Error('outbox '+code),{code});
function transaction(db,fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result=fn();
    db.exec('COMMIT');
    return result;
  } catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
}
function lock(key,context,record) {
  const iv=crypto.randomBytes(12);
  const cipher=crypto.createCipheriv('aes-256-gcm',key,iv);
  cipher.setAAD(context);
  const ct=Buffer.concat([cipher.update(JSON.stringify(record),'utf8'),cipher.final()]);
  return Buffer.concat([iv,cipher.getAuthTag(),ct]);
}
function unlock(key,context,data) {
  try {
    const bytes=Buffer.from(data);
    const cipher=crypto.createDecipheriv('aes-256-gcm',key,bytes.subarray(0,12));
    cipher.setAAD(context);
    cipher.setAuthTag(bytes.subarray(12,28));
    return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)),cipher.final()]).toString());
  } catch { throw failure('authentication failed'); }
}
function summary(db) {
  const stats=db.prepare("SELECT count(*) AS entries,coalesce(sum(length(data)),0) AS bytes,"+
    "coalesce(sum(state='pending'),0) AS pending,coalesce(sum(state='expired'),0) AS expired,"+
    "coalesce(sum(state='rejected'),0) AS rejected,min(created) AS oldest FROM messages").get();
  return {...stats,oldestAgeMs:stats.oldest===null?0:Math.max(0,Date.now()-stats.oldest)};
}
function database(file=queuePath()) {
  if (!path.isAbsolute(file)) throw failure('absolute path required');
  fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
  const db=new DatabaseSync(file,{timeout:5000});
  try {
    if (process.platform!=='win32') fs.chmodSync(file,0o600);
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON;');
    const {page_size}=db.prepare('PRAGMA page_size').get();
    db.exec('PRAGMA max_page_count='+Math.floor(lifetime.maxQueueBytes/page_size));
    db.exec("CREATE TABLE IF NOT EXISTS active(id INTEGER PRIMARY KEY CHECK(id=1),data BLOB NOT NULL);"+
      "CREATE TABLE IF NOT EXISTS messages(seq INTEGER PRIMARY KEY,id TEXT NOT NULL UNIQUE,created INTEGER NOT NULL,"+
      "state TEXT NOT NULL CHECK(state IN ('pending','expired','rejected')),data BLOB NOT NULL);");
    return db;
  } catch (e) { db.close(); throw e; }
}
function inspect() {
  if (!fs.existsSync(queuePath())) return {entries:0,pending:0,expired:0,rejected:0,bytes:0,oldest:null,oldestAgeMs:0,active:false};
  const db=database();
  try { return {...summary(db),active:!!db.prepare('SELECT 1 FROM active').get()}; }
  finally { db.close(); }
}
function connect(hub,code,quota=lifetime) {
  const device=transport.device(hub,code,'ingest');
  const key=transport.read('queue.key',true);
  if (key.length!==32) throw failure('invalid encryption key');
  const db=database();
  const context=(kind,id)=>Buffer.from(JSON.stringify(['mrhie/queue/1',device.agentId,code,kind,id]));
  const saveRun=run=>db.prepare('INSERT OR REPLACE INTO active VALUES(1,?)')
    .run(lock(key,context('active',1),run));
  function active() {
    const row=db.prepare('SELECT data FROM active').get();
    return row?unlock(key,context('active',1),row.data):null;
  }
  function start({job,items,batchSize,sync,details=null}) {
    if (!Number.isSafeInteger(batchSize) || batchSize<1 || batchSize>limits.maxItems || !items.length) {
      throw failure('invalid batch size');
    }
    return transaction(db,()=>{
      const stats=summary(db);
      if (active() || stats.pending) throw failure('unfinished run');
      const now=Date.now();
      const run={id:crypto.randomUUID(),job,details,total:items.length,settled:0,pushed:0,ingested:0,failed:false,last:null};
      let entries=stats.entries,bytes=stats.bytes;
      function enqueue(part,final) {
        const body=protocol.ingest({job,items:part,sync:!final && sync==='success'?'running':sync});
        // HPKE ciphertext is base64url with fixed envelope overhead. Split before sending.
        if (Buffer.byteLength(JSON.stringify(body))*4/3+1536>limits.maxHttpBytes) {
          if (part.length===1) throw failure('single item too large');
          const mid=Math.floor(part.length/2);
          enqueue(part.slice(0,mid),false);
          enqueue(part.slice(mid),final);
          return;
        }
        const id=crypto.randomUUID();
        const data=lock(key,context('pending',id),{runId:run.id,id,created:now,body});
        bytes+=data.length;
        if (++entries>quota.maxQueueEntries || bytes>quota.maxQueueBytes) throw failure('capacity exceeded');
        db.prepare("INSERT INTO messages(id,created,state,data) VALUES(?,?,'pending',?)").run(id,now,data);
      }
      for (let i=0;i<items.length;i+=batchSize) {
        const part=items.slice(i,i+batchSize).map(item=>({...item,messageId:crypto.randomUUID()}));
        enqueue(part,i+part.length===items.length);
      }
      saveRun(run);
      return run;
    });
  }
  function next(runId) {
    return transaction(db,()=>{
      const run=active();
      if (!run || run.id!==runId) throw failure('run changed');
      const row=db.prepare("SELECT * FROM messages WHERE state='pending' ORDER BY seq LIMIT 1").get();
      if (!row) {
        if (run.settled!==run.total) throw failure('missing batch');
        return null;
      }
      const entry=unlock(key,context('pending',row.id),row.data);
      if (entry.runId!==runId || entry.id!==row.id || entry.created!==row.created) throw failure('identity mismatch');
      const elapsed=Date.now()-entry.created;
      if (elapsed < -lifetime.clockSkewMs) throw failure('clock error');
      if (elapsed>lifetime.offlineMs) {
        db.prepare("UPDATE messages SET state='expired',data=? WHERE id=?")
          .run(lock(key,context('expired',row.id),entry),row.id);
        run.failed=true; run.settled+=entry.body.items.length;
        saveRun(run);
        return {expired:true};
      }
      if (run.failed && entry.body.sync==='success') entry.body.sync='partial';
      return entry;
    });
  }
  function acknowledge(entry,value) {
    return transaction(db,()=>{
      const run=active();
      const row=db.prepare("SELECT * FROM messages WHERE state='pending' ORDER BY seq LIMIT 1").get();
      if (!row || !run || run.id!==entry.runId || row.id!==entry.id) throw failure('batch changed');
      const original=unlock(key,context('pending',row.id),row.data);
      const receipt=protocol.receipt(value,original.body.items);
      if (receipt.status==='success') db.prepare('DELETE FROM messages WHERE id=?').run(row.id);
      else {
        run.failed=true;
        original.body.items=receipt.errors.map(r=>original.body.items[r.index]);
        original.body.sync='partial';
        db.prepare("UPDATE messages SET state='rejected',data=? WHERE id=?")
          .run(lock(key,context('rejected',row.id),original),row.id);
      }
      run.ingested+=receipt.ingested;
      run.pushed+=receipt.received;
      run.settled+=receipt.received;
      run.last=receipt;
      saveRun(run);
      return run;
    });
  }
  function complete(id) {
    return transaction(db,()=>{
      const run=active();
      if (run?.id!==id || run.total!==run.settled || summary(db).pending) throw failure('unconfirmed');
      db.exec('DELETE FROM active');
    });
  }
  function listHeld() {
    const rows=db.prepare("SELECT id,state,created FROM messages WHERE state<>'pending' ORDER BY seq").all();
    return rows.map(row=>{
      const data=quarantine(row.id);
      return {id:row.id,reason:row.state,created:data.created,units:data.body.items.map(i=>i.messageId)};
    });
  }
  function quarantine(id) {
    const row=db.prepare("SELECT * FROM messages WHERE id=? AND state<>'pending'").get(id);
    if (!row) throw failure('no quarantined record');
    return unlock(key,context(row.state,id),row.data);
  }
  return {start,active,next,acknowledge,complete,quarantine,listHeld,stats:()=>summary(db),close(){key.fill(0);db.close();}};
}
module.exports={connect,inspect,queuePath};
