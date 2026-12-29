'use strict';
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const { X509Certificate, createPrivateKey } = require('node:crypto');
const { transport: limits, tasks } = require('./agent-policy.json');
const ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/;
function invalid() {
  return Object.assign(new Error('invalid device identity or Hub origin'), { status: 403 });
}
function origin(url) {
  let u;
  try { u = new URL(url); } catch { throw invalid(); }
  if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash || u.pathname !== '/') throw invalid();
  return u.origin;
}
function dir() {
  if (!process.env.MRHIE_AGENT_DIR || !path.isAbsolute(process.env.MRHIE_AGENT_DIR)) throw invalid();
  return process.env.MRHIE_AGENT_DIR;
}
function read(file, secret = false) {
  const full = path.join(dir(), file);
  if (secret && process.platform !== 'win32' && (fs.statSync(full).mode & 0o077)) throw invalid();
  return fs.readFileSync(full);
}
function device(hub, code, scope) {
  let d;
  try { d = JSON.parse(read('device.json')); } catch { throw invalid(); }
  if (typeof d?.agentId !== 'string' || !ID.test(d.agentId) || !ID.test(code) ||
      code !== d.hospitalCode || !Array.isArray(d.scopes) || !d.scopes.includes(scope) ||
      ![3, 4].includes(d.hosVersion) || origin(hub.url) !== origin(d.hubOrigin)) throw invalid();
  return d;
}
function clientOptions(hub, code, scope) {
  const d = device(hub, code, scope);
  if (typeof hub.apiKey !== 'string' || !/^[\x21-\x39\x3b-\x7e]{1,72}$/.test(hub.apiKey)) throw invalid();
  try {
    const cert = read('client.crt'), key = read('client.key', true);
    const x509 = new X509Certificate(cert);
    if (!x509.checkPrivateKey(createPrivateKey(key)) || x509.ca ||
        Date.parse(x509.validFrom) > Date.now() || Date.parse(x509.validTo) <= Date.now()) throw invalid();
    return {
      cert, key, ca: read('ca.crt'), rejectUnauthorized: true, minVersion: limits.tls, maxVersion: limits.tls,
      headers: { Authorization: 'Bearer ' + code + ':' + hub.apiKey, 'X-MRHIE-Agent': d.agentId },
    };
  } catch { throw invalid(); }
}
// One implementation for setup, pack, pubkey and POST. No redirects or HTTP downgrade.
async function request(hub, code, scope, body, proof) {
  const route = Object.hasOwn(tasks, scope) && tasks[scope];
  if (!route || !route.path || (route.method === 'POST') !== (body !== undefined)) throw invalid();
  const target = origin(hub.url) + route.path;
  const options = clientOptions(hub, code, scope);
  if (proof) options.headers['X-MRHIE-Request'] = Buffer.from(JSON.stringify(proof)).toString('base64url');
  const bytes = body === undefined ? null : Buffer.from(JSON.stringify(body));
  if (bytes && bytes.length > limits.maxHttpBytes) throw Object.assign(new Error('message too large'), { status: 413 });
  if (bytes) Object.assign(options.headers, { 'Content-Type': 'application/json', 'Content-Length': bytes.length });
  return new Promise((resolve, reject) => {
    const req = https.request(target, {
      ...options, method: route.method, agent: false, signal: AbortSignal.timeout(limits.requestTimeoutMs),
    }, res => {
      const parts = [];
      let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (size > limits.maxHttpBytes) {
          res.destroy();
          reject(Object.assign(new Error('response too large'), { status: 413 }));
        } else parts.push(chunk);
      });
      res.on('error', () => reject(new Error('Hub response interrupted')));
      res.on('end', () => {
        if (res.statusCode >= 300 && res.statusCode < 400) return reject(invalid());
        const text = Buffer.concat(parts).toString('utf8');
        resolve({ status: res.statusCode, ok: res.statusCode >= 200 && res.statusCode < 300,
          text: async () => text, json: async () => JSON.parse(text) });
      });
    });
    req.on('error', e => {
      const denied = /SSL|CERT|TLS|SELF_SIGNED|DEPTH_ZERO|VERIFY_LEAF/.test(String(e.code));
      reject(denied ? invalid() : new Error('Hub transport unavailable'));
    });
    req.end(bytes);
  });
}
module.exports = { request, clientOptions, device, origin, read };
