const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { agentEnv, tmpDir, rmDir, freePort, startAgent, request } = require('./helpers/agent');
const { setupPage } = require('../src/setup-view');

const config = {
  hospitalCode: 'SYNTHETIC', hospitalName: '<ทดสอบ>',
  hub: { url: 'https://hub.invalid', apiKey: 'secret-test-hub' },
  hosxp: { host: 'hosxp.invalid', user: 'readonly', password: 'secret-test-db' },
  schedule: { enabled: true }, sync: {},
};

test('setup renders both initial states without exposing secrets and serves only local UI assets', async t => {
  const dir = tmpDir();
  const host = '127.0.0.1';
  const port = await freePort(host);
  const env = agentEnv(dir, { SETUP_HOST: host, SETUP_PORT: String(port) });
  const server = await startAgent({ env, host, port });
  t.after(async () => { await server.stop(); rmDir(dir); });
  assert.ok(server.ready, server.output());
  const read = path => request(host, port, { path });
  const initial = await read('/');
  assert.equal(initial.status, 200);
  assert.match(initial.body, /id="tabbtn_settings"[^>]+aria-selected="true"/);
  fs.writeFileSync(env.AGENT_CONFIG, JSON.stringify(config));
  const { body } = await read('/index.html');
  assert.match(body, /id="tabbtn_status"[^>]+aria-selected="true"/);
  assert.match(body, /&lt;ทดสอบ&gt;/);
  assert.doesNotMatch(body, /<ทดสอบ>|secret-test-|(?:src|href)="https?:/);
  for (const [file, type] of [['controls.js', /javascript/], ['inter.woff2', /font\/woff2/], ['thai.woff2', /font\/woff2/]]) {
    const path = '/ui/' + file;
    assert.ok(body.includes(path));
    const asset = await read(path);
    assert.equal(asset.status, 200);
    assert.match(asset.headers['content-type'], type);
    assert.ok(asset.body.length);
  }
  assert.equal((await read('/ui/setup.js')).status, 404);
});

test('setup tabs preserve fields, sample upload requires confirmation and progress follows the current run', async () => {
  const nodes = {};
  const posts = [];
  let focused;
  function getElementById(id) {
    return nodes[id] ||= {
      style: {},
      focus() { focused = id; },
      setAttribute(name, value) { this[name] = value; },
    };
  }
  const page = setupPage(config, false);
  const context = {
    document: { getElementById }, window: { scrollTo() {} }, setInterval() {}, confirm: () => false,
    async fetch(path, init) {
      if (init?.method === 'POST') posts.push([path, JSON.parse(init.body)]);
      return { json: async () => ({ ok: true }) };
    },
  };
  vm.runInNewContext(page.match(/<script>([\s\S]*?)<\/script>/)[1], context);
  getElementById('hospitalCode').value = 'SYNTHETIC';
  context.navigateTabs({ key: 'Home', preventDefault() {} });
  assert.equal(focused, 'tabbtn_status');
  assert.equal(nodes.tab_settings.hidden, true);
  context.navigateTabs({ key: 'ArrowRight', target: nodes.tabbtn_status, preventDefault() {} });
  assert.equal(nodes.tabbtn_settings['aria-selected'], 'true');
  assert.equal(nodes.tab_settings.hidden, false);
  assert.equal(nodes.tab_status.hidden, true);
  assert.equal(context.collect().hospitalCode, 'SYNTHETIC');
  assert.equal(context.collect().hub.apiKey, '__KEEP__');
  assert.equal(context.collect().hosxp.password, '__KEEP__');
  getElementById('test_push').checked = true;
  await context.runTestSync();
  assert.equal(posts.length, 0);
  context.renderStatus({ ...config, hasConfig: true, running: true, progress: { phase: 'push', done: 3, total: 4 } });
  assert.equal(nodes.progress_fill.style.width, '75%');
  assert.equal(nodes.progress.hidden, false);
  assert.match(nodes.status_body.innerHTML, /&lt;ทดสอบ&gt;/);
  context.renderStatus({ ...config, hasConfig: true, running: false });
  assert.equal(nodes.progress.hidden, true);
});

test('managed loopback setup requires the private token, locks endpoint fields and refuses secret changes',async t=>{
  const dir=tmpDir(),port=await freePort('127.0.0.1');
  const path=require('node:path');
  const env=agentEnv(dir,{NODE_ENV:'production',MRHIE_AGENT_DIR:dir,SETUP_TOKEN:'ignored-env',
    SETUP_TOKEN_FILE:path.join(dir,'.setup-token'),SETUP_PORT:String(port),SETUP_HOST:'127.0.0.1'});
  const hosxp={host:'replica.test',user:'reader',database:'hos',port:3306};
  const local={...config,hub:{url:'https://agent.test'},hosxp};
  fs.writeFileSync(env.AGENT_CONFIG,JSON.stringify(local));
  fs.writeFileSync(path.join(dir,'device.json'),JSON.stringify({hospitalCode:local.hospitalCode,hubOrigin:local.hub.url,hosxp}));
  fs.writeFileSync(path.join(dir,'hosxp-ca.crt'),'fixture');
  const server=await startAgent({env,port});
  t.after(async()=>{await server.stop();rmDir(dir);});
  assert.ok(server.ready);
  const get=options=>request('127.0.0.1',port,options);
  assert.equal((await get({})).status,401);
  assert.equal((await get({headers:{'x-setup-token':'ignored-env'}})).status,401);
  const token=fs.readFileSync(env.SETUP_TOKEN_FILE,'utf8').trim();
  const headers={'x-setup-token':token,'content-type':'application/json'};
  const page=await get({headers});
  assert.equal(page.status,200);
  assert.equal(page.body.includes(token),false);
  assert.doesNotMatch(page.body,/ไฟล์ \.env/);
  for (const id of ['hub_url','hospitalCode','hosxp_user','hosxp_host','hosxp_password','hub_apiKey']) {
    assert.match(page.body,new RegExp('id="'+id+'"[^>]*readonly'));
  }
  const save=body=>get({method:'POST',path:'/api/save',headers,body:JSON.stringify(body)});
  assert.equal((await save({...local,hub:{...local.hub,apiKey:'rejected'}})).json.ok,false);
  assert.equal((await save({...local,hosxp:{...hosxp,database:'other'}})).json.ok,false);
  assert.equal((await save({...local,sync:{batchSize:25}})).json.ok,true);
  assert.equal(fs.existsSync(env.AGENT_ENV),false);
  assert.equal(JSON.parse(fs.readFileSync(env.AGENT_CONFIG,'utf8')).sync.batchSize,25);
  assert.equal(server.output().includes(token),false);
});
