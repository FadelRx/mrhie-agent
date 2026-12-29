'use strict';
// HPKE single-shot base mode (RFC 9180) plus a detached Ed25519 signature.
// Each endpoint has distinct signing, encryption and TLS keys. No secret is sent in a header.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { CipherSuite, DhkemX25519HkdfSha256, HkdfSha256, Aes256Gcm } = require('@hpke/core');
const policy = require('./agent-policy.json');
const suite = new CipherSuite({kem:new DhkemX25519HkdfSha256(), kdf:new HkdfSha256(), aead:new Aes256Gcm()});
const info = Buffer.from('mrhie/v2/base/X25519-SHA256-AES256GCM+Ed25519');
const fields = ['version','direction','agentId','hospitalCode','messageId','type','timestamp','keyId','recipientKeyId','replyTo','sessionId'];
const messages = [...fields,'enc','ciphertext','signature'];
const uuid = x => typeof x === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(x);
const b64 = b => Buffer.from(b).toString('base64url');
const fromAgent = ['ingest','hello','result','error','pack-request','pubkey-request','notification'];
const fromHub = ['ack','challenge','fetch','auth','pack','pubkey','notice'];
const id = s => typeof s === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(s);
function invalid() { return Object.assign(new Error('invalid authenticated message'), {status:400}); }
function check(valid) { if (!valid) throw invalid(); }
function exact(obj, names) {
  return !!obj && typeof obj === 'object' && !Array.isArray(obj) &&
    names.length===Object.keys(obj).length && names.every(k=>Object.hasOwn(obj,k));
}
function decode(s, length) {
  check(typeof s === 'string' && s.length && s.length <= policy.transport.maxHttpBytes);
  const bytes=Buffer.from(s,'base64url');
  check(b64(bytes)===s && (!length || bytes.length===length));
  return bytes;
}

function publicBundle(hpke, verify) {
  check(hpke.asymmetricKeyType==='x25519' && verify.asymmetricKeyType==='ed25519');
  const encode = k => b64(k.export({type:'spki',format:'der'}));
  const values = [encode(hpke),encode(verify)];
  const keyId = crypto.createHash('sha256').update(JSON.stringify(values)).digest('hex');
  return { keyId, hpke:values[0], verify:values[1] };
}
function publicKeys(bundle) {
  check(exact(bundle,['keyId','hpke','verify']));
  const load = key => crypto.createPublicKey({key:decode(key,44),type:'spki',format:'der'});
  const hpke = load(bundle.hpke), verify=load(bundle.verify);
  const expected=publicBundle(hpke,verify);
  check(Object.keys(expected).every(k=>expected[k]===bundle[k]));
  return {hpke,verify,keyId:expected.keyId};
}
function privateKeys(read) {
  const hpke=crypto.createPrivateKey(read('hpke.key')), sign=crypto.createPrivateKey(read('signing.key'));
  const encryption=crypto.createPublicKey(hpke);
  const bundle=publicBundle(encryption,crypto.createPublicKey(sign));
  check(publicKeys(JSON.parse(read('public.json'))).keyId===bundle.keyId);
  return { hpke, encryption, sign, bundle };
}
function generate(directory) {
  check(path.isAbsolute(directory));
  fs.mkdirSync(directory,{recursive:true,mode:0o700});
  const write=(file,value)=>fs.writeFileSync(path.join(directory,file),value,{mode:0o600,flag:'wx'});
  const pair=type=>crypto.generateKeyPairSync(type);
  const x=pair('x25519'), s=pair('ed25519');
  const pem=k=>k.export({format:'pem',type:'pkcs8'});
  const bundle=publicBundle(x.publicKey,s.publicKey);
  write('hpke.key',pem(x.privateKey));
  write('signing.key',pem(s.privateKey));
  write('public.json',JSON.stringify(bundle)+'\n');
  return bundle;
}
function context(side, agentId, hospitalCode, local, remote) {
  check(['agent','hub'].includes(side) && id(agentId) && id(hospitalCode));
  const peer=publicKeys(remote);
  check(peer.keyId!==local.bundle.keyId);
  return {side,agentId,hospitalCode,local,peer};
}

const aad = m => Buffer.from(JSON.stringify(['mrhie/v2/aad',...fields.map(k=>m[k])]));
const signed = m => Buffer.from(JSON.stringify(['mrhie/v2/sign',...fields.map(k=>m[k]),m.enc,m.ciphertext]));
const direction = type => fromAgent.includes(type) ? 'agent-hub' : fromHub.includes(type) ? 'hub-agent' : null;
const age = type => type==='ingest' ? policy.lifetime.offlineMs :
  type==='pack' ? policy.lifetime.packMs : policy.lifetime.commandMs;
function validHeader(m, c, side) {
  check(m.version===policy.version && m.agentId===c.agentId && m.hospitalCode===c.hospitalCode &&
        m.direction===direction(m.type) && m.direction===(side==='agent'?'agent-hub':'hub-agent') &&
        uuid(m.messageId) && Number.isSafeInteger(m.timestamp) &&
        (m.replyTo===null || uuid(m.replyTo)) && (m.sessionId===null || uuid(m.sessionId)));
}
async function seal(c,type,payload,{messageId=crypto.randomUUID(),replyTo=null,sessionId=null,timestamp=Date.now()}={}) {
  const m={version:policy.version,direction:direction(type),agentId:c.agentId,hospitalCode:c.hospitalCode,
    messageId,type,timestamp,keyId:c.local.bundle.keyId,recipientKeyId:c.peer.keyId,replyTo,sessionId};
  validHeader(m,c,c.side);
  const recipientPublicKey=c.peer.hpke.toCryptoKey('X25519',true,[]);
  const plain=Buffer.from(JSON.stringify(payload));
  check(plain.length <= policy.transport.maxHttpBytes);
  const {enc,ct}=await suite.seal({recipientPublicKey,info},plain,aad(m));
  m.enc=b64(enc);
  m.ciphertext=b64(ct);
  m.signature=b64(crypto.sign(null,signed(m),c.local.sign));
  return m;
}
async function open(c,m,types,{replyTo=null,sessionId=null,beforeOpen}={}) {
  let signatureRejected=false;
  try {
    check(exact(m,messages));
    validHeader(m,c,c.side==='agent'?'hub':'agent');
    check((Array.isArray(types)?types:[types]).includes(m.type) &&
          m.keyId===c.peer.keyId && m.recipientKeyId===c.local.bundle.keyId &&
          m.replyTo===replyTo && m.sessionId===sessionId);
    const enc=decode(m.enc,32), ct=decode(m.ciphertext);
    check(ct.length>16);
    signatureRejected=true;
    check(crypto.verify(null,signed(m),c.peer.verify,decode(m.signature,64)));
    signatureRejected=false;
    const elapsed=Date.now()-m.timestamp;
    check(elapsed>=-policy.lifetime.clockSkewMs && elapsed<=age(m.type));
    if (beforeOpen) check(await beforeOpen(m));
    const recipientKey={privateKey:c.local.hpke.toCryptoKey('X25519',false,['deriveBits']),
      publicKey:c.local.encryption.toCryptoKey('X25519',true,[])};
    const plain=await suite.open({recipientKey,enc,info},ct,aad(m));
    return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(plain));
  } catch {
    const err=invalid();
    if (signatureRejected) err.code='SIGNATURE_REJECTED';
    throw err;
  }
}
module.exports={ context, generate, privateKeys, publicKeys, seal, open, uuid, exact, check, invalid, decode };
