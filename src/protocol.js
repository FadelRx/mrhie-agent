'use strict';
const { createHash } = require('node:crypto');
const { exact, check, uuid } = require('./envelope');
const policy = require('./agent-policy.json');
const manifest = require('./pack-manifest.json');
const isPlain = x => !!x && typeof x==='object' && !Array.isArray(x);
const ascii = x => typeof x==='string' && /^[A-Za-z0-9_.+-]{1,40}$/.test(x);
const text = (x,max=128) => typeof x==='string' && x.trim().length>0 && x.length<=max && !/[\0-\x1f]/.test(x);
const cid = x => typeof x==='string' && /^[0-9]{13}$/.test(x);
const job = policy.tasks.ingest.job;
const live = policy.tasks.fetch.job;
function canonical(x) {
  return JSON.stringify(x, (_,v)=>isPlain(v) ?
    Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])) : v);
}
function packDigest(p) {
  const { version, published_at, ...body }=p;
  return createHash('sha256').update(canonical(body)).digest('hex');
}
function validatePacks(packs, version, scopes) {
  check(Array.isArray(packs) && packs.length>0 && packs.length<=2 && policy.hosVersions.includes(version));
  const seen=new Set();
  for (const p of packs) {
    check(isPlain(p) && (p.job===job || p.job===live) && p.hos_version===version &&
      !seen.has(p.job) && Number.isSafeInteger(p.version) && p.version>0 &&
      scopes.includes(p.job===job?'ingest':'fetch') && Boolean(p.on_demand)===(p.job===live) &&
      manifest[p.job+'/'+version]===packDigest(p));
    seen.add(p.job);
  }
  return packs;
}
// These are the projected columns of both approved HOSxP 3 and 4 packs.
// A live drug row must never be accepted for a stored visit index.
const baseVisit=['visit_no','visit_date','visit_kind','clinic_code','clinic_name'];
const indexVisit=new Set([...baseVisit,'med_count']);
const liveVisit=new Set([...baseVisit,'generic','strength','qty','sig_normal','sig_special']);
const hnFields=new Set(['hn','hn_count','verified_cid']);
const columns={
  [job]:{hn:hnFields,summary:new Set(['cid','fullname','sex','birthdate','age','weight','bmi','bp']),
    chronic:new Set(['dx']),appt:new Set(['nextdate','nexttime','clinic']),opd:indexVisit,ipd:indexVisit},
  [live]:{hn:hnFields,visit_status:new Set(['visit_type','visit_no','med_count']),
    labs:new Set(['lab_type','lab_value','unit','lab_date']),opd:liveVisit,ipd:liveVisit},
};
function rows(sets, name) {
  check(exact(sets,policy.datasets[name]));
  for (const [dataset,data] of Object.entries(sets)) {
    const allowed=columns[name][dataset];
    check(Array.isArray(data) && data.every(row=>isPlain(row) &&
      Object.entries(row).every(([k,v])=>allowed.has(k) &&
        (v===null || Number.isFinite(v) || (typeof v==='string' && !v.includes('\0'))))));
  }
}
function calendarDay(value) {
  if (typeof value!=='string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date=new Date(value+'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0,10)===value;
}
function ingest(body) {
  check(exact(body,['job','items','sync']) && body.job===job &&
    ['running','partial','sample','success'].includes(body.sync) && Array.isArray(body.items) &&
    body.items.length>0 && body.items.length<=policy.transport.maxItems);
  const seen=new Set();
  for (const item of body.items) {
    check(exact(item,['messageId','key','datasets']) && cid(item.key) && uuid(item.messageId) && !seen.has(item.messageId));
    seen.add(item.messageId);
    rows(item.datasets,job);
  }
  return body;
}
function command(m) {
  check(uuid(m?.rid));
  if (m.t==='auth') {
    check(exact(m,['t','rid','loginname','pwmd5']) && text(m.loginname) && typeof m.pwmd5==='string' &&
      /^[0-9a-f]{32}$/.test(m.pwmd5));
  } else {
    check(m.t==='fetch' && exact(m,['t','rid','job','cid','visits']) && m.job===live && cid(m.cid) &&
      Array.isArray(m.visits) && m.visits.length>0 && m.visits.length<=500 &&
      m.visits.every(v=>exact(v,['visit_type','visit_no','visit_date']) &&
        ['OPD','IPD'].includes(v.visit_type) && text(v.visit_no,80) &&
        calendarDay(v.visit_date)));
  }
  return m;
}
function result(m,kind) {
  check(uuid(m?.rid) && ['auth','fetch'].includes(kind));
  if (m.t==='error') {
    check(exact(m,['t','rid','error']) &&
      ['auth failed','fetch failed','required dataset unavailable','result too large'].includes(m.error));
  } else if (m.t==='result' && kind==='auth') {
    if (m.ok===true) check(exact(m,['t','rid','ok','name','loginname']) && text(m.name,256) && text(m.loginname));
    else check(m.ok===false && (exact(m,['t','rid','ok']) || (exact(m,['t','rid','ok','disabled']) && m.disabled===true)));
  } else {
    check(kind==='fetch' && m.t==='result' && exact(m,['t','rid','cid','data']) && cid(m.cid) && exact(m.data,['datasets']));
    rows(m.data.datasets,live);
  }
  return m;
}
function hello(m,code) {
  check(exact(m,['t','code','his_type','ver']) && m.t==='hello' && m.code===code && ascii(m.his_type) && ascii(m.ver));
  return m;
}
// Health messages contain a fixed, non-clinical vocabulary. Never accept payloads, text or trace data here.
function notice(value) {
  check(exact(value,['t','kind']) && value.t==='notice' && value.kind==='subscribe-health');
  return value;
}
function notification(value) {
  const fields=['t','seq','pending','held','expired','oldestSeconds','queueBytes','retries','ackMs','sync'];
  check(exact(value,fields) && value.t==='notification');
  const count=(n,upper=0x7fffffff)=>Number.isSafeInteger(n) && n>=0 && n<=upper;
  check(count(value.seq) && value.seq>0 && count(value.pending) && count(value.held) && count(value.expired));
  check(value.pending+value.held+value.expired<=policy.lifetime.maxQueueEntries);
  check(count(value.oldestSeconds) && count(value.queueBytes,policy.lifetime.maxQueueBytes) &&
    count(value.retries) && (value.ackMs===null || count(value.ackMs)));
  check(['idle','running','success','partial','failed','unreadable'].includes(value.sync));
  return value;
}
function receipt(value,items) {
  const count=items.length;
  check(exact(value,['job','status','received','ingested','errors','messageIds']) &&
    Array.isArray(value.messageIds) && value.messageIds.length===count &&
    value.messageIds.every((id,i)=>uuid(id) && id===items[i].messageId) &&
    value.job===job && value.received===count && Number.isSafeInteger(value.ingested) &&
    value.ingested>=0 && value.ingested<=count && Array.isArray(value.errors) &&
    value.errors.length===count-value.ingested &&
    value.status===(value.ingested===count?'success':value.ingested?'partial':'failed'));
  const seen=new Set();
  for (const row of value.errors) {
    check(exact(row,['index','error']) && Number.isSafeInteger(row.index) && row.index>=0 &&
      row.index<count && !seen.has(row.index) && row.error==='item ingest failed');
    seen.add(row.index);
  }
  return value;
}
module.exports={ canonical,packDigest,validatePacks,ingest,command,result,hello,receipt,notice,notification };
