'use strict';
const { generate } = require('../envelope');
// Run once in a NEW directory owned by the key custodian, outside the source checkout.
try {
  const bundle=generate(process.argv[2]);
  if (process.argv.includes('--new-queue-key')) {
    require('node:fs').writeFileSync(require('node:path').join(process.argv[2],'queue.key'),
      require('node:crypto').randomBytes(32),{flag:'wx',mode:0o600});
  }
  console.log('Created message key pair set. Deliver only public.json to the peer. Key ID '+bundle.keyId);
} catch {
  console.error('Cannot generate credentials. Supply a private absolute destination with no existing key files.');
  process.exitCode=1;
}
