'use strict';
const fs=require('node:fs');
const path=require('node:path');
const message=require('../../src/envelope');

function fixture(t,config={}) {
  const tmp=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'mrhie-message-'));
  const a=path.join(tmp,'agent'),h=path.join(tmp,'hub');
  const agentBundle=message.generate(a),hubBundle=message.generate(h);
  const read=d=>file=>fs.readFileSync(path.join(d,file));
  const agentKeys=message.privateKeys(read(a)),hubKeys=message.privateKeys(read(h));
  const device={agentId:'test-device',hospitalCode:'SYNTHETIC',hubOrigin:'https://agent.test',hosVersion:3,
    scopes:['socket','auth','fetch','ingest','pack','pubkey'],...config};
  const write=(file,data)=>fs.writeFileSync(path.join(a,file),JSON.stringify(data),{mode:0o600});
  fs.writeFileSync(path.join(a,'queue.key'),require('node:crypto').randomBytes(32),{mode:0o600});
  write('device.json',device);
  write('hub-public.json',hubBundle);
  const old={AGENT_QUEUE:process.env.AGENT_QUEUE,MRHIE_AGENT_DIR:process.env.MRHIE_AGENT_DIR,MRHIE_HUB_KEYS:process.env.MRHIE_HUB_KEYS};
  Object.assign(process.env,{AGENT_QUEUE:path.join(tmp,"queue.sqlite"),MRHIE_AGENT_DIR:a,MRHIE_HUB_KEYS:h});
  t.after(()=>{
    for(const [k,v] of Object.entries(old)) {
      if(v===undefined) delete process.env[k];
      else process.env[k]=v;
    }
    fs.rmSync(tmp,{recursive:true,force:true,maxRetries:3});
  });
  return {tmp,device,write,agentBundle,hubBundle,
    agent:message.context('agent',device.agentId,device.hospitalCode,agentKeys,hubBundle),
    hub:message.context('hub',device.agentId,device.hospitalCode,hubKeys,agentBundle),
    config:{hospitalCode:device.hospitalCode,hub:{url:device.hubOrigin,apiKey:'fixture'}},
  };
}
const item=(key='0000000000000')=>({key,messageId:require('node:crypto').randomUUID(),datasets:{hn:[],summary:[],chronic:[],appt:[],opd:[],ipd:[]}});
module.exports={fixture,item};
