// Probe: รัน handleFetch ยิง HOSxP จริง 1 CID — ดูว่าได้ raw datasets กลับมาไหม
// ใช้: node probe-ondemand.js <cid>
const { loadConfig } = require('./src/config');
const { handleFetch } = require('./src/ondemand');

const cid = String(process.argv[2] || '').trim();
if (!/^\d{13}$/.test(cid)) {
  console.error('ระบุ CID ตัวอย่าง 13 หลักจากระบบทดสอบ');
  process.exit(2);
}

(async () => {
  const cfg = loadConfig();
  console.log('[probe] fetching test datasets');
  const t0 = Date.now();
  const { datasets } = await handleFetch(cfg, { cid });
  const ms = Date.now() - t0;

  // สรุปแบบไม่โชว์ PII เต็ม
  const ds = datasets || {};
  const summarize = (rows) => Array.isArray(rows) ? rows.length : (rows == null ? 'null' : typeof rows);
  console.log(`[probe] done in ${ms}ms — datasets keys: ${Object.keys(ds).join(', ')}`);
  for (const k of Object.keys(ds)) console.log(`   ${k}: ${summarize(ds[k])} rows`);

  // รายงานเฉพาะจำนวนเพื่อให้ส่งผลทดสอบต่อได้โดยไม่ระบุผู้ป่วย
  const vn = new Set();
  for (const r of (ds.opd || [])) vn.add(`OPD:${r.visit_no}:${(r.visit_date instanceof Date ? r.visit_date.toISOString().slice(0,10) : r.visit_date)}`);
  for (const r of (ds.ipd || [])) vn.add(`IPD:${r.visit_no}:${(r.visit_date instanceof Date ? r.visit_date.toISOString().slice(0,10) : r.visit_date)}`);
  console.log(`[probe] distinct visits: ${vn.size}`);
  console.log(`[probe] lab types: ${(ds.labs || []).map(l => l.lab_type).join(', ') || '(none)'}`);
  process.exit(0);
})().catch(() => { console.error('[probe] ดึงชุดข้อมูลทดสอบไม่สำเร็จ'); process.exit(1); });
