const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { ROOT, tmpDir, rmDir, agentEnv } = require('./helpers/agent');

test('pack tooling handles verified CID and legacy HN bindings without printing either identifier', t => {
  const dir = tmpDir();
  t.after(() => rmDir(dir));
  const env = agentEnv(dir);
  fs.writeFileSync(env.AGENT_CONFIG, JSON.stringify({ hub: { apiKey: 'test' }, hosxp: { password: 'test' } }));
  const pack = {
    job: 'medrecon',
    driver: { sql: 'KEYS' },
    datasets: [
      { name: 'hn', sql: 'LOOKUP', bind: { cid: '$key' } },
      { name: 'opd', sql: 'QUERY', bind: { cid: '$hn.verified_cid', hn: '$hn.hn' } },
    ],
  };
  const run = (script, ...args) => spawnSync(process.execPath, [
    '--require', path.join(__dirname, 'helpers/mock-pack-probe.js'), path.join(ROOT, 'src', script), ...args,
  ], { cwd: dir, env, encoding: 'utf8', timeout: 5000 });

  fs.writeFileSync(env.AGENT_PACK, JSON.stringify([{ on_demand: true }, pack]));
  const perf = run('probe-perf.js');
  assert.equal(perf.status, 0, perf.stderr);
  assert.match(perf.stdout, /analyze-ok/);
  assert.doesNotMatch(perf.stdout + perf.stderr, /PRIVATE_/);

  Object.assign(pack.datasets[1].bind, { vns: '$req.opdVns', ans: '$req.ipdAns' });
  fs.writeFileSync(env.AGENT_PACK, JSON.stringify(pack));
  const explain = run('explain.js', '--pack', env.AGENT_PACK, '--cid', 'PRIVATE_CID', '--hn', 'PRIVATE_HN');
  assert.equal(explain.status, 0, explain.stderr);
  assert.match(explain.stdout, /explain-ok/);
  assert.doesNotMatch(explain.stdout + explain.stderr, /PRIVATE_/);
});
