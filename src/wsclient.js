// ============================================================================
//  WS client — ต่อค้างไปหา hub เพื่อรอรับคำสั่ง "ดึงข้อมูลสด" (on-demand fetch)
//
//  agent เป็นฝ่ายต่อ "ออก" ไปหา hub เสมอ -> ทะลุ NAT/firewall ของ รพ. ได้
//  โดยไม่ต้องมี public IP และไม่ต้องเปิดพอร์ตขาเข้า (เหมือนเปิดเว็บทั่วไป)
//
//  Phase 1 (ตอนนี้): ต่อติด + auth (Bearer code:apiKey เดิม) + heartbeat + reconnect
//    ยังไม่ยุ่งกับ HOSxP — รับแค่ echo ไว้ทดสอบ round-trip
//  Phase 2 จะเติม handler สำหรับ {t:'fetch'} -> รัน on-demand pack -> ตอบ {t:'result', enc}
// ============================================================================
const WebSocket = require('ws');
const { handleFetch, handleAuth } = require('./ondemand');
const { getHubKey, encryptEnvelope } = require('./push');

const VER = require('../package.json').version;
const BACKOFF = [5000, 15000, 45000];   // reconnect backoff (ล้อเลียนกับ retry ของ push.js)
const HANDSHAKE_TIMEOUT_MS = 20000;       // กัน TCP/TLS handshake ค้างโดยไม่มี error/close
const HUB_SILENCE_TIMEOUT_MS = 75000;     // hub ping ทุก 30 วิ — เงียบเกิน 75 วิถือว่าเป็น half-open
const WATCHDOG_INTERVAL_MS = 15000;

// http(s)://hub  ->  ws(s)://hub/agent/ws
function toWsUrl(hubUrl) {
  return String(hubUrl).replace(/\/+$/, '').replace(/^http/i, 'ws') + '/agent/ws';
}

// ตอบคำสั่ง fetch จาก hub: ดึง HOSxP สด -> เข้ารหัส E2E (เหมือน /api/ingest) -> ส่ง result กลับตาม rid
//   ล้ม (HOSxP timeout / ดึงกุญแจไม่ได้ ฯลฯ) -> ส่ง {t:'error', rid} ให้ hub fallback cache ได้ทันที ไม่ต้องรอ timeout
function onFetch(ws, cfg, m) {
  handleFetch(cfg, m)
    .then(async (data) => {
      const { publicKey } = await getHubKey(cfg.hub, cfg.hospitalCode);
      const enc = encryptEnvelope(publicKey, { cid: m.cid, data });
      ws.send(JSON.stringify({ t: 'result', rid: m.rid, enc }));
    })
    .catch((e) => {
      const error = e.message === 'required dataset unavailable' ? e.message : 'fetch failed';
      console.error('[ws] fetch:', error);
      try { ws.send(JSON.stringify({ t: 'error', rid: m.rid, error })); } catch {}
    });
}

// ส่งเฉพาะผลยืนยันตัวตนและชื่อบัญชีที่ Hub ใช้ผูก 2FA ไม่ส่งแถว opduser หรือรายละเอียดข้อผิดพลาด
function onAuth(ws, cfg, m) {
  handleAuth(cfg, m)
    .then((r) => {
      const result = r.ok
        ? { ok: true, name: r.name, loginname: r.loginname }
        : { ok: false, disabled: r.disabled || undefined };
      ws.send(JSON.stringify({ t: 'result', rid: m.rid, ...result }));
    })
    .catch(() => {
      console.error('[ws] auth failed');
      try { ws.send(JSON.stringify({ t: 'error', rid: m.rid, error: 'auth failed' })); } catch {}
    });
}

function startWsClient(cfg) {
  const url = toWsUrl(cfg.hub.url);
  const hisType = (cfg.hosxp && cfg.hosxp.hisType) || 'hosxp';   // Phase 3 ค่อยแยก v3/v4
  let attempt = 0;
  let stopped = false;

  function connect() {
    if (stopped) return;
    let watchdog = null;
    let lastHubSignalAt = Date.now();
    const ws = new WebSocket(url, {
      headers: { 'Authorization': `Bearer ${cfg.hospitalCode}:${cfg.hub.apiKey}` },
      handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
    });

    ws.on('open', () => {
      attempt = 0;
      lastHubSignalAt = Date.now();
      console.log(`[ws] connected to hub: ${url}`);
      ws.send(JSON.stringify({ t: 'hello', code: cfg.hospitalCode, his_type: hisType, ver: VER }));

      // Hub ส่ง ping ทุก 30 วิ แต่บาง proxy อาจตัดขาฝั่ง Hub แล้วปล่อยขา Agent
      // ค้างไว้โดยไม่ส่ง close (half-open). ถ้าไม่ได้ยินอะไรจาก Hub เกินกำหนด
      // ให้ terminate เอง เพื่อบังคับเข้า flow close -> reconnect ด้านล่าง
      watchdog = setInterval(() => {
        const silentMs = Date.now() - lastHubSignalAt;
        if (silentMs <= HUB_SILENCE_TIMEOUT_MS) return;
        console.error(`[ws] hub silent ${Math.round(silentMs / 1000)}s — terminate stale connection`);
        clearInterval(watchdog);
        watchdog = null;
        try { ws.terminate(); } catch {}
      }, WATCHDOG_INTERVAL_MS);
      if (watchdog.unref) watchdog.unref();
    });

    ws.on('message', (raw) => {
      lastHubSignalAt = Date.now();
      let m; try { m = JSON.parse(raw.toString()); } catch { return; }
      if (m.t === 'fetch') onFetch(ws, cfg, m);
      else if (m.t === 'auth') onAuth(ws, cfg, m);
      // (ping/pong จัดการโดย ws เอง — ไม่ต้อง handle ที่นี่)
    });

    // ws ตอบ pong ให้ ping ของ hub อัตโนมัติ และใช้ ping เป็นสัญญาณว่าเส้นทาง
    // Hub -> proxy -> Agent ยังเดินอยู่จริง (message อาจไม่มีนานหลายชั่วโมง)
    ws.on('ping', () => { lastHubSignalAt = Date.now(); });

    ws.on('close', (code) => {
      if (watchdog) {
        clearInterval(watchdog);
        watchdog = null;
      }
      console.log(`[ws] disconnected from hub (code ${code})`);
      scheduleReconnect();
    });

    ws.on('error', (e) => {
      console.error('[ws] error:', e.message);
      // event 'close' จะตามมาเสมอ -> ไป reconnect ที่นั่น (กัน reconnect ซ้อน)
    });
  }

  function scheduleReconnect() {
    if (stopped) return;
    const delay = BACKOFF[Math.min(attempt, BACKOFF.length - 1)];
    attempt++;
    console.log(`[ws] reconnect in ${delay / 1000}s (attempt ${attempt})`);
    const t = setTimeout(connect, delay);
    if (t.unref) t.unref();
  }

  connect();
  return { stop() { stopped = true; } };
}

module.exports = { startWsClient };
