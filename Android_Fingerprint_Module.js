// android-fingerprint.js
const crypto = require('crypto');

function generateAndroidFingerprint(seed = '') {
  const baseSeed = seed || crypto.randomBytes(16).toString('hex');
  const hash = crypto.createHash('sha256').update(baseSeed).digest('hex');

  return {
    platform: 'android',
    osVersion: '14',
    sdkInt: 34,
    manufacturer: 'Google',
    model: 'Pixel 8',
    device: 'shiba',
    buildId: 'AP2A.240905.003',
    deviceId: hash.slice(0, 16),
    installationId: `${hash.slice(16, 24)}-${hash.slice(24, 28)}-${hash.slice(28, 32)}-${hash.slice(32, 36)}-${hash.slice(36, 48)}`,
    locale: 'en-US',
    timezone: 'America/New_York',
    userAgent: 'UberEats/6.165.10002 Android/14 (Google/Pixel 8)',
  };
}

module.exports = { generateAndroidFingerprint };
