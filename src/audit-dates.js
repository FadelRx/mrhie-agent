// Read pre-paired calendar dates only. No Agent configuration, DB or network access.
const fs = require('node:fs');

const fields = ['birthdate', 'visit_date', 'next_appt_at', 'lab_date'];

function day(value) {
  if (value === null) return null;
  if (typeof value !== 'string' || !/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value)) return NaN;
  const ms = Date.parse(value + 'T00:00:00Z');
  // Date.parse can roll a non-existent day into the next month.
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value ? ms / 86400000 : NaN;
}

function classify(source, hub) {
  if (Number.isNaN(source) || Number.isNaN(hub)) return 'invalid';
  if (source === null) return hub === null ? 'missingBoth' : 'missingSource';
  if (hub === null) return 'missingHub';
  if (source === hub) return 'matched';
  return source - hub === 1 ? 'hubOneDayEarlier' : 'otherMismatch';
}

function auditDates(pairs) {
  if (!Array.isArray(pairs) || !pairs.length) throw new Error('expected date pairs');
  const report = { pairs: pairs.length, review: 0, invalid: 0, byField: {} };
  for (const pair of pairs) {
    if (!pair || !fields.includes(pair.field) || !Object.hasOwn(pair, 'source')
      || !Object.hasOwn(pair, 'hub') || Object.keys(pair).length !== 3) {
      throw new Error('invalid date pair schema');
    }
    const counts = report.byField[pair.field] ||= {
      matched: 0, hubOneDayEarlier: 0, otherMismatch: 0,
      missingSource: 0, missingHub: 0, missingBoth: 0, invalid: 0,
    };
    const result = classify(day(pair.source), day(pair.hub));
    counts[result]++;
    if (result === 'invalid') report.invalid++;
    if (result !== 'matched') report.review++;
  }
  return report;
}

if (require.main === module) {
  const [file, ...rest] = process.argv.slice(2);
  if (!file || rest.length) {
    console.error('Usage: node src/audit-dates.js <pairs.json>');
    process.exitCode = 2;
  } else {
    try {
      const pairs = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
      const report = auditDates(pairs);
      console.log(JSON.stringify(report, null, 2));
      process.exitCode = report.invalid ? 2 : report.review ? 1 : 0;
    } catch {
      // Parsing and file errors can include input text or identifying file names.
      console.error('อ่านข้อมูลไม่ได้ ตรวจไฟล์ JSON และรูปแบบ field, source, hub ตาม docs/date-audit.md');
      process.exitCode = 2;
    }
  }
}

module.exports = { auditDates };
