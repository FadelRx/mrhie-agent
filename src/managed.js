'use strict';
const { isDeepStrictEqual } = require('node:util');
const { isIP } = require('node:net');
const { read, origin } = require('./transport');

const managed = () => process.env.NODE_ENV === 'production';
function credential(name) {
  if (!['HOSXP_PASSWORD', 'HUB_API_KEY'].includes(name)) throw new Error('invalid credential');
  const value = read(name, true).toString().replace(/\r?\n$/, '');
  if (!value || /[\r\n\0]/.test(value)) throw new Error('invalid credential');
  return value;
}
function hosxpOptions(db) {
  if (!managed()) return {};
  const allowed = JSON.parse(read('device.json')).hosxp;
  if (!allowed?.host || isIP(db.host) || db.host !== allowed.host || !allowed.user ||
      db.user !== allowed.user || !allowed.database || db.database !== allowed.database ||
      Number(db.port || 3306) !== Number(allowed.port || 3306)) throw new Error('unapproved HOSxP endpoint');
  return { ssl: { ca:read('hosxp-ca.crt'), minVersion:'TLSv1.3', maxVersion:'TLSv1.3',
    verifyIdentity:true, rejectUnauthorized:true }, flags:'-LOCAL_FILES', multipleStatements:false };
}
// The signed pack can be specialised only by values provisioned with the device.
function validateOverrides(cfg,device=JSON.parse(read('device.json'))) {
  for (const field of ['overrides','config','labCodes']) {
    const value=cfg[field] ?? {};
    if (typeof value!=='object' || Array.isArray(value) || !isDeepStrictEqual(value,device[field] ?? {})) {
      throw new Error('unapproved pack configuration');
    }
  }
}
function validate(cfg) {
  const device = JSON.parse(read('device.json'));
  if (device.hospitalCode !== cfg.hospitalCode || origin(device.hubOrigin) !== origin(cfg.hub.url)) {
    throw new Error('unapproved Agent endpoint');
  }
  validateOverrides(cfg,device);
  hosxpOptions(cfg.hosxp);
}
module.exports = { managed, credential, hosxpOptions, validate, validateOverrides };
