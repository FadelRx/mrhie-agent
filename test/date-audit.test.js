const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { ROOT, tmpDir, rmDir } = require('./helpers/agent');
const { auditDates } = require('../src/audit-dates');

const pair = (source, hub, field = 'visit_date') => ({ field, source, hub });
const run = (file, TZ = 'Asia/Bangkok') => spawnSync(process.execPath,
  [path.join(ROOT, 'src/audit-dates.js'), file], { encoding: 'utf8', env: { TZ }, timeout: 5000 });

test('date audit separates one-day drift at leap day and year boundaries from other differences', () => {
  const result = auditDates([
    pair('2024-03-01', '2024-02-29'), pair('2025-01-01', '2024-12-31'),
    pair('2024-02-28', '2024-02-29'), pair('2024-03-01', '2024-02-28'),
    pair('2024-05-01', '2024-05-01'), pair(null, null),
    pair('2024-02-29', null), pair(null, '2024-02-29'),
  ]);
  assert.equal(result.review, 7);
  assert.deepEqual(result.byField.visit_date, {
    matched: 1, hubOneDayEarlier: 2, otherMismatch: 2, missingSource: 1, missingHub: 1, missingBoth: 1, invalid: 0,
  });
});

test('offline sample reports aggregate counts only and does not depend on the system time zone', () => {
  const file = path.join(ROOT, 'docs/date-audit.example.json');
  const thai = run(file);
  const utc = run(file, 'UTC');
  assert.equal(thai.status, 1);
  assert.equal(utc.status, 1);
  assert.equal(thai.stdout, utc.stdout);
  assert.doesNotMatch(thai.stdout + thai.stderr, /\d{4}-\d\d-\d\d/);
  const result = JSON.parse(thai.stdout);
  assert.equal(result.pairs, 4);
  assert.equal(result.review, 2);
  assert.equal(result.byField.birthdate.matched, 1);
  assert.equal(result.byField.visit_date.hubOneDayEarlier, 1);
  assert.equal(result.byField.next_appt_at.missingHub, 1);
  assert.equal(result.byField.lab_date.matched, 1);
});

test('audit CLI is read-only, rejects extra fields and never reveals inputs, parse errors or filenames', t => {
  const dir = tmpDir();
  t.after(() => rmDir(dir));
  const file = path.join(dir, 'PRIVATE_FILE.json');
  const valid = pair('2000-02-29', '2000-02-29');
  const inputs = [
    ['\uFEFF' + JSON.stringify([valid]), 0],
    [JSON.stringify([{ ...valid, private: 'PRIVATE_FIELD' }]), 2],
    [JSON.stringify([pair('PRIVATE_DATE', '2024-01-01')]), 2],
    ['[{"field":"PRIVATE_BROKEN_INPUT"', 2],
  ];
  for (const [data, status] of inputs) {
    fs.writeFileSync(file, data);
    const result = run(file);
    assert.equal(result.status, status);
    assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE_|\d{4}-\d\d-\d\d/);
    assert.equal(fs.readFileSync(file, 'utf8'), data);
  }
  assert.deepEqual(fs.readdirSync(dir), [path.basename(file)]);
});

test('an empty file, unknown fields, impossible dates or timestamps cannot pass as matching days', () => {
  for (const data of [[], {}, [null], [pair(null, null, 'unknown')], [{ field: 'visit_date', source: null }]]) {
    assert.throws(() => auditDates(data));
  }
  for (const invalid of ['2025-02-29', '0000-00-00', '2026-03-05T17:00:00Z', '', 1, {}, []]) {
    assert.equal(auditDates([pair(invalid, invalid)]).invalid, 1);
  }
});
