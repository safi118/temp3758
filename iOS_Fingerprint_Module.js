// ios-fingerprint.js
const crypto = require('crypto');

function generateIosFingerprint(seed = '') {
  const baseSeed = seed || crypto.randomBytes(16).toString('hex');
  const hash = crypto.createHash('sha256').update(baseSeed).digest('hex');

  return {
    platform: 'ios',
    osVersion: '18.1',
    model: 'iPhone16,1',
    deviceName: 'iPhone 15 Pro',
    idfv: `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`.toUpperCase(),
    sessionUuid: `${hash.slice(32, 40)}-${hash.slice(40, 44)}-${hash.slice(44, 48)}-${hash.slice(48, 52)}-${hash.slice(52, 64)}`,
    locale: 'en-US',
    timezone: 'America/New_York',
    userAgent: 'UberEats/6.165.10002 iOS/18.1 (iPhone16,1)',
  };
}

module.exports = { generateIosFingerprint };
