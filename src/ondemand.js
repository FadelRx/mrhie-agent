// ============================================================================
//  On-demand fetch handler — ตอบคำสั่ง {t:'fetch'} จาก hub ด้วยข้อมูลสดจาก HOSxP
//
//  hub ส่ง { cid, visits:[...], job:'ondemand_visit_detail' } ลงท่อ WS ->
//  ไฟล์นี้เปิด HOSxP (reuse connection), รัน on-demand pack ราย cid, คืน "raw datasets"
//  (agent ยัง domain-agnostic — hub เป็นคนแปลง raw -> รูปกลางด้วย toPayload เดิม)
//
//  reuse ของเดิมทั้งหมด: connectHosxp (sync.js) + runPerKey/buildContext (runner.js)
//  + fetchPacks (pack.js) — pack 'ondemand_visit_detail' ดึง/แคชจาก hub
// ============================================================================
const { connectHosxp, PACK_PATH } = require('./sync');
const { fetchPacks } = require('./pack');
const { buildContext, runPerKey } = require('./runner');

const OD_JOB = 'ondemand_visit_detail';
const IDLE_MS = 120 * 1000;           // ปิด connection HOSxP หลังไม่ใช้เกิน 2 นาที (กันค้าง connection idle)

let conn = null;          // connection HOSxP ที่ reuse (ไม่เปิดใหม่ทุก request)
let connecting = null;    // กัน race: หลาย fetch พร้อมกันตอนยังไม่มี conn
let idleTimer = null;

// ---------- HOSxP connection (lazy + reuse + reconnect ถ้าตาย) ----------
async function getConn(cfg) {
  if (conn) {
    try { await conn.ping(); return conn; }               // ยังใช้ได้
    catch { try { await conn.end(); } catch {} conn = null; }   // ตายแล้ว -> ทิ้ง เปิดใหม่
  }
  if (!connecting) {
    connecting = connectHosxp(cfg)
      .then((c) => {
        conn = c; connecting = null;
        c.on('error', () => { conn = null; });             // connection พังกลางทาง -> ให้รอบหน้าเปิดใหม่
        return c;
      })
      .catch((e) => { connecting = null; throw e; });
  }
  return connecting;
}

function touchIdle() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(async () => {
    if (conn) { try { await conn.end(); } catch {} conn = null; console.log('[ondemand] ปิด connection HOSxP (idle)'); }
  }, IDLE_MS);
  if (idleTimer.unref) idleTimer.unref();
}

// ---------- pack (ประกอบ ctx/perKey ครั้งเดียว แคชไว้) ----------
async function getPack(cfg) {
  const { packs } = await fetchPacks(cfg, PACK_PATH, {online:true});
  const pack = packs.find((p) => (p.job || '') === OD_JOB);
  if (!pack) throw new Error(`ไม่พบ pack '${OD_JOB}' ที่ hub (publish ด้วย npm run set-pack)`);
  const ctx = buildContext(pack, cfg);
  const perKey = ctx.pack.datasets.filter((d) => (d.scope || 'perKey') === 'perKey');
  return { ctx, perKey };
}

// ---------- entry: hub ยิง {t:'fetch', cid, visits, job} มา ----------
//   คืน { datasets } = raw rows ตาม dataset ของ pack (เช่น { hn, opd, ipd, labs })
//   hub แปลงเป็นรูปกลางเองด้วย jobs/medrecon.toPayload
const NO_MATCH = '\0';   // sentinel กัน IN () ว่าง (SQL error) เมื่อ รพ. นี้ไม่มี visit ประเภทนั้น

async function handleFetch(cfg, m) {
  const cid = String(m.cid || '').replace(/\D/g, '');
  if (!/^\d{13}$/.test(cid)) throw new Error('invalid cid');

  // hub ส่ง list visit ที่รู้จาก index มา -> ดึงเฉพาะ visit เหล่านั้น (ไม่ใช่ "N ล่าสุด")
  const visits = Array.isArray(m.visits) ? m.visits : [];
  const vnOf = (kind) => {
    const list = visits.filter(v => String(v.visit_type || '').toUpperCase() === kind)
      .map(v => String(v.visit_no)).filter(Boolean);
    return list.length ? list : [NO_MATCH];
  };
  const req = { opdVns: vnOf('OPD'), ipdAns: vnOf('IPD') };

  const { ctx, perKey } = await getPack(cfg);
  const c = await getConn(cfg);
  try {
    // pack กำหนดการผูกข้อมูลผู้ป่วยเอง ส่วน req ระบุ visit ที่ขอ
    const datasets = await runPerKey(c, ctx, perKey, cid, '1970-01-01', req);
    if (!datasets) throw new Error('required dataset unavailable');
    return { datasets };
  } finally {
    touchIdle();
  }
}

// ---------- entry: hub ยิง {t:'auth', loginname, pwmd5} มา — ตรวจ HOSxP login ----------
//  ยืนยันตัวตนด้วยตาราง opduser ของ HOSxP: เทียบ MD5(รหัส) กับคอลัมน์ passweb ที่ HOSxP
//  ใช้เองสำหรับ web login (hub ส่ง md5 มาแล้ว — รหัส plaintext ไม่ออกจาก hub เลย)
//  ใช้ loginname ตามที่บันทึกใน opduser เพื่อให้ Hub ผูก 2FA กับบัญชีเดียวกันแม้กรอกตัวพิมพ์ต่างกัน
//  reuse connection + idle-close ตัวเดียวกับ on-demand fetch (login ไม่บ่อย — ไม่เปิด conn ใหม่ทุกครั้ง)
const OPDUSER = 'opduser';   // ตาราง user มาตรฐานของ HOSxP (ทุกเวอร์ชัน)

async function handleAuth(cfg, m) {
  const loginname = String(m.loginname || '').trim();
  const pwmd5 = String(m.pwmd5 || '').toLowerCase();
  if (!loginname || !/^[0-9a-f]{32}$/.test(pwmd5)) return { ok: false };

  const c = await getConn(cfg);
  try {
    const [rows] = await c.query(
      `SELECT loginname, name, passweb, account_disable FROM ${OPDUSER} WHERE loginname = ? LIMIT 1`,
      [loginname]
    );
    if (!rows.length) return { ok: false };
    const u = rows[0];
    const canonicalLogin = typeof u.loginname === 'string' ? u.loginname.trim() : '';
    if (!canonicalLogin) return { ok: false };
    const match = u.passweb && String(u.passweb).toLowerCase() === pwmd5;
    if (!match) return { ok: false };
    if (String(u.account_disable || '').toUpperCase() === 'Y') return { ok: false, disabled: true };
    return { ok: true, name: u.name || canonicalLogin, loginname: canonicalLogin };
  } finally {
    touchIdle();
  }
}

module.exports = { handleFetch, handleAuth };
