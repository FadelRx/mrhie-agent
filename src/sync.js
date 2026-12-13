// ============================================================================
//  แกนกลางของการ sync — แยกออกจาก index.js เพื่อให้เรียกได้จากหลายที่:
//    - index.js       รันตาม cron / --once
//    - setup.js       ปุ่ม "Sync ตอนนี้" + "ทดสอบส่งข้อมูล (dry-run)" บนหน้าเว็บ
//
//  เพิ่มจากเดิม:
//    - lock กันรันซ้อน (cron ยิงมาระหว่างรอบก่อนยังไม่จบ / กดปุ่มซ้ำ)
//    - บันทึกสรุปผลรอบล่าสุดต่อ job ลง .sync-state.json (lastRun) ให้หน้า UI อ่านได้
// ============================================================================
const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const { runJob } = require('./runner');
const { fetchPacks } = require('./pack');
const { pushItems, batchResult } = require('./push');

const STATE_PATH = process.env.AGENT_STATE || path.join(__dirname, '..', '.sync-state.json');
const PACK_PATH  = process.env.AGENT_PACK  || path.join(__dirname, '..', '.query-pack.json');

// ---------- state: watermark + ผลรอบล่าสุด แยกราย job ----------
function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')); } catch { return {}; }
}
function saveState(s) {
  fs.writeFileSync(STATE_PATH, JSON.stringify(s, null, 2));
}

// HOSxP ใช้วันปฏิทินไทย (UTC+7) แม้ Agent รันใน container ที่ตั้งเวลา UTC
// แทนวันนั้นด้วยเวลา 00:00 UTC เพื่อให้ทุกจุดตัด YYYY-MM-DD ได้เหมือนกัน
function bangkokCutoff(instant, days) {
  const d = new Date(instant.getTime() + 7 * 60 * 60 * 1000);
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() - days);
  return d;
}

function parseBatchSize(value) {
  const size = value == null || value === '' ? 200 : Number(value);
  if (!Number.isSafeInteger(size) || size < 1) throw new Error('batchSize ต้องเป็นจำนวนเต็มบวก');
  return size;
}

// คำนวณ cutoff ต่อ job (sync hint จาก pack ทับค่า default ใน config.json ได้)
//   incremental + มี watermark -> cutoff = watermark - overlapDays
//   อื่น ๆ (full / รอบแรก / --full) -> cutoff = วันนี้ - sinceDays
function computeCutoff(cfg, pack, jobState, forceFull, now = new Date()) {
  const sync = { ...(cfg.sync || {}), ...(pack.sync || {}) };
  const mode = forceFull ? 'full' : (sync.mode || 'incremental');
  if (mode === 'incremental' && jobState.lastSyncStartedAt) {
    const overlap = (sync.overlapDays != null) ? sync.overlapDays : 2;
    return { mode: 'incremental', cutoff: bangkokCutoff(new Date(jobState.lastSyncStartedAt), overlap) };
  }
  const days = sync.sinceDays || 180;
  return { mode: 'full', cutoff: bangkokCutoff(now, days) };
}

// รัน task แบบจำกัด concurrency (คืน {__error} แทนการ throw เพื่อไม่ให้ล้มทั้งรอบ)
function makeMapLimit(limit) {
  return async function mapLimit(items, worker) {
    const out = []; let i = 0;
    const runners = Array.from({ length: Math.min(limit, items.length || 1) }, async () => {
      while (i < items.length) {
        const idx = i++;
        try { out[idx] = await worker(items[idx]); }
        catch { out[idx] = { __error: true }; }
      }
    });
    await Promise.all(runners);
    return out;
  };
}

// ---------- เชื่อม HOSxP (ใช้ร่วมกัน sync จริง / dry-run) ----------
async function connectHosxp(cfg) {
  const conn = await mysql.createConnection({
    host: cfg.hosxp.host, port: cfg.hosxp.port || 3306,
    user: cfg.hosxp.user, password: cfg.hosxp.password,
    database: cfg.hosxp.database, charset: 'utf8',
    dateStrings: ['DATE'],          // วันเกิด/visit/นัด/แล็บ ส่งเป็น YYYY-MM-DD ไม่แปลงเที่ยงคืนไทยเป็น UTC
    namedPlaceholders: true,        // ให้ใช้ :hn / :cid / :since ใน SQL ของ pack ได้
  });
  // เกราะกัน HOSxP รพช.เครื่องเล็ก: ตัดคิวรี่ที่หลุดวิ่งนานเกินที่ "ฝั่ง server" (MariaDB max_statement_time = วินาที)
  // *** สำคัญ: timeout ฝั่ง client (mysql2) ไม่หยุดคิวรี่ที่ server — คิวรี่จะวิ่งกิน CPU ต่อแม้ agent ยอมแพ้แล้ว
  //     (พิสูจน์มาแล้ว: คนไข้ที่ opd plan เพี้ยนทำให้ค้าง >12 นาที). อันนี้สั่งให้ DB ฆ่าคิวรี่เองเมื่อเกินเวลา
  const maxQSec = Number(cfg.hosxp.maxQuerySeconds || (cfg.sync && cfg.sync.maxQuerySeconds) || 30);
  try { await conn.query('SET SESSION max_statement_time = ?', [maxQSec]); console.log(`[agent] max_statement_time=${maxQSec}s (กันคิวรี่ค้าง)`); }
  catch (e) { console.warn(`[agent] ตั้ง max_statement_time ไม่ได้ (${e.message}) — เซิร์ฟเวอร์อาจไม่รองรับ, ข้ามไป`); }
  return conn;
}

// ---------- push พร้อม retry ----------
// retry เฉพาะที่มีโอกาสหายเอง: network error / 429 (rate limit) / 5xx — 4xx อื่น (key ผิด,
// batch ใหญ่เกิน) retry ไปก็ล้มเหมือนเดิม. backoff ช่วยคลายจังหวะชนกับ รพ. อื่นที่ส่งเวลาเดียวกัน
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function pushWithRetry(hub, hospitalCode, job, batch, sync) {
  const waits = [5000, 15000, 45000];
  for (let a = 0; ; a++) {
    try { return await pushItems(hub, hospitalCode, job, batch, sync); }
    catch (e) {
      const retryable = !e.status || e.status === 429 || e.status >= 500;
      if (!retryable || a >= waits.length) throw e;
      console.warn(`[agent] push ล้ม (${e.message}) — ลองใหม่ใน ${waits[a] / 1000} วิ (ครั้งที่ ${a + 1}/${waits.length})`);
      await sleep(waits[a]);
    }
  }
}

// ---------- รัน job เดียวจนจบ (driver -> per key -> push) ----------
async function runOneJob(conn, cfg, pack, state, forceFull) {
  const job = pack.job || 'default';
  const runStart = new Date();
  const jobState = (state.jobs && state.jobs[job]) || {};
  const { mode, cutoff } = computeCutoff(cfg, pack, jobState, forceFull, runStart);
  const since = cutoff.toISOString().slice(0, 10);
  console.log(`[agent] job=${job} v${pack.version ?? '?'}  mode=${mode}  ตั้งแต่=${since}`);

  const mapLimit = makeMapLimit(cfg.sync && cfg.sync.concurrency || 4);
  progress = { job, phase: 'build', done: 0, total: 0 };
  const sample = cfg._maxKeys != null;
  const size = parseBatchSize(cfg.sync?.batchSize);
  const { items, total, errors, skipped, driverTotal } = await runJob(conn, pack, cfg, since, mapLimit, cfg._maxKeys,
    (done, all) => { progress = { job, phase: 'build', done, total: all }; });
  console.log(`[agent] job=${job} keys=${total} build_errors=${errors} skipped=${skipped} -> push ${items.length}`);

  // push เป็น batch — ล้มชั่วคราว (network/429/5xx เช่นชนกับ รพ. อื่นที่ส่งเวลาเดียวกัน) จะ retry ให้
  let pushed = 0, ingested = 0, pushFailed = false;
  progress = { job, phase: 'push', done: 0, total: items.length };
  for (let i = 0; i < items.length; i += size) {
    const batch = items.slice(i, i + size);
    try {
      const incomplete = errors > 0 || skipped > 0 || pushFailed;
      const sync = sample ? 'sample' : incomplete ? 'partial'
        : i + batch.length === items.length ? 'success' : 'running';
      const receipt = await pushWithRetry(cfg.hub, cfg.hospitalCode, job, batch, sync);
      const result = batchResult(receipt, batch.length);
      pushed += batch.length;
      ingested += result.ingested;
      if (!result.ok) {
        pushFailed = true;
        console.warn(`[agent] job=${job} hub รับเข้า ${result.ingested}/${batch.length} ไม่ครบ`);
      }
    } catch (e) {
      pushFailed = true;
      console.error(`[agent] job=${job} push batch ${Math.floor(i / size)} failed: ${e.message}`);
    }
    progress = { job, phase: 'push', done: Math.min(i + size, items.length), total: items.length };
  }
  const ok = errors === 0 && skipped === 0 && !pushFailed && ingested === total;
  console.log(`[agent] job=${job} done  push=${pushed} ingested=${ingested}`);

  // สรุปผลรอบนี้ (ให้หน้าสถานะอ่าน) — เก็บเสมอไม่ว่าสำเร็จหรือล้ม
  const lastRun = {
    at: runStart.toISOString(), mode, since,
    keys: total, driverTotal, built: items.length, buildErrors: errors, skipped,
    pushed, ingested, ok, sample, status: ok ? 'success' : ingested > 0 ? 'partial' : 'failed',
    tookMs: Date.now() - runStart.getTime(),
  };

  // ทั้ง build และ push ต้องครบก่อนเลื่อน watermark เพื่อให้รอบหน้าดึงช่วงเดิมเมื่อมีข้อผิดพลาด
  state.jobs = state.jobs || {};
  if (ok && !sample) {
    state.jobs[job] = { ...jobState, lastSyncStartedAt: runStart.toISOString(), lastSuccessAt: new Date().toISOString(), lastRun };
  } else {
    console.warn(`[agent] job=${job} ${sample ? 'ส่งตัวอย่าง' : 'รอบไม่ครบ'} — ไม่เลื่อน watermark`);
    state.jobs[job] = { ...jobState, lastRun };
  }
  return ok;
}

// ---------- รันทุก job หนึ่งรอบ (มี lock กันรันซ้อน) ----------
let running = false;
const isRunning = () => running;

// ความคืบหน้าของรอบที่กำลังรัน (ให้หน้า UI วาดแถบ) — null = ไม่มีรอบค้าง
//   { job, phase: 'build' (ดึง/ประกอบจาก HOSxP) | 'push' (ส่งขึ้น Hub), done, total }
let progress = null;
const getProgress = () => progress;

async function runSync(cfg, forceFull, onlyJob) {
  if (running) { console.warn('[agent] มีรอบ sync กำลังทำงานอยู่ — ข้ามรอบนี้'); return false; }
  running = true;
  const t0 = Date.now();
  try {
    console.log(`[agent] sync start  รพ.=${cfg.hospitalCode}  ${new Date().toISOString()}`);

    // ดึง jobs (packs) ทั้งหมดจาก Hub — Hub ล่มใช้ cache เดิม
    const { packs, source } = await fetchPacks(cfg, PACK_PATH);
    // pack ที่ตั้ง on_demand = ช่อง WS (ดึงสดตอนแพทย์เปิดดู) — ไม่เอามารัน/ push ในรอบ batch
    let jobs = packs.filter(p => !p.on_demand);
    if (onlyJob) jobs = jobs.filter(p => (p.job || 'default') === onlyJob);
    console.log(`[agent] ${jobs.length} job(s) (${source}): ${jobs.map(p => `${p.job}v${p.version ?? '?'}`).join(', ') || '-'}`);
    if (!jobs.length) { console.warn('[agent] ไม่มี job ให้รัน'); return false; }

    const conn = await connectHosxp(cfg);
    const state = loadState();
    let allOk = true;
    try {
      for (const pack of jobs) {
        try {
          const ok = await runOneJob(conn, cfg, pack, state, forceFull);
          if (!ok) allOk = false;
        } catch (e) {
          allOk = false;
          const job = pack.job || 'default';
          const lastRun = { at: new Date().toISOString(), ok: false, status: 'failed', sample: cfg._maxKeys != null };
          state.jobs ||= {};
          state.jobs[job] = { ...state.jobs[job], lastRun };
          console.error(`[agent] job=${job} fatal: ${e.message}`);
        }
        saveState(state);             // บันทึกหลังจบแต่ละ job (กันสูญหายถ้า job ถัดไปล้ม)
      }
    } finally {
      await conn.end();
    }
    console.log(`[agent] sync end  (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
    return allOk;
  } finally {
    running = false;
    progress = null;
  }
}

module.exports = {
  runSync, isRunning, getProgress, connectHosxp,
  loadState, saveState, computeCutoff, bangkokCutoff, parseBatchSize, makeMapLimit,
  STATE_PATH, PACK_PATH,
};
