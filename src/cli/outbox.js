'use strict';
// Emit only counters and opaque message references. Never print payloads, keys or patient identifiers.
const outbox=require('../outbox');
try {
  const stats=outbox.inspect();
  let held;
  if (process.argv.includes('--held') && stats.entries) {
    const cfg=require('../config').loadConfig();
    const queue=outbox.connect(cfg.hub,cfg.hospitalCode);
    try { held=queue.listHeld(); } finally { queue.close(); }
  }
  console.log(JSON.stringify({stats,held}));
} catch {
  console.error('Queue unavailable. Preserve the queue and contact the key custodian.');
  process.exitCode=1;
}
