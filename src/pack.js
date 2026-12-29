// ============================================================================
//  Query pack — ดึง "ชุดงาน (jobs)" จาก Hub มารันกับ HOSxP (จัดการที่ Hub ที่เดียว)
//
//  *** agent เป็น generic runner — ไม่รู้จักโดเมนใด ๆ ***
//  pack หนึ่งตัว = หนึ่งงาน (job) บอกว่า: ดึงคีย์ด้วย driver แล้วต่อด้วย datasets อะไร
//  ต้องทบทวน manifest ทั้งสองฝั่งเมื่อเปลี่ยนเนื้อหา pack
//
//  - fetchPacks : ดึงรายการ pack ที่ active จาก Hub, สำเร็จ -> cache (last-known-good)
//                 Hub ล่ม -> ใช้ cache เดิม, ไม่มี cache -> โยน error
//  - renderSql  : แทน {{ident}} (ชื่อ table/column/limit) แบบ validate กัน injection
//  - resolveBinds : แปลงค่า bind ของ dataset ($key/$since/$cfg.x/$dataset.col) เป็นค่าจริง
// ============================================================================
const fs = require('fs');

// ค่าที่อินไลน์ลง SQL ได้ ต้องเป็น identifier/ตัวเลขล้วน — กันการแทรก SQL ผ่าน override
const IDENT_RE = /^[A-Za-z0-9_]+$/;

function toSql(v) {
  if (Array.isArray(v)) return v.join('\n');
  return String(v == null ? '' : v);
}

function renderSql(sqlOrLines, idents) {
  return toSql(sqlOrLines).replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (_, name) => {
    const val = idents[name];
    if (val == null) throw new Error(`pack: ไม่พบค่า ident '${name}' (เพิ่มใน idents ของ pack หรือ overrides ของ config)`);
    const s = String(val);
    if (!IDENT_RE.test(s)) throw new Error(`pack: ค่า ident '${name}' ไม่ถูกต้อง: "${s}" (ต้องเป็น A-Z a-z 0-9 _ เท่านั้น)`);
    return s;
  });
}

// ---------- bind resolver ----------
// เดินตาม path ของ object เช่น getPath(cfg, ['labCodes','egfr'])
function getPath(obj, parts) {
  let cur = obj;
  for (const p of parts) {
    if (cur == null) return null;
    cur = cur[p];
  }
  return cur === undefined ? null : cur;
}

// แปลงค่า bind หนึ่งตัว — มีเฉพาะ string ที่ขึ้นต้น $ เท่านั้นที่เป็น token, ที่เหลือเป็น literal
//   $key            -> ค่าคีย์ของ entity ปัจจุบัน (จาก driver)
//   $since          -> วันที่ cutoff (ISO) ของรอบ sync นี้
//   $cfg.a.b        -> ค่าใน config ของ pack (เช่น $cfg.labCodes.egfr)
//   $<dataset>.col  -> ค่าคอลัมน์จากแถวแรกของ dataset ที่รันไปก่อนหน้า (เช่น $hn.hn)
function resolveOne(spec, src) {
  if (typeof spec !== 'string' || spec[0] !== '$') return spec;
  if (spec === '$key') return src.key;
  if (spec === '$since') return src.since;
  const parts = spec.slice(1).split('.');
  const head = parts.shift();
  if (head === 'cfg') return getPath(src.cfg, parts);
  // $req.* = ค่าที่ผู้เรียกส่งเข้ามาตอน runtime (เช่น on-demand ส่ง list visit_no ที่ hub ขอ) — $req.opdVns
  if (head === 'req') return getPath(src.req, parts);
  // อ้างผลของ dataset ก่อนหน้า: $hn.hn -> rows ของ dataset 'hn' แถวแรก คอลัมน์ 'hn'
  const rows = src.prev[head];
  if (rows === undefined) throw new Error(`pack: bind อ้าง dataset '${head}' ที่ยังไม่ถูกรัน (ตรวจลำดับ/ชื่อ datasets ใน pack)`);
  const row = rows[0];
  return row ? getPath(row, parts) : null;
}

function resolveBinds(bindMap, src) {
  const out = {};
  for (const [param, spec] of Object.entries(bindMap || {})) out[param] = resolveOne(spec, src);
  return out;
}

const { identity,get }=require('./identity');
const message=require('./envelope');
const {validatePacks}=require('./protocol');
const {device}=require('./transport');
function verifyBody(cfg,body) {
  const d=device(cfg.hub,cfg.hospitalCode,'pack');
  message.check(message.exact(body,['packs']));
  return validatePacks(body.packs,d.hosVersion,d.scopes);
}
async function readPackFile(cfg,file) {
  const ctx=identity(cfg.hub,cfg.hospitalCode,'pack');
  const env=JSON.parse(fs.readFileSync(file,'utf8'));
  message.check(message.uuid(env.replyTo));
  const data=await message.open(ctx,env,'pack',{replyTo:env.replyTo});
  return verifyBody(cfg,data);
}
async function fetchPacks(cfg,cachePath,{online=false}={}) {
  let response;
  try { response=await get(cfg.hub,cfg.hospitalCode,'pack'); }
  catch(e) {
    // Only a temporary transport outage can use the still valid signed cache.
    if (e.status && e.status<500 && e.status!==429) {
      if ([401,403,404].includes(e.status) && cachePath) {
        try { fs.unlinkSync(cachePath); } catch {}
      }
      throw e;
    }
    if (online || !cachePath || !fs.existsSync(cachePath)) throw e;
    return {packs:await readPackFile(cfg,cachePath),source:'cache (signed, offline)'};
  }
  const packs=verifyBody(cfg,response.body);
  if (cachePath) {
    const file=cachePath+'.'+require('node:crypto').randomUUID()+'.tmp';
    try {
      fs.writeFileSync(file,JSON.stringify(response.envelope),{flag:'wx',mode:0o600});
      fs.renameSync(file,cachePath);
    } catch {
      try { fs.unlinkSync(file); } catch {}
      console.warn('[pack] cache write failed');
    }
  }
  return {packs,source:'hub'};
}

module.exports = { fetchPacks, readPackFile, renderSql, toSql, resolveBinds };
