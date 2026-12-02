const crypto = require('crypto');

const IOS_DEVICES = [
  {
    modelName: 'iPhone 15',
    model: 'iPhone15,4',
    iosVersion: '17.4',
    iosVersionUnder: '17_4',
    chip: 'A16 Bionic',
    screen: { w: 393, h: 852, dpr: 3 },
    gpu: 'Apple GPU',
    gpuVendor: 'Apple',
  },
  {
    modelName: 'iPhone 15 Pro',
    model: 'iPhone16,1',
    iosVersion: '17.5',
    iosVersionUnder: '17_5',
    chip: 'A17 Pro',
    screen: { w: 393, h: 852, dpr: 3 },
    gpu: 'Apple GPU',
    gpuVendor: 'Apple',
  },
  {
    modelName: 'iPhone 14',
    model: 'iPhone14,7',
    iosVersion: '17.3',
    iosVersionUnder: '17_3',
    chip: 'A15 Bionic',
    screen: { w: 390, h: 844, dpr: 3 },
    gpu: 'Apple GPU',
    gpuVendor: 'Apple',
  },
];

function _hashSeed(seed) {
  return crypto.createHash('sha256').update(String(seed || 'default-ios-seed')).digest('hex');
}

function _formatUuidFromHex(hex, start = 0) {
  const slice = hex.slice(start, start + 32).padEnd(32, '0');
  return `${slice.slice(0, 8)}-${slice.slice(8, 12)}-4${slice.slice(13, 16)}-8${slice.slice(17, 20)}-${slice.slice(20, 32)}`;
}

function generateIOSProfile(seed) {
  const hex = _hashSeed(seed);
  const idx = parseInt(hex.slice(0, 4), 16) % IOS_DEVICES.length;
  const dev = IOS_DEVICES[idx];

  return {
    modelName: dev.modelName,
    model: dev.model,
    iosVersion: dev.iosVersion,
    iosVersionUnder: dev.iosVersionUnder,
    chip: dev.chip,
    screen: Object.assign({}, dev.screen),
    gpu: dev.gpu,
    gpuVendor: dev.gpuVendor,
    userAgent: `Mozilla/5.0 (iPhone; CPU iPhone OS ${dev.iosVersionUnder} like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/${dev.iosVersion} Mobile/15E148 Safari/604.1`,
    deviceID: _formatUuidFromHex(hex, 8),
    vendorID: _formatUuidFromHex(hex, 32),
  };
}

function generateFJSVisitorId(seed) {
  return crypto.createHash('md5').update(`ios:${String(seed || '')}`).digest('hex');
}

function setDeviceCookies(jar, profile) {
  if (!jar || !profile) return;
  if (!jar.get('udi-dd-fjs')) {
    jar.set('udi-dd-fjs', generateFJSVisitorId(`${profile.deviceID}${profile.vendorID}`), 'uber.com');
  }
}

function generateUDIMeta(profile, metaOpts = {}) {
  const payload = {
    platform: 'ios',
    model: profile.model,
    modelName: profile.modelName,
    iosVersion: profile.iosVersion,
    gpu: 'Apple GPU',
    gpuVendor: 'Apple',
    screen: profile.screen,
    timezone: metaOpts.timezone || 'America/Los_Angeles',
    ccCookie: metaOpts.ccCookie || '',
    pageUrl: metaOpts.pageUrl || '',
    referrer: metaOpts.referrer || '',
    ts: Date.now(),
  };
  return Buffer.from(JSON.stringify(payload)).toString('base64');
}

module.exports = {
  generateIOSProfile,
  generateFJSVisitorId,
  setDeviceCookies,
  generateUDIMeta,
};