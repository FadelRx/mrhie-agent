'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir, rmDir } = require('./helpers/agent');
const transport = require('../src/transport');
const managed = require('../src/managed');

test('only the registered origin, hospital and operation can use a managed identity', t => {
  const dir=tmpDir();
  const before={...process.env};
  t.after(()=>{
    for (const k of ['NODE_ENV','MRHIE_AGENT_DIR']) {
      if (before[k]!==undefined) process.env[k]=before[k];
      else delete process.env[k];
    }
    rmDir(dir);
  });
  process.env.MRHIE_AGENT_DIR=dir;
  process.env.NODE_ENV='production';
  const db={host:'replica.test',user:'read_only',port:3306,database:'fixture'};
  const device={agentId:'synthetic',hospitalCode:'SYN',hosVersion:4,scopes:['pack'],hubOrigin:'https://agent.test',hosxp:db};
  for (const [f,value] of Object.entries({'device.json':JSON.stringify(device),'HUB_API_KEY':'fixture','hosxp-ca.crt':'test'})) {
    fs.writeFileSync(path.join(dir,f),value,{mode:0o600});
  }
  const hub={url:'https://agent.test/',apiKey:'fixture'};
  assert.deepEqual(transport.device(hub,'SYN','pack'),device);
  for (const url of ['http://agent.test', 'https://evil.test', 'https://agent.test:4443','https://agent.test/x',
    'https://agent.test?x=1','https://user@agent.test','wss://agent.test']) {
    assert.throws(()=>transport.device({url},'SYN','pack'),{status:403});
  }
  assert.throws(()=>transport.device(hub,'OTHER','pack'),{status:403});
  assert.throws(()=>transport.device(hub,'SYN','ingest'),{status:403});
  assert.throws(()=>transport.clientOptions(hub,'SYN','pack'),{status:403});
  assert.equal(managed.credential('HUB_API_KEY'),'fixture');
  const options=managed.hosxpOptions(db);
  assert.equal(options.ssl.verifyIdentity,true);
  assert.equal(options.ssl.rejectUnauthorized,true);
  assert.equal(options.ssl.minVersion,'TLSv1.3');
  for (const change of [{user:'root'},{database:'other'},{host:'127.0.0.1'},{port:3307}]) {
    assert.throws(()=>managed.hosxpOptions({...db,...change}),/unapproved/);
  }
  const cfg={hospitalCode:'SYN',hub,hosxp:db};
  managed.validate(cfg);
  for (const field of ['config','overrides','labCodes']) {
    const changes={[field]:{col:'unapproved'}};
    assert.throws(()=>managed.validate({...cfg,...changes}),/unapproved pack/);
    assert.throws(()=>require('../src/runner').buildContext({driver:{},datasets:[]},changes),/unapproved pack/);
    managed.validateOverrides(changes,{...device,...changes});
  }
});
