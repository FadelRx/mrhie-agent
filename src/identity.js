'use strict';
const transport=require('./transport');
const message=require('./envelope');

function identity(hub,code,scope) {
  try {
    const d=transport.device(hub,code,scope);
    const local=message.privateKeys(name=>transport.read(name,true));
    const peer=JSON.parse(transport.read('hub-public.json'));
    return message.context('agent',d.agentId,code,local,peer);
  } catch { throw Object.assign(new Error('invalid message key configuration'),{status:403}); }
}
async function get(hub,code,scope) {
  const ctx=module.exports.identity(hub,code,scope);
  const proof=await message.seal(ctx,scope+'-request',{});
  const res=await transport.request(hub,code,scope,undefined,proof);
  if (!res.ok) throw Object.assign(new Error('Hub request denied or unavailable'),{status:res.status});
  try {
    const envelope=await res.json();
    const body=await message.open(ctx,envelope,scope,{replyTo:proof.messageId});
    if (scope==='pubkey') message.check(message.publicKeys(body).keyId===ctx.peer.keyId);
    return {envelope,body};
  } catch { throw message.invalid(); }
}
module.exports={identity,get};
