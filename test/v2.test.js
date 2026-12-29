'use strict';
const assert=require('node:assert/strict');
const test=require('node:test');
const {randomUUID}=require('node:crypto');
const path=require('node:path');
const fs=require('node:fs');
const {fixture}=require('./helpers/keys');
const message=require('../src/envelope');
const transport=require('../src/transport');
const {clientSocket}=require('../src/socket-codec');
const {fetchPacks,readPackFile}=require('../src/pack');

test('pack cache requires a verified envelope bound to the current device, version, permission and lifetime',async t=>{
  const {config,hub,tmp,device,write}=fixture(t);
  const cache=path.join(tmp,'cache.json');
  const doc={job:'medrecon',hos_version:3,version:1,driver:{sql:'SELECT 1'},datasets:[]};
  // Only this process trusts a fixture. Cross-project tests exercise the shipped manifest.
  const manifest=require('../src/pack-manifest.json');
  const old=manifest['medrecon/3'];
  t.after(()=>{manifest['medrecon/3']=old;});
  manifest['medrecon/3']=require('../src/protocol').packDigest(doc);
  let fail,denied,otherReply;
  const payload={packs:[doc]};
  t.mock.method(transport,'request',async (_,code,scope,body,request)=>{
    if (fail) throw new Error('offline');
    if (denied) return new Response('',{status:denied});
    assert.deepEqual(await message.open(hub,request,'pack-request'),{});
    const replyTo=otherReply?randomUUID():request.messageId;
    return Response.json(await message.seal(hub,'pack',payload,{replyTo}));
  });
  const read=()=>readPackFile(config,cache);
  const get=()=>fetchPacks(config,cache);
  assert.deepEqual((await get()).packs,[doc]);
  const valid=fs.readFileSync(cache,'utf8');
  assert.ok(!valid.includes('SELECT 1'));
  otherReply=true;
  await assert.rejects(get(),{status:400});
  otherReply=false;
  fail=true;
  assert.deepEqual((await get()).packs,[doc]);
  await assert.rejects(fetchPacks(config,cache,{online:true}),/offline/);
  for(const change of [{agentId:'another'},{hosVersion:4},{scopes:['pack']}]) {
    write('device.json',{...device,...change});
    await assert.rejects(read());
    write('device.json',device);
  }
  const past=Date.now()-require('../src/agent-policy.json').lifetime.packMs-1000;
  for(const bad of [payload,{...JSON.parse(valid),signature:'wrong'},
    await message.seal(hub,'pack',payload,{replyTo:randomUUID(),timestamp:past}),
    await message.seal(hub,'pack',{packs:[{...doc,note:'unexpected'}]},{replyTo:randomUUID()})]) {
    fs.writeFileSync(cache,JSON.stringify(bad));
    await assert.rejects(get());
  }
  fail=false;
  for(denied of [401,403,404]) {
    fs.writeFileSync(cache,valid);
    await assert.rejects(get(),{status:denied});
    assert.equal(fs.existsSync(cache),false);
  }
});

test('agent verifies the WS session, direction, type, permission and each command ID before execution',async t=>{
  const {config,hub,device,write}=fixture(t);
  const start=async()=>{
    const socket=clientSocket(config);
    const challenge=await message.seal(hub,'challenge',{});
    let hello;
    await socket.read(JSON.stringify(challenge),h=>{hello=h;});
    const opts={sessionId:hello.sessionId,replyTo:challenge.messageId};
    const body=await message.open(hub,hello,'hello',opts);
    assert.equal(body.code,device.hospitalCode);
    return {socket,sessionId:hello.sessionId};
  };
  const {socket,sessionId}=await start();
  const rid=randomUUID();
  const cmd={t:'auth',rid,loginname:'Synthetic user',pwmd5:'a'.repeat(32)};
  const env=await message.seal(hub,'auth',cmd,{sessionId,messageId:rid});
  const frame=JSON.stringify(env);
  for(const s of [cmd.loginname,cmd.pwmd5,'loginname']) assert.equal(frame.includes(s),false);
  await assert.rejects(socket.read(JSON.stringify(cmd)));
  assert.deepEqual(await socket.read(frame),cmd);
  const answer={t:'result',rid,ok:true,loginname:'operator',name:'operator'};
  const reply=await socket.result(answer,'auth');
  assert.ok(!JSON.stringify(reply).includes('operator'));
  assert.deepEqual(await message.open(hub,reply,'result',{sessionId,replyTo:rid}),answer);
  await assert.rejects(socket.read(frame));
  await assert.rejects((await start()).socket.read(frame));
  write('device.json',{...device,scopes:['socket','fetch']});
  const fresh=randomUUID();
  const outOfScope=await message.seal(hub,'auth',{...cmd,rid:fresh},{sessionId,messageId:fresh});
  await assert.rejects(socket.read(JSON.stringify(outOfScope)),{status:403});
  await assert.rejects(socket.result(answer,'auth'),{status:403});
});

test('only reviewed columns may cross each channel and fetch requires a real calendar day',()=>{
  const p=require('../src/protocol');
  const batch={job:'medrecon',items:[require('./helpers/keys').item()],sync:'success'};
  for(const row of [{generic:'live only'},{med_count:Infinity},{clinic_name:'bad\0value'},{extra:'hidden'}]) {
    batch.items[0].datasets.opd=[row];
    assert.throws(()=>p.ingest(batch));
  }
  batch.items[0].datasets.opd=[{visit_no:'V',med_count:2}];
  p.ingest(batch);
  const msg={t:'fetch',rid:randomUUID(),job:'ondemand_visit_detail',cid:'0000000000000',
    visits:[{visit_type:'OPD',visit_no:'V',visit_date:'2026-02-29'}]};
  assert.throws(()=>p.command(msg));
  msg.visits[0].visit_date='2024-02-29';
  p.command(msg);
  const live={t:'result',rid:msg.rid,cid:msg.cid,data:{datasets:{
    hn:[],visit_status:[],labs:[],opd:[{visit_no:'V',generic:'synthetic'}],ipd:[]}}};
  p.result(live,'fetch');
  live.data.datasets.opd[0].personal_note='unexpected';
  assert.throws(()=>p.result(live,'fetch'));
});
