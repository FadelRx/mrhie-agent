// ============================================================================
//  หน้าเว็บของ agent (local) — Dashboard 2 แท็บ: สถานะ + ตั้งค่า
//    รัน:  npm start                    (agent ตาม cron + เปิดหน้านี้ค้างไว้ที่ http://127.0.0.1:7070)
//          node src/index.js --setup    (เปิดเฉพาะหน้านี้ ไม่รัน cron — ไว้ติดตั้งครั้งแรก)
//          node src/index.js --setup --host 0.0.0.0 --port 8090
//
//  แท็บสถานะ:  ผล sync ล่าสุดราย job (จาก .sync-state.json) + ปุ่ม "Sync ตอนนี้" + log ล่าสุด
//  แท็บตั้งค่า: wizard 4 ขั้น — ① โรงพยาบาล & Hub  ② HOSxP  ③ ทดสอบส่งข้อมูล  ④ ตารางเวลา & บันทึก
//    - ปุ่ม "ทดสอบเชื่อมต่อ" : HOSxP (ลอง connect + SELECT), Hub (ยิง /api/agent/pack เช็ค API key)
//    - ปุ่ม "ทดสอบส่งข้อมูล" : dry-run ดึงข้อมูลจริงจำนวนตัวอย่าง แสดงว่าจะส่งอะไร/กี่แถว/ขนาดเท่าไหร่
//                              (ไม่ push ขึ้น Hub เว้นแต่ติ๊ก "ส่งจริง 1 batch")
//    - เซฟ -> เขียน config.json (ค่าทั่วไป) + .env (รหัส) ให้อัตโนมัติ
//
//  *** ความปลอดภัย ***
//    - ผูกกับ 127.0.0.1 เป็น default (เครื่องเดียวกันเท่านั้น). ถ้าจะเข้าจากเครื่องอื่นใน LAN
//      ต้องสั่ง --host 0.0.0.0 เอง — รหัสจะวิ่งผ่าน HTTP ธรรมดา ให้ใช้ในวงปิดเท่านั้น
//    - รหัส (HOSxP password / hub apiKey) ถูกเขียนลง .env ไม่เก็บ plaintext ใน config.json
// ============================================================================
const http = require('http');
const service = require('./managed');
const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const { CONFIG_PATH, loadDotEnv, loadConfig, defaultCron } = require('./config');
const { runJob } = require('./runner');
const { fetchPacks } = require('./pack');
const { pushItems, batchResult } = require('./push');
const { runSync, isRunning, getProgress, connectHosxp, loadState, computeCutoff, parseBatchSize, makeMapLimit, PACK_PATH } = require('./sync');
const logbuf = require('./logbuf');
const { resolveSetupToken } = require('./setup-token');

const ENV_PATH = process.env.AGENT_ENV || path.join(__dirname, '..', '.env');
const MASK = '__KEEP__';   // ส่งกลับมาแทนค่าเดิม = ไม่เปลี่ยนรหัส

const num = (v, d) => { const n = Number(v); return (v !== '' && v != null && Number.isFinite(n)) ? n : d; };

// ---------- อ่านค่าปัจจุบัน (รวม secret จาก .env เพื่อรู้ว่า "ตั้งไว้แล้วไหม") ----------
function readCurrent() {
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch {}
  loadDotEnv();   // เอา HOSXP_PASSWORD / HUB_API_KEY เข้าระบบ process.env (ไม่ทับที่ตั้งไว้)
  const hub = cfg.hub || {}, hosxp = cfg.hosxp || {}, sync = cfg.sync || {}, schedule = cfg.schedule || {};
  const hasHubKey   = service.managed() || !!(process.env.HUB_API_KEY    || hub.apiKey);
  const hasHosxpPwd = service.managed() || !!(process.env.HOSXP_PASSWORD || hosxp.password);
  return {
    hospitalCode: cfg.hospitalCode || '', hospitalName: cfg.hospitalName || '',
    hub: { url: hub.url || '' },
    hosxp: { host: hosxp.host || '', port: hosxp.port || 3306, user: hosxp.user || '', database: hosxp.database || 'hos' },
    sync: {
      mode: sync.mode || 'incremental', sinceDays: sync.sinceDays ?? 180, overlapDays: sync.overlapDays ?? 2,
      batchSize: sync.batchSize ?? 200, concurrency: sync.concurrency ?? 4,
    },
    schedule: { enabled: !!schedule.enabled, cron: schedule.cron || defaultCron(cfg.hospitalCode) },
    managed:service.managed(), hasHubKey, hasHosxpPwd,
    _raw: cfg,   // เก็บไว้ merge ตอนเซฟ (กัน overrides/config/labCodes หาย)
  };
}

// ---------- เขียน .env แบบรักษาบรรทัด/คอมเมนต์เดิม (อัปเดตเฉพาะคีย์ที่ส่งค่ามา) ----------
function upsertEnv(updates) {
  let lines = [];
  try { const raw = fs.readFileSync(ENV_PATH, 'utf8'); if (raw.trim()) lines = raw.split('\n'); } catch {}
  for (const [key, val] of Object.entries(updates)) {
    if (val == null) continue;   // ไม่เปลี่ยน
    const re = new RegExp(`^\\s*${key}\\s*=`);
    const idx = lines.findIndex(l => re.test(l));
    const line = `${key}=${val}`;
    if (idx >= 0) lines[idx] = line; else lines.push(line);
  }
  // กันบรรทัดว่างซ้อนท้ายไฟล์
  while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
  fs.writeFileSync(ENV_PATH, lines.join('\n') + '\n', { mode: 0o600 });
}

// ---------- บันทึก: config.json (ไม่มี secret) + .env (secret) ----------
function save(input) {
  const cur = {};
  try { Object.assign(cur, JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'))); } catch {}

  cur.hospitalCode = String(input.hospitalCode || '').trim();
  cur.hospitalName = String(input.hospitalName || '').trim();
  cur.hub = { ...(cur.hub || {}), url: require('./transport').origin(String(input.hub.url || '').trim()), apiKey: '' };
  cur.hosxp = {
    ...(cur.hosxp || {}),
    host: String(input.hosxp.host || '').trim(),
    port: Number(input.hosxp.port) || 3306,
    user: String(input.hosxp.user || '').trim(),
    password: '',   // รหัสอยู่ในที่เก็บความลับของบริการ
    database: String(input.hosxp.database || 'hos').trim(),
  };
  cur.sync = {
    ...(cur.sync || {}),
    mode: input.sync.mode === 'full' ? 'full' : 'incremental',
    sinceDays: Number(input.sync.sinceDays) || 180,
    overlapDays: num(input.sync.overlapDays, 2),
    batchSize: parseBatchSize(input.sync.batchSize),
    concurrency: Number(input.sync.concurrency) || 4,
  };
  cur.schedule = { ...(cur.schedule || {}), enabled: !!input.schedule.enabled, cron: String(input.schedule.cron || '').trim() || defaultCron(cur.hospitalCode) };
  cur.overrides = cur.overrides || {}; cur.config = cur.config || {}; cur.labCodes = cur.labCodes || {};

  if (service.managed()) {
    service.validate(cur);
    if ([input.hub.apiKey, input.hosxp.password].some(value => value && value !== MASK)) {
      throw new Error('Provision credentials through the secret manager');
    }
  }
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cur, null, 2) + '\n', {mode:0o600});
  if (service.managed()) return;

  // secret -> .env (เฉพาะที่ส่งค่าจริงมา; MASK = คงเดิม)
  const env = {};
  if (input.hosxp.password && input.hosxp.password !== MASK) env.HOSXP_PASSWORD = input.hosxp.password;
  if (input.hub.apiKey && input.hub.apiKey !== MASK) env.HUB_API_KEY = input.hub.apiKey;
  if (Object.keys(env).length) upsertEnv(env);
}

// ---------- ทดสอบเชื่อมต่อ ----------
async function resolveSecret(sent, envKey, fallback) {
  if (service.managed()) return service.credential(envKey);
  if (sent && sent !== MASK) return sent;
  loadDotEnv();
  return process.env[envKey] || fallback || '';
}

async function testHosxp(h) {
  const password = await resolveSecret(h.password, 'HOSXP_PASSWORD', (readCurrent()._raw.hosxp || {}).password);
  let conn;
  try {
    conn = await mysql.createConnection({
      ...service.hosxpOptions(h),
      host: h.host, port: Number(h.port) || 3306, user: h.user, password,
      database: h.database, charset: 'utf8', connectTimeout: 8000,
    });
    const [rows] = await conn.query('SELECT VERSION() AS v');
    return { ok: true, message: `เชื่อมต่อสำเร็จ — MariaDB/MySQL ${rows[0]?.v || '?'}` };
  } catch (e) {
    return { ok: false, message: `เชื่อมต่อไม่ได้: ตรวจสอบการตั้งค่าและสิทธิ์` };
  } finally { if (conn) try { await conn.end(); } catch {} }
}

async function testHub(h) {
  const apiKey = await resolveSecret(h.apiKey, 'HUB_API_KEY', (readCurrent()._raw.hub || {}).apiKey);
  const code = String(h.hospitalCode || '').trim();
  if (!h.url) return { ok: false, message: 'ยังไม่ได้ใส่ URL ของ Hub' };
  if (!code) return { ok: false, message: 'ยังไม่ได้ใส่รหัส รพ. (hospitalCode)' };
  if (!apiKey) return { ok: false, message: 'ยังไม่ได้ใส่ API key' };
  try {
    const cfg={hub:{url:h.url,apiKey},hospitalCode:code};
    const {packs}=await require('./pack').fetchPacks(cfg,null,{online:true});
    return {ok:true,message:'ยืนยันใบรับรองและลายเซ็น Hub แล้ว พบชุดงาน '+packs.length+' ชุด'};
  } catch (e) {
    return { ok: false, message: `เชื่อมต่อ Hub ไม่ได้: ${e.name === 'AbortError' ? 'หมดเวลา (timeout)' : 'ตรวจสอบการตั้งค่าและสิทธิ์'}` };
  }
}

// ---------- ทดสอบส่งข้อมูล (dry-run) ----------
//  ดึง pack จาก Hub -> รัน driver + datasets กับตัวอย่าง N คนแรก (ข้อมูลจริงจาก HOSxP)
//  -> สรุปว่าจะส่งอะไร กี่แถว ขนาดเท่าไหร่ + ประมาณการทั้งรอบจากจำนวนคนทั้งหมดที่ driver เห็น
//  *** ไม่ push ขึ้น Hub *** เว้นแต่สั่ง pushOne = ส่งจริง 1 batch แรก (พิสูจน์ครบวงจรถึง Hub)
let testRunning = false;

async function testSync(input) {
  if (testRunning || isRunning()) return { ok: false, message: 'มี sync/ทดสอบกำลังทำงานอยู่ — รอให้เสร็จก่อน' };
  testRunning = true;
  const t0 = Date.now();
  let conn;
  try {
    const raw = readCurrent()._raw;
    const inHub = input.hub || {}, inHosxp = input.hosxp || {}, inSync = input.sync || {};
    const cfg = {
      ...raw,   // คง overrides/config/labCodes ของ รพ. ไว้ ให้ dry-run เหมือนของจริง
      hospitalCode: String(input.hospitalCode || '').trim(),
      hub: {
        url: String(inHub.url || '').trim().replace(/\/+$/, ''),
        apiKey: await resolveSecret(inHub.apiKey, 'HUB_API_KEY', (raw.hub || {}).apiKey),
      },
      hosxp: {
        ...(raw.hosxp || {}),
        host: String(inHosxp.host || '').trim(),
        port: Number(inHosxp.port) || 3306,
        user: String(inHosxp.user || '').trim(),
        password: await resolveSecret(inHosxp.password, 'HOSXP_PASSWORD', (raw.hosxp || {}).password),
        database: String(inHosxp.database || 'hos').trim(),
      },
      sync: {
        ...(raw.sync || {}),
        mode: inSync.mode === 'full' ? 'full' : 'incremental',
        sinceDays: Number(inSync.sinceDays) || 180,
        overlapDays: num(inSync.overlapDays, 2),
        batchSize: parseBatchSize(inSync.batchSize),
        concurrency: Number(inSync.concurrency) || 4,
      },
    };
    if (!cfg.hospitalCode) return { ok: false, message: 'ต้องระบุรหัส รพ. ก่อน (ขั้น ①)' };
    if (!cfg.hub.url) return { ok: false, message: 'ต้องระบุ URL ของ Hub ก่อน (ขั้น ①) — ใช้ดึงนิยามงาน/query pack' };
    if (!cfg.hub.apiKey) return { ok: false, message: 'ยังไม่มี API key — วาง API key ที่ได้จากผู้ดูแล Hub ก่อน (ขั้น ①)' };
    if (!cfg.hosxp.host || !cfg.hosxp.user) return { ok: false, message: 'ต้องกรอกข้อมูล HOSxP ก่อน (ขั้น ②)' };

    const sample = Math.min(Math.max(parseInt(input.sample, 10) || 20, 1), 200);
    const state = loadState();
    const { packs, source } = await fetchPacks(cfg, PACK_PATH);
    // ข้าม pack on-demand (WS) — หน้าทดสอบนี้ทดสอบเฉพาะ flow "ดึงมาเก็บ" (batch) เท่านั้น
    const batchJobs = packs.filter(p => !p.on_demand);
    if (!batchJobs.length) return { ok: false, message: 'Hub ไม่มีงาน batch (query pack ที่ active เป็น on-demand ล้วน) — publish pack เก็บ index เช่น medrecon' };

    conn = await connectHosxp(cfg);
    const mapLimit = makeMapLimit(cfg.sync.concurrency || 4);
    const results = [];
    for (const pack of batchJobs) {
      const job = pack.job || 'default';
      const jobState = (state.jobs && state.jobs[job]) || {};
      // ใช้ cutoff เดียวกับรอบ sync จริงรอบถัดไป — ตัวเลขที่เห็น = สิ่งที่จะเกิดจริง
      const { mode, cutoff } = computeCutoff(cfg, pack, jobState, false);
      const since = cutoff.toISOString().slice(0, 10);
      const jt0 = Date.now();
      const { items, total, errors, skipped, driverTotal } = await runJob(conn, pack, cfg, since, mapLimit, sample);

      // นับแถวต่อ dataset + วัดขนาด payload ของตัวอย่าง แล้วประมาณการทั้งรอบ
      const datasets = {};
      for (const it of items) {
        for (const [name, rows] of Object.entries(it.datasets || {})) {
          datasets[name] = (datasets[name] || 0) + (Array.isArray(rows) ? rows.length : 0);
        }
      }
      const sampleBytes = Buffer.byteLength(JSON.stringify(items));
      const avgBytes = items.length ? sampleBytes / items.length : 0;
      const buildRatio = total ? items.length / total : 0;   // สัดส่วนที่ส่งได้จริง (หัก skip/error)
      const estItems = Math.round(driverTotal * buildRatio);
      const batchSize = cfg.sync.batchSize;

      const r = {
        job, version: pack.version ?? null, mode, since,
        driverTotal, sampled: total, built: items.length, buildErrors: errors, skipped,
        datasets, sampleBytes,
        estItems, estBytes: Math.round(avgBytes * estItems), estBatches: Math.ceil(estItems / batchSize) || 0,
        elapsedMs: Date.now() - jt0,
      };
      // ส่งจริง 1 batch แรก — Hub รับเข้าเหมือน sync ปกติ (นับเป็นข้อมูลจริง)
      if (input.pushOne && !items.length) {
        r.push = { ok: false, status: 'failed', message: 'ไม่มีข้อมูลตัวอย่างให้ส่ง' };
      } else if (input.pushOne) {
        const batch = items.slice(0, Math.min(batchSize, items.length));
        try {
          const pr = await pushItems(cfg.hub, cfg.hospitalCode, job, batch, 'sample');
          r.push = batchResult(pr, batch.length);
        } catch {
          r.push = { ok: false, status: 'failed', message: 'ส่งตัวอย่างไปยัง Hub ไม่สำเร็จ' };
        }
      }
      results.push(r);
    }
    const ok = results.every(r => !r.buildErrors && !r.skipped && (!r.push || r.push.ok));
    return { ok, message: ok ? undefined : 'ทดสอบไม่ครบทุกขั้นตอน ตรวจผลของแต่ละงานด้านล่าง',
      source, sample, jobs: results, totalElapsedMs: Date.now() - t0 };
  } catch (e) {
    return { ok: false, message: "ดำเนินการไม่ได้ กรุณาตรวจสอบการตั้งค่าและสิทธิ์" };
  } finally {
    if (conn) try { await conn.end(); } catch {}
    testRunning = false;
  }
}

// ---------- หน้าเว็บ ----------
const { setupPage } = require('./setup-view');
const assets = new Map([
  ['/ui/controls.js', 'text/javascript; charset=utf-8'],
  ['/ui/inter.woff2', 'font/woff2'],
  ['/ui/thai.woff2', 'font/woff2'],
]);

function page() {
  const state = loadState();
  const everSync = Object.values(state.jobs || {}).some(job => job && job.lastSuccessAt);
  return setupPage(readCurrent(), everSync);
}

// ---------- HTTP server ----------
function readBody(req) {
  return new Promise((resolve) => {
    let b = ''; req.on('data', c => { b += c; if (b.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch { resolve({}); } });
  });
}
const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); };

function startSetup(opts = {}) {
  logbuf.install();   // เก็บ log เข้า buffer ให้แท็บสถานะอ่านได้
  // โหลด .env (AGENT_ENV) ก่อนอ่าน SETUP_* — `node src/index.js --setup` ไม่ผ่าน loadConfig()
  // ถ้าไม่โหลดตรงนี้ SETUP_HOST/SETUP_TOKEN ที่ตั้งใน .env จะถูกเพิกเฉยเงียบ ๆ
  loadDotEnv();
  const args = process.argv;
  const host = (args[args.indexOf('--host') + 1] && args.includes('--host')) ? args[args.indexOf('--host') + 1] : (process.env.SETUP_HOST || '127.0.0.1');
  const port = Number((args.includes('--port') && args[args.indexOf('--port') + 1]) || process.env.SETUP_PORT || 7070);
  let publicOrigin = '';
  if (process.env.SETUP_PUBLIC_ORIGIN) {
    try { publicOrigin = require('./transport').origin(process.env.SETUP_PUBLIC_ORIGIN); }
    catch {
      console.error('[setup] ❌ SETUP_PUBLIC_ORIGIN ต้องเป็น URL แบบเต็ม เช่น https://agent.example.org');
      return;
    }
  }
  const cronActive = !!opts.cronActive;   // true = โปรเซสนี้รัน cron อยู่ด้วย (npm start)

  // ---------- ผูกออกนอก loopback = ต้องมีรหัสผ่าน ----------
  // หน้านี้แก้ค่า hub url / ดูสถานะ / สั่ง sync ได้ ถ้าเปิดออก LAN โดยไม่มีการยืนยันตัวตน
  // ใครก็ตามในวง รพ. จะชี้ agent ไปยัง hub ปลอมแล้วดูดข้อมูลผู้ป่วยออกไปได้
  // จึงบังคับ: host ที่ไม่ใช่ loopback ต้องตั้ง SETUP_TOKEN ก่อน ไม่งั้นไม่เปิดพอร์ตให้
  const isLoopback = (host === '127.0.0.1' || host === 'localhost' || host === '::1');
  // รหัส: SETUP_TOKEN (env/.env) หรือ SETUP_TOKEN_FILE (Docker: สุ่มครั้งแรกแล้วเก็บใน volume) — ดู setup-token.js
  const needsToken = !isLoopback || service.managed();
  let tok = { token: '' };
  if (needsToken) {
    try {
      tok = resolveSetupToken(service.managed() ? { SETUP_TOKEN_FILE:process.env.SETUP_TOKEN_FILE } : process.env);
      if (service.managed() && (tok.token.length<32 || (process.platform!=='win32' && (fs.statSync(tok.file).mode & 0o077)))) {
        throw new Error('setup requires a private token file');
      }
    }
    catch (e) {
      console.error(`\n[setup] ❌ ไม่เปิดหน้าเว็บ — อ่านรหัสจาก SETUP_TOKEN_FILE ไม่ได้: ตรวจสอบการตั้งค่าและสิทธิ์\n`);
      return;
    }
  }
  const token = tok.token;
  if (needsToken && !token) {
    console.error(`\n[setup] ❌ ไม่เปิดหน้าเว็บที่ host '${host}' เพราะยังไม่ได้ตั้งรหัสป้องกัน`);
    console.error("[setup]    หน้านี้แก้การตั้งค่า agent ได้ เปิดออกเครือข่ายโดยไม่มีรหัส = ใครก็เข้ามาแก้ได้");
    console.error("[setup]    วิธีแก้: ตั้ง SETUP_TOKEN='<สตริงยาว ๆ>' ใน .env หรือ SETUP_TOKEN_FILE=<ไฟล์> (สุ่มให้เอง) แล้วเปิดใหม่");
    console.error("[setup]    หรือใช้ค่าเริ่มต้น (127.0.0.1) แล้ว remote เข้าเครื่องนั้นแทน\n");
    return;
  }
  // Never place credentials in a URL, access log or status buffer.
  if (tok.source === 'file') console.log('[setup] อ่านรหัสจากไฟล์ที่จำกัดสิทธิ์ ' + tok.file);

  // เทียบแบบ timing-safe กันเดารหัสทีละตัวอักษร
  function tokenOk(req) {
    if (!needsToken) return true;                 // loopback = เชื่อว่าเป็นคนที่เครื่องนั้นอยู่แล้ว
    let sent = String(req.headers['x-setup-token'] || '');
    if (!sent) {                                            // เรียกครั้งถัดไป: cookie ที่ตั้งให้ตอนเปิดหน้าแรก
      const raw = String(req.headers.cookie || '');
      for (const part of raw.split(';')) {
        const i = part.indexOf('=');
        if (i > 0 && part.slice(0, i).trim() === 'setup_token') { try { sent = decodeURIComponent(part.slice(i + 1).trim()); } catch { return false; } break; }
      }
    }
    const a = Buffer.from(sent), b = Buffer.from(token);
    return a.length === b.length && require('crypto').timingSafeEqual(a, b);
  }

  const server = http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    if (!tokenOk(req)) {
      if (req.method === 'GET' && req.url === '/') {
        res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': "default-src 'none'; connect-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; form-action 'none'; frame-ancestors 'none'" });
        return res.end(setupLogin());
      }
      return json(res, 401, { ok: false, message: 'unauthorized' });
    }
    try {
      const urlPath = String(req.url || '/').split('?')[0];
      // Browser CSRF protection for every state-changing setup API. Same-origin
      // fetches carry Origin; non-browser clients may omit it, but an explicitly
      // cross-site Origin/Fetch-Metadata value is never accepted.
      if (req.method === 'POST' && urlPath.startsWith('/api/')) {
        const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
        const origin = String(req.headers.origin || '');
        let sameOrigin = true;
        if (origin) {
          try {
            // Direct/local setup uses HTTP. If an operator deliberately puts
            // this UI behind HTTPS, they must pin the one external origin
            // explicitly instead of trusting forgeable forwarded headers.
            const expected = publicOrigin || new URL(`http://${req.headers.host || ''}`).origin;
            sameOrigin = new URL(origin).origin === expected;
          } catch { sameOrigin = false; }
        }
        if (fetchSite === 'cross-site' || !sameOrigin) {
          return json(res, 403, { ok: false, message: 'cross-origin request rejected' });
        }
        const contentType = String(req.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase();
        if (contentType !== 'application/json') {
          return json(res, 415, { ok: false, message: 'Content-Type must be application/json' });
        }
      }
      if (req.method === 'GET' && (urlPath === '/' || urlPath === '/index.html')) {
        const head = { 'Content-Type': 'text/html; charset=utf-8' };
        // ผ่านการตรวจรหัสมาแล้ว -> ฝากไว้ใน cookie ให้ fetch ของหน้านี้เรียก /api/* ต่อได้
        // (โหมด loopback ไม่มี token ก็ไม่ต้องตั้ง)
        if (needsToken && token) {
          head['Set-Cookie'] = `setup_token=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=43200` + (publicOrigin?.startsWith('https:') ? '; Secure' : '');
        }
        res.writeHead(200, head); return res.end(page());
      }
      // Serve only the three local UI assets, behind the same token check as the page.
      if (req.method === 'GET' && assets.has(urlPath)) {
        const file = path.join(__dirname, 'assets', path.basename(urlPath));
        const content = await fs.promises.readFile(file);
        res.writeHead(200, { 'Content-Type': assets.get(urlPath), 'Cache-Control': 'private, max-age=3600' });
        return res.end(content);
      }
      if (req.method === 'GET' && req.url === '/api/status') {
        const c = readCurrent();
        return json(res, 200, {
          ok: true, queue:require('./outbox').inspect(), running: isRunning(), progress: getProgress(), cronActive,
          supervised: !!process.env.AGENT_SUPERVISED,   // true = รันใต้ run.js -> ปุ่มรีสตาร์ทจะ respawn ให้เอง
          hasConfig: !!(fs.existsSync(CONFIG_PATH) && c.hospitalCode),
          hospitalCode: c.hospitalCode, hospitalName: c.hospitalName,
          schedule: c.schedule, jobs: (loadState().jobs || {}),
        });
      }
      if (req.method === 'GET' && req.url === '/api/logs') return json(res, 200, { lines: logbuf.recent(300) });
      if (req.method === 'POST' && req.url === '/api/sync-now') {
        const body = await readBody(req);
        if (isRunning() || testRunning) return json(res, 200, { ok: false, message: 'มีรอบ sync/ทดสอบกำลังทำงานอยู่ — รอให้เสร็จก่อน' });
        const cfg = loadConfig('setup', { optional: true });
        if (!cfg || !cfg.hospitalCode) return json(res, 200, { ok: false, message: 'ยังไม่มี config — บันทึกการตั้งค่า (แท็บ ⚙️) ก่อน' });
        // fire-and-forget: ตามผลจาก /api/status + /api/logs
        runSync(cfg, !!body.full).catch(e => console.error('[agent] sync error:', 'operation failed'));
        return json(res, 200, { ok: true, message: 'เริ่ม sync แล้ว — ตามความคืบหน้าได้จาก Log ด้านล่าง' });
      }
      // รีสตาร์ท agent: ตอบก่อนแล้วออกด้วย exit 0 — ถ้ารันใต้ run.js (supervisor) จะ spawn ใหม่ให้ (อ่าน config/.env ใหม่หมด)
      if (req.method === 'POST' && req.url === '/api/restart') {
        json(res, 200, { ok: true, supervised: !!process.env.AGENT_SUPERVISED });
        console.log('[setup] รับคำสั่งรีสตาร์ทจาก UI — ออกด้วย exit 0' + (process.env.AGENT_SUPERVISED ? ' (supervisor จะเริ่มใหม่)' : ' (ไม่มี supervisor — ต้องเปิดเอง)'));
        setTimeout(() => process.exit(0), 250);   // เผื่อเวลาให้ response ส่งเสร็จก่อน
        return;
      }
      if (req.method === 'POST' && req.url === '/api/test-hosxp') return json(res, 200, await testHosxp(await readBody(req)));
      if (req.method === 'POST' && req.url === '/api/test-hub')   return json(res, 200, await testHub(await readBody(req)));
      if (req.method === 'POST' && req.url === '/api/test-sync')  return json(res, 200, await testSync(await readBody(req)));
      if (req.method === 'POST' && req.url === '/api/save') {
        const body = await readBody(req);
        if (!String(body.hospitalCode || '').trim()) return json(res, 200, { ok: false, message: 'ต้องระบุรหัส รพ.' });
        try { save(body); return json(res, 200, { ok: true }); }
        catch (e) { return json(res, 200, { ok: false, message: "ดำเนินการไม่ได้ กรุณาตรวจสอบการตั้งค่าและสิทธิ์" }); }
      }
      res.writeHead(404); res.end('not found');
    } catch (e) { json(res, 500, { ok: false, message: "ดำเนินการไม่ได้ กรุณาตรวจสอบการตั้งค่าและสิทธิ์" }); }
  });

  // พอร์ตชน (เช่นเปิด setup ค้างไว้อีกจอ) — เตือนแต่ไม่ดับโปรเซส (cron ใน npm start ต้องรันต่อ)
  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE') console.warn(`[setup] เปิดหน้าเว็บไม่ได้ — พอร์ต ${port} ถูกใช้อยู่ (อาจมี agent อีกตัวเปิดค้าง) · agent ยังทำงานตามปกติ`);
    else console.error('[setup]', 'operation failed');
  });

  server.listen(port, host, () => {
    console.log(`\n[setup] หน้าสถานะ/ตั้งค่า Agent ในเครื่อง http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}`);
    if (host !== '127.0.0.1' && host !== 'localhost')
      console.log('[setup] ⚠️ ให้เข้าผ่าน localhost เท่านั้น ห้ามเผยแพร่พอร์ตนี้สู่เครือข่าย');
    if (!cronActive) console.log('[setup] โหมดตั้งค่า (ไม่รัน cron) — กด Ctrl+C เพื่อปิดเมื่อเสร็จ\n');
  });
}

module.exports = { startSetup };

// The token field deliberately has no name. No browser form submission can include it.
function setupLogin() {
  return `<!doctype html><html lang="th"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>เข้าสู่หน้าตั้งค่า Agent</title>
<style>body{background:#eff6f7;color:#173446;font:16px/1.6 system-ui;padding:12vh 5vw}
main{max-width:28rem;margin:auto;padding:2rem;background:white;border-radius:16px}
h1{font-size:1.45rem;margin:0}input,button{box-sizing:border-box;width:100%;border:1px solid #94aaa9;
padding:.7rem;border-radius:8px;font:inherit;margin:.35rem 0}button{background:#00695c;color:white;cursor:pointer}output{color:#a53232}</style>
<main><h1>ตั้งค่า MedReconcile Agent</h1><p>ใช้รหัสจากไฟล์ตั้งค่าบนเครื่องนี้</p>
<form><label>รหัสเข้าหน้าตั้งค่า<input type="password" autocomplete="off" required autofocus></label>
<button type="submit">เข้าสู่ระบบ</button><output role="alert"></output></form></main>
<script>
document.querySelector('form').onsubmit=async e=>{
  e.preventDefault();
  const box=document.querySelector('input'), notice=document.querySelector('output');
  const token=box.value.trim(); box.value=''; notice.textContent='';
  try {
    const r=await fetch('/',{headers:{'X-Setup-Token':token},redirect:'error',cache:'no-store'});
    if(r.ok) location.replace('/');
    else notice.textContent='รหัสไม่ถูกต้อง';
  } catch {notice.textContent='เชื่อมต่อไม่ได้ กรุณาลองใหม่';}
};
</script></html>`;
}
