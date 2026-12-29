'use strict';
const transport = require('./transport');
const { channel } = require('./ws-guard');
const { transport: limits } = require('./agent-policy.json');
const WebSocket = require('ws');
const { handleFetch, handleAuth } = require('./ondemand');
const codec = require('./socket-codec');

const BACKOFF = [5000, 15000, 45000];   // reconnect backoff (ล้อเลียนกับ retry ของ push.js)
const WATCHDOG_INTERVAL_MS = 15000;

async function execute(cfg,m) {
  try {
    if (m.t==='fetch') {
      const data=await handleFetch(cfg,m);
      return {t:'result',rid:m.rid,cid:m.cid,data};
    }
    const r=await handleAuth(cfg,m);
    const result=r.ok ? {ok:true,name:r.name,loginname:r.loginname} : {ok:false,disabled:r.disabled || undefined};
    return {t:'result',rid:m.rid,...result};
  } catch (e) {
    const error=m.t==='auth'?'auth failed':e.message==='required dataset unavailable'?e.message:'fetch failed';
    console.error('[ws] '+error);
    return {t:'error',rid:m.rid,error};
  }
}

function startWsClient(cfg) {
  const url = transport.origin(cfg.hub.url).replace(/^https:/, 'wss:') + '/agent/ws';
  let current,reconnectTimer;
  let attempt = 0;
  let stopped = false;

  function connect() {
    if (stopped) return;
    let watchdog = null, unsubscribe = null;
    let lastHubSignalAt = Date.now();
    let ws,wire;
    try {
      wire=codec.clientSocket(cfg);
      ws = new WebSocket(url, {
        ...transport.clientOptions(cfg.hub, cfg.hospitalCode, 'socket'),
        maxPayload: limits.maxWsBytes, perMessageDeflate: false, followRedirects: false,
        handshakeTimeout: limits.requestTimeoutMs,
      });
    } catch {
      console.error('[ws] device credentials unavailable');
      return scheduleReconnect();
    }
    const guard = current = channel(ws);
    let active = 0,fetching=0;

    ws.on('open', () => {
      attempt = 0;
      lastHubSignalAt = Date.now();
      console.log(`[ws] connected to hub: ${url}`);

      // Hub ส่ง ping ทุก 30 วิ แต่บาง proxy อาจตัดขาฝั่ง Hub แล้วปล่อยขา Agent
      // ค้างไว้โดยไม่ส่ง close (half-open). ถ้าไม่ได้ยินอะไรจาก Hub เกินกำหนด
      // ให้ terminate เอง เพื่อบังคับเข้า flow close -> reconnect ด้านล่าง
      watchdog = setInterval(() => {
        const silentMs = Date.now() - lastHubSignalAt;
        if (silentMs <= limits.silenceMs) return;
        console.error(`[ws] hub silent ${Math.round(silentMs / 1000)}s — terminate stale connection`);
        clearInterval(watchdog);
        watchdog = null;
        try { ws.terminate(); } catch {}
      }, WATCHDOG_INTERVAL_MS);
      if (watchdog.unref) watchdog.unref();
    });

    ws.on('message', async (raw, binary) => {
      if (binary || !guard.receive(raw) || active >= limits.maxPending) return guard.close();
      lastHubSignalAt = Date.now();
      active++;
      try {
        const m=await wire.read(raw,hello=>guard.send(hello));
        if (!m) return;
        if (m.t==='notice') {
          if (unsubscribe || ws.readyState!==WebSocket.OPEN) return guard.close();
          unsubscribe=require('./health').subscribe(async report=>{
            const sealed=await wire.notify(report);
            if (ws.readyState===WebSocket.OPEN) guard.send(sealed);
          },()=>guard.close());
          return;
        }
        if (!['fetch','auth'].includes(m.t)) return guard.close();
        transport.device(cfg.hub,cfg.hospitalCode,m.t);
        if (m.t==='fetch' && fetching>=limits.concurrentPerHospital) {
          return guard.send(await wire.result({t:'error',rid:m.rid,error:'fetch failed'},m.t));
        }
        if (m.t==='fetch') fetching++;
        let reply;
        try { reply=await execute(cfg,m); }
        finally { if (m.t==='fetch') fetching--; }
        guard.send(await wire.result(reply,m.t));
      } catch { guard.close(); }
      finally { active--; }
    });

    // ws ตอบ pong ให้ ping ของ hub อัตโนมัติ และใช้ ping เป็นสัญญาณว่าเส้นทาง
    // Hub -> proxy -> Agent ยังเดินอยู่จริง (message อาจไม่มีนานหลายชั่วโมง)
    ws.on('ping', () => { lastHubSignalAt = Date.now(); });

    ws.on('close', (code) => {
      unsubscribe?.();
      if (watchdog) {
        clearInterval(watchdog);
        watchdog = null;
      }
      console.log(`[ws] disconnected from hub (code ${code})`);
      scheduleReconnect();
    });

    ws.on('error', (e) => {
      console.error('[ws] connection failed');
      // event 'close' จะตามมาเสมอ -> ไป reconnect ที่นั่น (กัน reconnect ซ้อน)
    });
  }

  function scheduleReconnect() {
    if (stopped) return;
    const delay = BACKOFF[Math.min(attempt, BACKOFF.length - 1)];
    attempt++;
    console.log(`[ws] reconnect in ${delay / 1000}s (attempt ${attempt})`);
    // A socket-only worker must remain alive during a network outage. stop() cancels the retry.
    reconnectTimer=setTimeout(connect,delay);
  }

  connect();
  return { stop() { stopped = true; clearTimeout(reconnectTimer); current?.close(); } };
}

module.exports = { startWsClient };
