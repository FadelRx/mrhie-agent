const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

for (const tool of ['probe-ondemand.js', 'debug-medrecon.js']) {
  test(tool + ' stops before connecting when no test identity is supplied', () => {
    const script = path.resolve(__dirname, '..', tool);
    const result = spawnSync(process.execPath, [script], {
      encoding: 'utf8', timeout: 5000,
      env: { ...process.env, AGENT_CONFIG: script + '.missing', AGENT_ENV: script + '.missing' },
    });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /CID/);
    assert.equal(result.stdout, '');
    assert.doesNotMatch(result.stderr, /\d{13}/);
  });
}
