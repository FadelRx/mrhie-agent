'use strict';
const {randomUUID}=require('node:crypto');
const protocol=require('./protocol');
const message=require('./envelope');
const {identity}=require('./identity');
const transport=require('./transport');

function clientSocket(cfg) {
  const ctx=identity(cfg.hub,cfg.hospitalCode,'socket');
  const sessionId=randomUUID();
  const received=new Set();
  let ready=false,subscription=null;
  return {
    async read(raw,send) {
      const m=JSON.parse(raw.toString());
      if (!ready) {
        const challenge=await message.open(ctx,m,'challenge');
        message.check(!ready && message.exact(challenge,[]));
        ready=true;
        const hello=protocol.hello({t:'hello',code:cfg.hospitalCode,his_type:cfg.hosxp?.hisType || 'hosxp',
          ver:require('../package.json').version},cfg.hospitalCode);
        send(await message.seal(ctx,'hello',hello,{sessionId,replyTo:m.messageId}));
        return null;
      }
      if (m?.type==='notice') {
        transport.device(cfg.hub,cfg.hospitalCode,'notify');
        const notice=protocol.notice(await message.open(ctx,m,'notice',{sessionId}));
        message.check(!subscription);
        subscription=m.messageId;
        return notice;
      }
      message.check(['auth','fetch'].includes(m?.type));
      transport.device(cfg.hub,cfg.hospitalCode,m.type);
      const body=await message.open(ctx,m,['fetch','auth'],{sessionId,beforeOpen:valid=>{
        if (received.has(valid.messageId)) return false;
        received.add(valid.messageId);
        return true;
      }});
      message.check(body.t===m.type && m.messageId===body.rid);
      return protocol.command(body);
    },
    async notify(m) {
      message.check(ready && subscription);
      transport.device(cfg.hub,cfg.hospitalCode,'notify');
      return message.seal(ctx,'notification',protocol.notification(m),{sessionId,replyTo:subscription});
    },
    async result(m,kind) {
      message.check(ready && received.has(m.rid));
      transport.device(cfg.hub,cfg.hospitalCode,kind);
      const body=protocol.result(JSON.parse(JSON.stringify(m)),kind);
      const envelope=await message.seal(ctx,m.t,body,{sessionId,replyTo:m.rid});
      if (Buffer.byteLength(JSON.stringify(envelope))>require('./agent-policy.json').transport.maxWsBytes) {
        return message.seal(ctx,'error',{t:'error',rid:m.rid,error:'result too large'},{sessionId,replyTo:m.rid});
      }
      return envelope;
    },
  };
}
module.exports={clientSocket};
