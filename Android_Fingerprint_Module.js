const crypto = require('crypto');

const ANDROID_DEVICES = [
  {
    modelName: 'Pixel 8',
    model: 'Pixel 8',
    androidVersion: '14',
    build: 'AP2A.240905.003',
    chipset: 'Google Tensor G3',
    screen: { w: 412, h: 915, dpr: 2.625 },
    gpu: 'Adreno (TM) 710',
    gpuVendor: 'Qualcomm',
  },
  {
    modelName: 'Galaxy S24',
    model: 'SM-S921U',
    androidVersion: '14',
    build: 'UP1A.231005.007',
    chipset: 'Snapdragon 8 Gen 3',
    screen: { w: 360, h: 780, dpr: 3 },
    gpu: 'Adreno (TM) 750',
    gpuVendor: 'Qualcomm',
  },
  {
    modelName: 'OnePlus 12',
    model: 'CPH2573',
    androidVersion: '14',
    build: 'UKQ1.230925.001',
    chipset: 'Snapdragon 8 Gen 3',
    screen: { w: 412, h: 915, dpr: 3.5 },
    gpu: 'Adreno (TM) 750',
    gpuVendor: 'Qualcomm',
  },
];

const CHROME_BUILDS = [
  { major: '133', full: '133.0.6943.126' },
  { major: '131', full: '131.0.6778.69' },
  { major: '124', full: '124.0.6367.60' },
];

function _hashSeed(seed) {
  return crypto.createHash('sha256').update(String(seed || 'default-seed')).digest('hex');
}

function _formatUuidFromHex(hex, start = 0) {
  const slice = hex.slice(start, start + 32).padEnd(32, '0');
  return `${slice.slice(0, 8)}-${slice.slice(8, 12)}-4${slice.slice(13, 16)}-8${slice.slice(17, 20)}-${slice.slice(20, 32)}`;
}

function generateAndroidProfile(seed) {
  const hex = _hashSeed(seed);
  const devIdx = parseInt(hex.slice(0, 4), 16) % ANDROID_DEVICES.length;
  const chrIdx = parseInt(hex.slice(4, 8), 16) % CHROME_BUILDS.length;
  const dev = ANDROID_DEVICES[devIdx];
  const chr = CHROME_BUILDS[chrIdx];

  return {
    modelName: dev.modelName,
    model: dev.model,
    androidVersion: dev.androidVersion,
    build: dev.build,
    chipset: dev.chipset,
    screen: Object.assign({}, dev.screen),
    gpu: dev.gpu,
    gpuVendor: dev.gpuVendor,
    chromeVersion: chr.major,
    chromeFullVersion: chr.full,
    userAgent: `Mozilla/5.0 (Linux; Android ${dev.androidVersion}; ${dev.model} Build/${dev.build}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chr.full} Mobile Safari/537.36`,
    secChUa: `"Chromium";v="${chr.major}", "Google Chrome";v="${chr.major}", "Not-A.Brand";v="99"`,
    secChUaMobile: '?1',
    secChUaPlatform: '"Android"',
    deviceID: _formatUuidFromHex(hex, 8),
    vendorID: hex.slice(40, 64),
  };
}

function generateFJSVisitorId(seed) {
  return crypto.createHash('md5').update(`android:${String(seed || '')}`).digest('hex');
}

function setDeviceCookies(jar, profile) {
  if (!jar || !profile) return;
  if (!jar.get('udi-dd-fjs')) {
    jar.set('udi-dd-fjs', generateFJSVisitorId(`${profile.deviceID}${profile.vendorID}`), 'uber.com');
  }
}

function generateUDIMeta(profile, metaOpts = {}) {
  const payload = {
    platform: 'android',
    model: profile.model,
    modelName: profile.modelName,
    androidVersion: profile.androidVersion,
    gpu: profile.gpu,
    gpuVendor: profile.gpuVendor,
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
  generateAndroidProfile,
  generateFJSVisitorId,
  setDeviceCookies,
  generateUDIMeta,
};