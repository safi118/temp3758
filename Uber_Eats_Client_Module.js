const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const { HttpClient } = require('./http-client');
const androidFP = require('./android-fingerprint');
const iosFP = require('./ios-fingerprint');
const { buildBraintreeToken } = require('./uber-encrypt');

const ORCHID_BASE = process.env.ORCHID_BASE || 'https://orchid.uber.com';
const PAYMENTS_ORCHID_BASE = process.env.PAYMENTS_ORCHID_BASE || 'https://payments-orchid.uber.com';
const PAYMENTS_ORCHID_KEY = process.env.PAYMENTS_ORCHID_KEY || '';
const USE_CASE_KEY = process.env.USE_CASE_KEY || '';
const BT_GRAPHQL_URL = process.env.BT_GRAPHQL_URL || 'https://payments.braintree-api.com/graphql';
const BT_CLIENT_API_BASE = process.env.BT_CLIENT_API_BASE || 'https://api.braintreegateway.com';
const BT_TOKENIZATION_KEY = process.env.BT_TOKENIZATION_KEY || '';

function log(...args) {
  console.log('[uber-eats]', ...args);
}

function logError(...args) {
  console.error('[uber-eats:error]', ...args);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function generateUDIId() {
  return crypto.randomBytes(32).toString('base64');
}

function buildUberToken(card = {}) {
  return {
    cardNamespace: 'uber',
    card: Buffer.from(JSON.stringify({
      number: String(card.number || ''),
      expMM: String(card.expMM || ''),
      expYY: String(card.expYY || ''),
      cvv: String(card.cvv || ''),
      zip: String(card.zip || ''),
    })).toString('base64'),
  };
}

/**
 * uber-eats.js — Uber Eats (orchid.uber.com) client
 *
 * Handles the full restaurant ordering flow through Instacart's embedded
 * Uber Eats webview at orchid.uber.com.
 */
class UberEats {
  constructor(opts = {}) {
    this._deviceType = opts.deviceType || 'android';

    const profileSeed = opts.profileSeed || opts.phone || crypto.randomBytes(16).toString('hex');

    if (this._deviceType === 'android') {
      this.profile = androidFP.generateAndroidProfile(profileSeed);
      log(`Device: ${this.profile.modelName} (${this.profile.model}) / Android ${this.profile.androidVersion} / ${this.profile.chipset}`);
      log(`Screen: ${this.profile.screen.w}x${this.profile.screen.h}@${this.profile.screen.dpr}x`);
      log(`GPU: ${this.profile.gpu} (${this.profile.gpuVendor})`);
      log(`UA: Chrome/${this.profile.chromeFullVersion} on ${this.profile.model}`);
    } else {
      this.profile = iosFP.generateIOSProfile(profileSeed);
      this.iosProfile = this.profile;
      log(`Device: ${this.profile.modelName || this.profile.model} (${this.profile.model}) / iOS ${this.profile.iosVersion} / ${this.profile.chip}`);
      log(`Screen: ${this.profile.screen.w}x${this.profile.screen.h}@${this.profile.screen.dpr}x`);
      log(`UA: ...iPhone OS ${this.profile.iosVersionUnder}...`);
    }

    this.http = opts.httpClient || new HttpClient({
      proxy: opts.proxy || null,
      userAgent: this.profile.userAgent,
      deviceProfile: this._deviceType,
    });

    if (opts.httpClient && opts.httpClient._deviceProfile !== this._deviceType) {
      log(`Switching TLS: ${opts.httpClient._deviceProfile} -> ${this._deviceType}`);
      opts.httpClient._deviceProfile = this._deviceType;
      opts.httpClient.destroySession().catch(() => {});
    }

    const fpModule = this._deviceType === 'android' ? androidFP : iosFP;
    fpModule.setDeviceCookies(this.http.jar, this.profile);

    this.sessionId = uuidv4();
    this.ciid = uuidv4();
    this.latitude = opts.latitude || 38.079399;
    this.longitude = opts.longitude || -121.213331;
    this.postalCode = opts.postalCode || '95212';
    this.state = opts.state || 'CA';
    this.city = opts.city || 'Stockton';
    this.streetAddress = opts.streetAddress || '';
    this.userUuid = null;
    this._ready = false;
    this._feedUrl = '';
    this._uberSessionId = '';
    this._gitref = 'x';
  }

  static BYPASS_TLS_POOL = [
    { clientId: 'chrome_152', chrome: '152', chromeFull: '152.0.6703.117', h2: 15663105 },
    { clientId: 'chrome_150', chrome: '150', chromeFull: '150.0.6632.62', h2: 15663105 },
    { clientId: 'chrome_146', chrome: '146', chromeFull: '146.0.6267.112', h2: 15663105 },
    { clientId: 'chrome_144', chrome: '144', chromeFull: '144.0.6274.90', h2: 15663105 },
    { clientId: 'chrome_133', chrome: '133', chromeFull: '133.0.6943.126', h2: 15663105 },
    { clientId: 'chrome_131', chrome: '131', chromeFull: '131.0.6778.69', h2: 15663105 },
    { clientId: 'chrome_124', chrome: '124', chromeFull: '124.0.6367.60', h2: 15663105 },
    { clientId: 'chrome_120', chrome: '120', chromeFull: '120.0.6099.109', h2: 15663105 },
  ];

  async createBypassSession(opts = {}) {
    log('=== BYPASS: Creating fresh session with different identity ===');

    const pool = UberEats.BYPASS_TLS_POOL;
    const pick = pool[Math.floor(Math.random() * pool.length)];
    log(`BYPASS TLS: ${pick.clientId} (Chrome/${pick.chrome})`);

    const bypassSeed = crypto.randomBytes(16).toString('hex');
    const bypassProfile = androidFP.generateAndroidProfile(bypassSeed);

    bypassProfile.chromeVersion = pick.chrome;
    bypassProfile.chromeFullVersion = pick.chromeFull;
    bypassProfile.userAgent = `Mozilla/5.0 (Linux; Android ${bypassProfile.androidVersion}; ${bypassProfile.model} Build/${bypassProfile.build}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${pick.chromeFull} Mobile Safari/537.36`;
    bypassProfile.secChUa = `"Chromium";v="${pick.chrome}", "Google Chrome";v="${pick.chrome}", "Not-A.Brand";v="99"`;

    log(`BYPASS Device: ${bypassProfile.modelName} (${bypassProfile.model})`);
    log(`BYPASS GPU: ${bypassProfile.gpu} (${bypassProfile.gpuVendor})`);
    log(`BYPASS Screen: ${bypassProfile.screen.w}x${bypassProfile.screen.h}@${bypassProfile.screen.dpr}x`);

    const bypassHttp = new HttpClient({
      proxy: this.http.proxy,
      userAgent: bypassProfile.userAgent,
      deviceProfile: 'android',
      tlsOverride: {
        clientId: pick.clientId,
        pseudoHeaders: [':method', ':authority', ':scheme', ':path'],
        connectionFlow: pick.h2,
      },
    });

    const authCookieNames = ['sid', 'csid', 'smeta', 'jwt-session', 'jwt-session-ts'];
    const authDomains = ['uber.com', 'eats.uber.com', 'orchid.uber.com'];

    for (const [, cookie] of this.http.jar.cookies) {
      const isAuthCookie = authCookieNames.includes(cookie.name);
      const isAuthDomain = authDomains.some(d => cookie.domain === d || cookie.domain.endsWith('.' + d));
      if (isAuthCookie && isAuthDomain) {
        bypassHttp.jar.set(cookie.name, cookie.value, cookie.domain);
        log(`BYPASS cookie: ${cookie.name}@${cookie.domain} (transferred)`);
      }
    }

    androidFP.setDeviceCookies(bypassHttp.jar, bypassProfile);

    const bypassUber = new UberEats({
      httpClient: bypassHttp,
      deviceType: 'android',
      latitude: this.latitude,
      longitude: this.longitude,
      postalCode: this.postalCode,
      state: this.state,
      city: this.city,
      streetAddress: this.streetAddress,
    });

    bypassUber.profile = bypassProfile;
    bypassUber._bypassTLS = pick.clientId;

    log('BYPASS: Loading feed page with new identity...');
    await bypassUber.init();
    log(`BYPASS: Session ready — sid=${(bypassHttp.jar.get('sid') || '').slice(0, 20)}... cookies=${bypassHttp.jar.cookies.size}`);

    return bypassUber;
  }

  _ua() {
    return this.profile.userAgent;
  }

  _guessTimezone() {
    const lng = this.longitude;
    if (lng > -67) return 'America/New_York';
    if (lng > -87) return 'America/New_York';
    if (lng > -102) return 'America/Chicago';
    if (lng > -115) return 'America/Denver';
    if (lng > -125) return 'America/Los_Angeles';
    if (lng > -170) return 'America/Anchorage';
    return 'Pacific/Honolulu';
  }

  _extractGitRef(html) {
    try {
      const idx = html.indexOf('git_ref');
      if (idx === -1) return;
      const shaStart = idx + 20;
      const candidate = html.slice(shaStart, shaStart + 40);
      if (/^[a-f0-9]{40}$/.test(candidate)) {
        this._gitref = candidate;
        log(`  gitref: ${this._gitref}`);
      }
    } catch {}
  }

  _headers(extra = {}) {
    const h = {};

    if (this._deviceType === 'android') {
      h['sec-ch-ua'] = this.profile.secChUa;
      h['sec-ch-ua-mobile'] = this.profile.secChUaMobile;
      h['sec-ch-ua-platform'] = this.profile.secChUaPlatform;
    }

    Object.assign(h, {
      'accept': '*/*',
      'x-csrf-token': 'x',
      'content-type': 'application/json',
      'origin': ORCHID_BASE,
      'x-uber-client-gitref': this._gitref,
      'x-uber-ciid': this.ciid,
      'x-uber-session-id': this._uberSessionId || this.sessionId,
      'x-uber-request-id': uuidv4(),
      'x-uber-target-location-latitude': String(this.latitude),
      'x-uber-target-location-longitude': String(this.longitude),
      'x-uber-device-location-latitude': String(this.latitude),
      'x-uber-device-location-longitude': String(this.longitude),
      'x-uber-device-location-accuracy': '10.0',
      'x-uber-device-location-timestamp': String(Math.floor(Date.now() / 1000) - Math.floor(Math.random() * 30)),
      'x-uber-timezone': this._guessTimezone(),
      'x-uber-device-language': 'en',
      'sec-fetch-site': 'same-origin',
      'sec-fetch-mode': 'cors',
      'sec-fetch-dest': 'empty',
      'user-agent': this._ua(),
      'referer': this._feedUrl || `${ORCHID_BASE}/feed`,
      'accept-language': 'en-US,en;q=0.9',
    });

    return { ...h, ...extra };
  }

  _paymentsHeaders(extra = {}) {
    const h = {};

    if (this._deviceType === 'android') {
      h['sec-ch-ua'] = this.profile.secChUa;
      h['sec-ch-ua-mobile'] = this.profile.secChUaMobile;
      h['sec-ch-ua-platform'] = this.profile.secChUaPlatform;
    }

    Object.assign(h, {
      'accept': '*/*',
      'content-type': 'application/json',
      'origin': ORCHID_BASE,
      'referer': `${ORCHID_BASE}/`,
      'sec-fetch-site': 'same-site',
      'sec-fetch-mode': 'cors',
      'sec-fetch-dest': 'empty',
      'user-agent': this._ua(),
      'accept-language': 'en-US,en;q=0.9',
    });

    return { ...h, ...extra };
  }

  _processSetCookieV2(res) {
    try {
      const hdr = res.headers?.['x-uber-set-cookie-v2'];
      if (!hdr) return;
      const decoded = decodeURIComponent(hdr);
      const cookies = JSON.parse(decoded);
      for (const [name, value] of Object.entries(cookies)) {
        if (value && typeof value === 'string') {
          this.http.jar.set(name, value, 'uber.com');
          if (name === 'uev2.id.session') this._uberSessionId = value;
        }
      }
    } catch {}
  }

  async _api(endpoint, body = {}, extra = {}) {
    try { require('../bot/lib/autoRestart').trackRequest(); } catch {}

    const url = `${ORCHID_BASE}${endpoint}`;
    const res = await this.http.request(url, {
      method: 'POST',
      headers: this._headers(extra),
      body: JSON.stringify(body),
    });

    this._processSetCookieV2(res);

    if (res.status && res.status >= 400) {
      const bodyStr = typeof res.data === 'string' ? res.data : JSON.stringify(res.data).slice(0, 800);
      const msg = res.data?.data?.message || res.data?.message || res.data?.error || `HTTP ${res.status}`;
      log(`[orchid] ${endpoint} HTTP ${res.status}: ${bodyStr}`);
      try { require('../bot/lib/autoRestart').trackError(endpoint.replace('/_p/api/', ''), msg); } catch {}
      const err = new Error(`Uber API ${endpoint}: ${msg} (HTTP ${res.status})`);
      err.orchidResponse = res.data;
      err.httpStatus = res.status;
      throw err;
    }

    if (res.data?.status === 'failure') {
      const full = JSON.stringify(res.data).slice(0, 800);
      const analyticsCode = res.data?.data?.meta?.analyticsInfo?.code || '';
      const msg = res.data?.data?.message || res.data?.message || full;
      log(`[orchid] ${endpoint} FAIL: ${full}`);

      const errorCat = analyticsCode || endpoint.replace('/_p/api/', '');
      try { require('../bot/lib/autoRestart').trackError(errorCat, msg); } catch {}

      const err = new Error(`Uber API ${endpoint}: ${msg}${analyticsCode ? ` [${analyticsCode}]` : ''}`);
      err.orchidResponse = res.data;
      err.analyticsCode = analyticsCode;
      throw err;
    }
    return res.data?.data || res.data;
  }

  _nativeHeaders() {
    const sid = this.http.jar?.get?.('sid') || '';
    return {
      'content-type': 'application/json; charset=UTF-8',
      'accept': 'application/json',
      'accept-encoding': 'gzip, deflate',
      'authorization': `Bearer ${sid}`,
      'user-agent': this._ua(),
      'x-uber-client-id': 'com.ubercab.eats',
      'x-uber-client-name': 'eats',
      'x-uber-device': 'android',
      'x-uber-target-location-latitude': String(this.latitude),
      'x-uber-target-location-longitude': String(this.longitude),
      'x-uber-request-uuid': uuidv4(),
    };
  }

  async _nativeApi(path, body = {}) {
    const url = `https://cn-geo1.uber.com${path}`;
    const res = await this.http.request(url, {
      method: 'POST',
      headers: this._nativeHeaders(),
      body: JSON.stringify(body),
    });

    let parsed = res.data;
    if (typeof parsed === 'string') {
      try { parsed = JSON.parse(parsed); } catch {}
    }

    if (res.status && res.status >= 400) {
      const msg = parsed?.message || parsed?.error || JSON.stringify(parsed).slice(0, 300);
      throw new Error(`Native API ${path}: ${res.status} ${msg}`);
    }
    return parsed;
  }

  async init() {
    log('Initializing Uber Eats session...');

    const addressObj = {
      coordinates: { latitude: this.latitude, longitude: this.longitude },
      postalCode: this.postalCode,
      unattendedDelivery: false,
      state: `${this.city}, ${this.state}`,
      streetAddress: this.streetAddress,
    };

    const params = new URLSearchParams();
    params.set('address', JSON.stringify(addressObj));
    params.set('diningMode', 'DELIVERY');
    params.set('lat', String(this.latitude));
    params.set('lng', String(this.longitude));

    this._feedUrl = `${ORCHID_BASE}/feed?${params.toString()}`;
    log(`Feed: lat=${this.latitude} lng=${this.longitude} zip=${this.postalCode}`);

    const sidVal = this.http.jar?.get?.('sid');
    if (!sidVal) {
      log('WARNING: No sid cookie — feed page may not authenticate');
    }

    const navHeaders = {};

    if (this._deviceType === 'android') {
      navHeaders['sec-ch-ua'] = this.profile.secChUa;
      navHeaders['sec-ch-ua-mobile'] = this.profile.secChUaMobile;
      navHeaders['sec-ch-ua-platform'] = this.profile.secChUaPlatform;
      navHeaders['upgrade-insecure-requests'] = '1';
      navHeaders['user-agent'] = this._ua();
      navHeaders['accept'] = 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7';
      navHeaders['sec-fetch-site'] = 'none';
      navHeaders['sec-fetch-mode'] = 'navigate';
      navHeaders['sec-fetch-user'] = '?1';
      navHeaders['sec-fetch-dest'] = 'document';
      navHeaders['accept-encoding'] = 'gzip, deflate, br, zstd';
      navHeaders['accept-language'] = 'en-US,en;q=0.9';
    } else {
      navHeaders['accept'] = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';
      navHeaders['accept-encoding'] = 'gzip, deflate, br';
      navHeaders['accept-language'] = 'en-US,en;q=0.9';
      navHeaders['sec-fetch-site'] = 'none';
      navHeaders['sec-fetch-mode'] = 'navigate';
      navHeaders['sec-fetch-dest'] = 'document';
      navHeaders['user-agent'] = this._ua();
    }

    let res;
    for (let feedAttempt = 0; feedAttempt < 5; feedAttempt++) {
      try {
        if (feedAttempt > 0) {
          log(`Feed page retry ${feedAttempt + 1}/5 — recreating TLS session...`);
          await this.http.destroySession();
          await sleep(1000 + feedAttempt * 1000);
        }
        res = await this.http.request(this._feedUrl, {
          method: 'GET',
          headers: navHeaders,
        });
        if (res.status === 200) break;
        const rawSnip = String(res?.raw || '').slice(0, 150);
        log(`Feed page attempt ${feedAttempt + 1}: status=${res.status} ${rawSnip}`);
        if (res.status === 0) continue;
      } catch (e) {
        log(`Feed page attempt ${feedAttempt + 1}: ${e.message.slice(0, 200)}`);
        if (feedAttempt < 4) await sleep(2000);
      }
    }

    if (!res || res.status !== 200) {
      throw new Error(`Feed page returned ${res?.status || 0}: ${String(res?.raw || 'no response').slice(0, 200)}`);
    }

    log(`Feed page loaded, jar has ${this.http.jar?.cookies?.size || 0} cookies`);

    const upgradedSid = this.http.jar?.get?.('sid') || '';
    if (upgradedSid) log(`Orchid sid (post-feed): ${upgradedSid.slice(0, 40)}...`);

    const pageHtml = typeof res.data === 'string' ? res.data : (res.raw || '').toString();
    this._lastFeedHtml = pageHtml;
    if (pageHtml.length > 0) {
      const paymentTerms = ['payment', 'instrument', 'braintree', 'stripe', 'paymentProfile', 'paymentMethod', 'fundingSource'];
      for (const term of paymentTerms) {
        const idx = pageHtml.toLowerCase().indexOf(term.toLowerCase());
        if (idx !== -1) {
          log(`[feed-html] "${term}" at pos ${idx}: ...${pageHtml.slice(Math.max(0, idx - 30), idx + 100)}...`);
        }
      }
      const nextDataMatch = pageHtml.match(/<script id="__NEXT_DATA__"[^>]*>(.+?)<\/script>/s);
      if (nextDataMatch) {
        const nextData = nextDataMatch[1].slice(0, 2000);
        log(`[feed-html] __NEXT_DATA__: ${nextData}...`);
      }
      const stateMatch = pageHtml.match(/window\.__([A-Z_]+?)__\s*=\s*({.+?});/s);
      if (stateMatch) {
        log(`[feed-html] window.__${stateMatch[1]}__: ${stateMatch[2].slice(0, 1000)}...`);
      }
      try {
        fs.writeFileSync(path.join(__dirname, '..', 'debug-feed-page.html'), pageHtml.slice(0, 100000));
        log(`[feed-html] Saved ${pageHtml.length} bytes to debug-feed-page.html`);
      } catch {}
    }

    this._extractGitRef(pageHtml);

    if (this._gitref === 'x') {
      try {
        const orchidRes = await this.http.request(`${ORCHID_BASE}/orchid`, {
          method: 'GET',
          headers: { 'accept': 'text/html', 'user-agent': this._ua() },
        });
        this._extractGitRef((orchidRes.raw || '').toString());
        if (this._gitref !== 'x') log(`  gitref from orchid shell: ${this._gitref}`);
      } catch {}
    }

    this._egh = {};
    try {
      const eghTag = 'id="__EGH__">';
      const eghIdx = pageHtml.indexOf(eghTag);
      if (eghIdx !== -1) {
        const eghStart = eghIdx + eghTag.length;
        const eghEnd = pageHtml.indexOf('</script>', eghStart);
        if (eghEnd !== -1) {
          this._egh = JSON.parse(pageHtml.slice(eghStart, eghEnd).trim());
          if (this._egh['x-uber-session-id']) {
            this._uberSessionId = this._egh['x-uber-session-id'];
            log(`  EGH session-id: ${this._uberSessionId}`);
          }
          if (this._egh['x-uber-device-id']) {
            log(`  EGH device-id: ${this._egh['x-uber-device-id']}`);
          }
        }
      }
    } catch (e) {
      log(`  EGH parse error: ${e.message}`);
    }

    if (!this._uberSessionId) {
      const uberSession = this.http.jar?.get?.('uev2.id.session');
      if (uberSession) this._uberSessionId = uberSession;
    }

    const deviceSessionId = uuidv4().toUpperCase();

    const setCookie = (name, value) => {
      if (!this.http.jar.get(name)) {
        this.http.jar.set(name, value, 'uber.com');
        log(`  Set ${name}: ${String(value).slice(0, 50)}${String(value).length > 50 ? '...' : ''}`);
      }
    };

    setCookie('_udeviceid', uuidv4());
    setCookie('_uds', JSON.stringify({
      deviceSessionId,
      sessionId: deviceSessionId,
      userHash: crypto.randomBytes(32).toString('hex'),
    }));
    setCookie('_ua', JSON.stringify({
      session_id: deviceSessionId,
      session_time_ms: Date.now(),
    }));
    setCookie('uev2.do', uuidv4());
    setCookie('dId', (this.profile.deviceID || '').toUpperCase());
    setCookie('uev2.diningMode', 'DELIVERY');
    setCookie('uev2.embed', this._deviceType === 'android' ? 'orchid-web-eats-android' : 'orchid-web-eats-ios');
    setCookie('uev2.embed_session_id', deviceSessionId);
    setCookie('uev2.id.xp', uuidv4());
    setCookie('user_city_ids', '[]');

    const locObj = {
      address: {
        address1: this.streetAddress,
        address2: `${this.city}, ${this.state}`,
        aptOrSuite: '',
        formattedAddress: `${this.streetAddress}, ${this.city}, ${this.state} ${this.postalCode}`,
      },
      latitude: this.latitude,
      longitude: this.longitude,
    };
    setCookie('uev2.loc', encodeURIComponent(JSON.stringify(locObj)));
    setCookie('rateLimiterCookieSession', JSON.stringify({
      rateLimitingID: uuidv4(),
    }));

    setCookie('_cc', crypto.randomBytes(16).toString('hex'));
    setCookie('CONSENTMGR', 'consent:true%7Cts:' + Date.now());
    setCookie('marketing_vistor_id', uuidv4());

    if (!this.http.jar.get('udi-id')) {
      const udiId = generateUDIId();
      this.http.jar.set('udi-id', udiId, 'uber.com');
      log(`  Set udi-id: ${udiId.slice(0, 30)}...`);
    }

    if (!this.http.jar.get('udi-dd-fjs')) {
      const fpMod = this._deviceType === 'android' ? androidFP : iosFP;
      const fjsId = fpMod.generateFJSVisitorId(this.profile.deviceID + this.profile.vendorID);
      this.http.jar.set('udi-dd-fjs', fjsId, 'uber.com');
      log(`  Set udi-dd-fjs: ${fjsId}`);
    }

    this._ready = true;

    try {
      await this._submitUDIMeta();
    } catch (e) {
      log(`UDI Meta: ${e.message} (non-critical — continuing)`);
    }

    try {
      const user = await this.getUser();
      log(`getUserV1 keys: ${Object.keys(user || {}).join(', ')}`);

      this.userUuid = user?.uuid || user?.userUuid || user?.eaterUuid
        || user?.user?.uuid || user?.user?.userUuid || user?.data?.uuid
        || user?.profile?.uuid || null;

      if (user?.isLoggedIn || this.userUuid) {
        log(`Uber session: logged in (uuid=${(this.userUuid || 'MISSING').slice(0, 16)}...)`);
      } else {
        log(`Uber session: guest (no uuid found). Full response: ${JSON.stringify(user).slice(0, 500)}`);
      }
    } catch (e) {
      log(`getUserV1: ${e.message} (non-critical)`);
    }

    if (!this.userUuid) {
      try {
        const html = this._lastFeedHtml || '';
        const nextMatch = html.match(/<script id="__NEXT_DATA__"[^>]*>(.+?)<\/script>/s);
        if (nextMatch) {
          const nd = JSON.parse(nextMatch[1]);
          const uid = nd?.props?.pageProps?.user?.uuid
            || nd?.props?.pageProps?.userUuid
            || nd?.props?.initialState?.user?.uuid;
          if (uid) {
            this.userUuid = uid;
            log(`userUuid from __NEXT_DATA__: ${uid.slice(0, 16)}...`);
          }
        }
        const bsMatch = html.match(/"userUuid"\s*:\s*"([0-9a-f-]{36})"/i);
        if (!this.userUuid && bsMatch) {
          this.userUuid = bsMatch[1];
          log(`userUuid from page regex: ${bsMatch[1].slice(0, 16)}...`);
        }
      } catch {}
    }

    if (!this.userUuid) {
      try {
        const sid = this.http.jar?.get?.('sid') || '';
        const parts = sid.split('.');
        if (parts.length === 3) {
          const payload = JSON.parse(Buffer.from(parts[1], 'base64').toString());
          const uid = payload?.sub || payload?.uuid || payload?.user_uuid;
          if (uid) {
            this.userUuid = uid;
            log(`userUuid from sid JWT: ${uid.slice(0, 16)}...`);
          }
        }
      } catch {}
    }

    return true;
  }

  async _submitUDIMeta() {
    const ccCookie = this.http.jar.get('_cc') || crypto.randomBytes(16).toString('hex');
    const tz = this._guessTimezone();
    const fpMod = this._deviceType === 'android' ? androidFP : iosFP;
    const meta = fpMod.generateUDIMeta(this.profile, {
      ccCookie,
      timezone: tz,
      pageUrl: this._feedUrl || `${ORCHID_BASE}/feed`,
      referrer: `${ORCHID_BASE}/`,
    });

    log('Submitting UDI Meta to get udi-fingerprint cookie...');
    const gpuName = this._deviceType === 'android' ? this.profile.gpu : 'Apple GPU';
    log(`  Payload: ${this.profile.model}, ${gpuName}, ${this.profile.screen.w}x${this.profile.screen.h}@${this.profile.screen.dpr}x`);

    const res = await this.http.request(`${ORCHID_BASE}/_p/api/udiMetaV1`, {
      method: 'POST',
      headers: this._headers(),
      body: JSON.stringify({ meta }),
    });

    log(`udiMetaV1: status=${res.status}`);
    const udiFp = this.http.jar.get('udi-fingerprint');
    if (udiFp) {
      log(`udi-fingerprint cookie set! (${String(udiFp).slice(0, 40)}...)`);
    } else {
      log('udi-fingerprint cookie NOT set by server');
    }

    return res;
  }

  async getUser() {
    return this._api('/_p/api/getUserV1', { shouldGetSubsMetadata: true });
  }

  async getFeed() {
    log('Fetching restaurant feed...');
    return this._api('/_p/api/getFeedV1?localeCode=en-US', {
      cacheKey: '/DELIVERY///0/0//JTVCJTVE/undefined//////HOME////////',
      feedSessionCount: { announcementCount: 0, announcementLabel: '' },
      userQuery: '', date: '', startTime: 0, endTime: 0,
      carouselId: '', sortAndFilters: [], billboardUuid: '',
      feedProvider: '', promotionUuid: '', targetingStoreTag: '',
      venueUUID: '', selectedSectionUUID: '', favorites: '',
      vertical: '', searchSource: '', serializedRequestContext: '',
      isUserInitiatedRefresh: false,
    });
  }

  async getStore(storeUuid) {
    log(`Getting store ${storeUuid}...`);
    const data = await this._api('/_p/api/getStoreV1', {
      storeUuid,
      diningMode: 'DELIVERY',
      time: { asap: true },
      cbType: 'EATER_ENDORSED',
      previousPath: '/feed',
    });
    log(`Store: ${data.title} @ ${data.location?.address || '?'}`);
    return data;
  }

  static extractMenuItems(storeData) {
    const items = [];
    const csm = storeData.catalogSectionsMap;
    const sections = storeData.sections || [];

    if (csm && Object.keys(csm).length > 0) {
      let sectionIndex = 0;
      for (const section of sections) {
        const sectionUuid = section.uuid;
        const subsectionUuids = section.subsectionUuids || [];
        const catalogEntries = csm[sectionUuid] || [];

        for (const entry of catalogEntries) {
          const payload = entry.payload?.standardItemsPayload;
          if (!payload?.catalogItems) continue;

          const rawTitle = payload.title;
          const catalogTitle = typeof rawTitle === 'string' ? rawTitle
            : (rawTitle?.text || rawTitle?.title || rawTitle?.name || rawTitle?.label || '');
          const sectionTitle = catalogTitle
            || entry.title || entry.header?.title?.text || entry.header?.title
            || section.title || section.name || '';

          const subsectionUuid = entry.catalogSectionUUID ||
            subsectionUuids[catalogEntries.indexOf(entry)] ||
            sectionUuid;

          for (const item of payload.catalogItems) {
            items.push({
              uuid: item.uuid,
              title: item.title,
              price: item.price,
              sectionUuid,
              sectionTitle,
              sectionIndex,
              subsectionUuid,
              imageURL: item.imageUrl || 'undefined',
              isSoldOut: item.isSoldOut || false,
            });
          }
          sectionIndex++;
        }
      }
    }

    if (items.length === 0 && sections.length > 0) {
      for (const section of sections) {
        if (!section.subsections) continue;
        const sectionTitle = section.title || '';
        for (const sub of section.subsections) {
          if (!sub.items) continue;
          for (const item of sub.items) {
            items.push({
              uuid: item.uuid,
              title: item.title,
              price: item.price,
              sectionUuid: section.uuid,
              sectionTitle,
              subsectionUuid: sub.uuid,
              imageURL: item.imageUrl || 'undefined',
              isSoldOut: item.isSoldOut || false,
            });
          }
        }
      }
    }

    return items;
  }

  async getMenuItem(storeUuid, sectionUuid, subsectionUuid, menuItemUuid) {
    return this._api('/_p/api/getMenuItemV1', {
      itemRequestType: 'ITEM',
      storeUuid, sectionUuid, subsectionUuid, menuItemUuid,
      diningMode: null,
    });
  }

  async autoCustomizeItem(storeUuid, item) {
    const details = await this.getMenuItem(storeUuid, item.sectionUuid, item.subsectionUuid, item.uuid);

    const groups = details?.customizationsList
      || details?.customizations
      || details?.customizationGroupsList
      || details?.itemCustomizations?.customizationsList
      || [];

    log(`  customizeItem "${item.title}": ${groups.length} customization groups`);

    let hasRequired = false;
    let totalRequired = 0;
    let totalFilled = 0;

    const buildGroupCustomizations = (groupList, depth = 0) => {
      const result = {};
      const pad = '  '.repeat(depth + 2);

      for (const group of groupList) {
        const title = group.title || group.name || group.uuid?.slice(0, 8) || '?';
        const minPerm = group.minPermitted ?? group.minQuantity ?? 0;
        const isRequired = minPerm > 0 || group.isRequired === true;

        const options = (group.options || group.items || group.choices || []).filter(o => !o.isSoldOut);
        log(`${pad}"${title}": ${options.length} opts, min=${minPerm}${isRequired ? ' [REQ]' : ''}`);

        if (!isRequired && depth > 0) continue;
        if (isRequired) { hasRequired = true; totalRequired++; }

        if (options.length === 0) {
          if (isRequired) log(`${pad}WARNING: required group "${title}" has 0 available options!`);
          continue;
        }

        options.sort((a, b) => {
          if (a.isDefault && !b.isDefault) return -1;
          if (!a.isDefault && b.isDefault) return 1;
          return (a.price || 0) - (b.price || 0);
        });

        const numToPick = Math.min(minPerm || 1, options.length);
        const picks = [];

        for (let i = 0; i < numToPick; i++) {
          const pick = options[i];
          log(`${pad}  -> "${pick.title || pick.name}" ($${((pick.price || 0) / 100).toFixed(2)})`);

          const nestedGroups = pick.customizationsList || pick.customizations || pick.nestedCustomizations || [];
          const nestedResult = Array.isArray(nestedGroups) && nestedGroups.length > 0
            ? buildGroupCustomizations(nestedGroups, depth + 1)
            : {};

          picks.push({
            uuid: pick.uuid,
            quantity: 1,
            customizations: nestedResult,
          });
        }

        if (picks.length > 0) {
          result[group.uuid] = picks;
          if (isRequired) totalFilled++;
        }
      }

      return result;
    };

    const customizations = buildGroupCustomizations(groups, 0);
    const customCount = Object.keys(customizations).length;
    log(`  -> ${customCount} groups filled (${totalFilled}/${totalRequired} required), hasRequired=${hasRequired}`);

    if (hasRequired && totalFilled < totalRequired) {
      throw new Error(`Missing ${totalRequired - totalFilled} required customization groups`);
    }

    return {
      ...item,
      customizations: customCount > 0 ? customizations : {},
      hasRequiredCustomizations: hasRequired,
    };
  }

  async pickCheckoutItem(storeUuid, menuItems) {
    const available = menuItems.filter(i => i.price > 0 && !i.isSoldOut);
    if (available.length === 0) throw new Error('No available menu items');

    const JUNK_ITEM = /\b(water\b|bottled?\s*water|soda\b|sprite|coke\b|pepsi|fanta|dr\.?\s*pepper|mountain\s*dew|root\s*beer|lemonade\s*\d|dasani|aquafina|smart\s*water|vitaminwater|gatorade|powerade|can\s+of|2[\s.-]?liter|20[\s.-]?oz\s+(soda|drink|bottle)|fountain\s+(drink|soda)|cookie\b|brownie|churro|cinnamon\s*(roll|stick|twist)|ice\s*cream|sundae|pie\s*slice|cake\s*slice|sauce\s*cup|ranch\s*cup|extra\s+sauce|dipping\s+sauce|napkin|utensil|straw\b|plasticware|silverware|add[\s-]?on\b|kid('?s)?\s+meal|kiddie)/i;
    const JUNK_SECTION = /\b(beverage|drink|agua|soda|refreshment|dessert|sweet\s+treat|extras?\b|sauce|dip(ping)?|add[\s-]?on|kid|merch|utensil|a\s+la\s+carte\b)/i;
    const SIDE_ITEM = /\b(small\s+fries|french\s*fries|regular\s+fries|side\s+(of\s+)?(fries|rice|beans|salad|slaw|corn|bread)|onion\s*rings|mozzarella\s*sticks|chips\s*(&|and)\s*(salsa|guac)|plain\s+(rice|beans|chips)|breadstick|dinner\s*roll|biscuit\b|coleslaw|mashed\s*(potato|gravy)|celery\s*(&|and)\s*carrot|cup\s+of\s+(soup|chili)|side\s+salad)/i;
    const ENTREE_HINT = /\b(taco|burrito|torta|quesadilla|enchilada|tamale|flauta|sope|huarache|chilaquile|plate\b|platter|combo\b|meal\b|special\b|dinner\b|birria|asada|carnitas|al\s*pastor|pollo|carne|chicken\b|beef\b|steak\b|pork\b|shrimp\b|fish\b|salmon\b|burger|cheeseburger|sandwich|wrap|hoagie|sub\b|club\b|melt\b|po\s*boy|gyro|kebab|kabob|shawarma|falafel\s*plate|philly|cheesesteak|pizza|calzone|stromboli|pasta|lasagna|alfredo|parmesan|parm\b|marsala|piccata|rigatoni|penne|spaghetti|lo\s*mein|chow\s*(mein|fun)|kung\s*pao|general\s*tso|orange\s*chicken|sesame\s*chicken|sweet\s*(&|and)\s*sour|fried\s*rice\b|teriyaki|ramen|udon|soba|pho|bun\b|banh\s*mi|pad\s*thai|curry|tikka|masala|biryani|vindaloo|tandoori|korma|paneer|naan\s*(plate|combo|basket)|bibimbap|bulgogi|japchae|katsu|tonkatsu|donburi|poke\s*bowl|acai\s*bowl|burrito\s*bowl|rice\s*bowl|power\s*bowl|grain\s*bowl|wing[s]?\s*(\d|combo|plate|bucket|basket)|tender[s]?\s*(\d|combo|plate|basket|meal)|nugget[s]?\s*(\d|combo|meal)|strip[s]?\s*(\d|combo|basket)|pc\s*\d|piece\s*(combo|meal|dinner)|big\s*mac|whopper|baconator|quarter\s*pounder|crunchwrap|chalupa|gordita|double\s*down)/i;
    const ENTREE_SECTION = /\b(entree|entre|main|combo|meal|plate|platter|special|popular|most\s*ordered|signature|classic|favorite|grill(ed)?|sandwich|burger|pizza|bowl|wrap|taco|burrito|torta|enchilada|quesadilla|chicken|seafood|steak|pasta|noodle|curry|rice\s*dish|wok|teriyaki|ramen|pho|biryani)/i;

    const scored = available.map(item => {
      const title = (item.title || '').trim();
      const secTitle = (item.sectionTitle || '').trim();
      const price = item.price || 0;
      const secIdx = item.sectionIndex ?? 999;

      let score = 0;
      let reason = '';

      if (JUNK_ITEM.test(title)) return { item, score: -1000, reason: 'junk-item' };
      if (secTitle && JUNK_SECTION.test(secTitle)) return { item, score: -500, reason: `junk-sec "${secTitle}"` };
      if (SIDE_ITEM.test(title)) { score -= 200; reason += 'side '; }

      score += Math.max(10, 80 - (secIdx * 10));
      if (ENTREE_HINT.test(title)) { score += 60; reason += 'entree '; }
      if (secTitle && ENTREE_SECTION.test(secTitle)) { score += 50; reason += `sec="${secTitle}" `; }
      if (/\b(popular|featured|most\s*ordered|best\s*seller|top\s*pick)/i.test(secTitle)) {
        score += 40; reason += 'popular ';
      }

      if (price >= 800 && price <= 2500) { score += 35; reason += 'sweet-price '; }
      else if (price >= 500 && price < 800) { score += 15; reason += 'cheap-ok '; }
      else if (price > 2500 && price <= 4000) { score += 20; reason += 'pricey-ok '; }
      else if (price > 4000) { score -= 5; reason += 'expensive '; }
      else if (price < 500 && price >= 200) { score -= 10; reason += 'cheap '; }
      else if (price < 200) { score -= 50; reason += 'too-cheap '; }

      if (price >= 1000 && price <= 1800) score += 10;
      if (/\b(combo|meal|plate|platter|dinner|basket|bucket)\b/i.test(title)) {
        score += 25; reason += 'combo ';
      }
      if (title.split(/\s+/).length <= 1 && price < 600) {
        score -= 30; reason += 'generic ';
      }

      reason += `sec[${secIdx}] $${(price / 100).toFixed(2)}`;
      return { item, score, reason };
    });

    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const aDist = Math.abs((a.item.price || 0) - 1200);
      const bDist = Math.abs((b.item.price || 0) - 1200);
      return aDist - bDist;
    });

    const positives = scored.filter(s => s.score > 0);
    const negatives = scored.filter(s => s.score <= 0 && s.score > -500);

    let candidates = positives.map(s => s.item);
    if (candidates.length === 0) candidates = negatives.map(s => s.item);
    if (candidates.length === 0) candidates = available;

    const simpleItems = [];
    const complexItems = [];
    const rawFallbacks = [];

    for (const item of candidates.slice(0, 12)) {
      try {
        const customized = await this.autoCustomizeItem(storeUuid, item);
        const custCount = Object.keys(customized.customizations || {}).length;

        if (!customized.hasRequiredCustomizations) {
          simpleItems.push(customized);
          log(`  SIMPLE: "${item.title}" $${(item.price / 100).toFixed(2)} (${custCount} optional groups)`);
        } else {
          complexItems.push(customized);
          log(`  COMPLEX: "${item.title}" $${(item.price / 100).toFixed(2)} (${custCount} required groups filled)`);
        }

        if (simpleItems.length >= 3) break;
      } catch (e) {
        log(`  skip "${item.title}": ${e.message.slice(0, 100)}`);
        if (rawFallbacks.length < 5) {
          rawFallbacks.push({ ...item, customizations: {}, hasRequiredCustomizations: false });
        }
      }
    }

    const orderedPicks = [...simpleItems, ...complexItems, ...rawFallbacks];
    if (orderedPicks.length > 0) {
      const pick = orderedPicks[0];
      this._alternateItems = orderedPicks.slice(1);
      return pick;
    }

    throw new Error('Could not find a suitable menu item — all candidates failed customization');
  }

  getNextAlternateItem() {
    if (!this._alternateItems || this._alternateItems.length === 0) return null;
    return this._alternateItems.shift();
  }

  static parseStoreUrl(url) {
    const parsed = new URL(url);
    const parts = parsed.pathname.split('/').filter(Boolean);
    const groupUuid = parsed.searchParams.get('groupOrderUuid') || null;

    if (parts[0] === 'store' && parts.length >= 3) {
      return {
        type: groupUuid ? 'group-store' : 'store',
        slug: parts[1],
        storeId: parts[2],
        groupOrderUuid: groupUuid,
      };
    }
    if (parts[0] === 'group-order' && parts.length >= 2) {
      return { type: 'group-order', orderId: parts[1] };
    }
    if (parts[0] === 'feed') {
      return { type: 'feed' };
    }
    throw new Error(`Cannot parse Uber Eats URL: ${url}`);
  }

  static decodeStoreId(encodedId) {
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(encodedId)) {
      return encodedId;
    }
    try {
      const b64 = encodedId.replace(/-/g, '+').replace(/_/g, '/');
      const padded = b64 + '='.repeat((4 - b64.length % 4) % 4);
      const buf = Buffer.from(padded, 'base64');
      if (buf.length === 16) {
        const hex = buf.toString('hex');
        return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
      }
      const str = buf.toString('utf8');
      if (/^[0-9a-f-]{36}$/.test(str)) return str;
      return encodedId;
    } catch {
      return encodedId;
    }
  }

  async search(query) {
    log(`Searching: "${query}"...`);
    return this._api('/_p/api/getSearchSuggestionsV1', {
      userQuery: query, date: '', startTime: 0, endTime: 0,
    });
  }

  async updateLocationContext(lat, lng, streetAddress, city, state, postalCode) {
    this.latitude = lat;
    this.longitude = lng;
    if (streetAddress) this.streetAddress = streetAddress;
    if (city) this.city = city;
    if (state) this.state = state;
    if (postalCode) this.postalCode = postalCode;

    const locObj = {
      address: {
        address1: this.streetAddress,
        address2: `${this.city}, ${this.state}`,
        aptOrSuite: '',
        formattedAddress: `${this.streetAddress}, ${this.city}, ${this.state} ${this.postalCode}`,
      },
      latitude: this.latitude,
      longitude: this.longitude,
    };
    this.http.jar.set('uev2.loc', encodeURIComponent(JSON.stringify(locObj)), 'uber.com');
    log(`Updated uev2.loc to ${lat.toFixed(4)},${lng.toFixed(4)}`);

    try {
      await this._submitUDIMeta();
    } catch (e) {
      log(`UDI Meta re-submit: ${e.message} (non-critical)`);
    }
  }

  async upsertDeliveryLocation(address) {
    log('Setting Uber delivery location...');

    const lat = address.latitude || this.latitude;
    const lng = address.longitude || this.longitude;
    const street = address.address1 || this.streetAddress || '';
    const city = address.city || this.city || '';
    const state = address.state || this.state || '';
    const zip = address.postalCode || this.postalCode || '';

    const body = {
      latitude: lat,
      longitude: lng,
      address: `${street}, ${city}, ${state} ${zip}`.replace(/^, /, ''),
      sourceAddress: {
        coordinates: { latitude: lat, longitude: lng },
        addressLine1: street,
        city,
        state,
        postalCode: zip,
        country: 'US',
      },
    };

    try {
      const data = await this._api('/_p/api/setLocationDetailsWithAddressV1', body);
      log(`Delivery location set: ${data?.address?.eaterFormattedAddress || 'ok'}`);
      return data;
    } catch (e) {
      log(`setLocationDetails failed: ${e.message} — will set address on draft order`);
      return null;
    }
  }

  async createDraftOrder(storeUuid, items, paymentProfileUUID, storeLocation) {
    log(`Creating draft order: ${items.length} item(s)...`);

    const shoppingCartItems = items.map(item => ({
      uuid: item.uuid || item.menuItemUuid,
      shoppingCartItemUuid: uuidv4(),
      storeUuid,
      sectionUuid: item.sectionUuid || '',
      subsectionUuid: item.subsectionUuid || '',
      price: item.price,
      title: item.title,
      quantity: item.quantity || 1,
      customizations: item.customizations || {},
      imageURL: item.imageURL || '',
      specialInstructions: item.specialInstructions || '',
    }));

    const payload = {
      isMulticart: true,
      shoppingCartItems,
      useCredits: true,
      extraPaymentProfiles: [],
      promotionOptions: {
        autoApplyPromotionUUIDs: [],
        selectedPromotionInstanceUUIDs: [],
        skipApplyingPromotion: false,
      },
      deliveryTime: null,
      deliveryType: 'ASAP',
      groupOrderStoreUUID: '',
      spendingLimit: null,
      currencyCode: 'USD',
      addParticipantsIntended: false,
      interactionType: 'leave_at_door',
      paymentProfileUUID: paymentProfileUUID || '',
      billSplitOption: null,
      displayName: '',
      checkMultipleDraftOrdersCap: true,
      cartLockOptions: null,
      actionMeta: null,
      draftOrderPresentationContext: null,
      addOnOfferContext: null,
      storeLocation: storeLocation || { latitude: this.latitude, longitude: this.longitude },
      businessDetails: {},
    };

    const data = await this._api('/_p/api/createDraftOrderV2', payload);
    const order = data.draftOrder;
    log(`Draft order: ${order.uuid}`);
    return order;
  }

  async updateDraftOrder(draftOrderUUID, opts = {}) {
    log(`Updating draft ${(draftOrderUUID || 'null').slice(0, 12)}...`);

    const body = {
      draftOrderUUID,
      diningMode: 'DELIVERY',
      targetDeliveryTimeRange: { asap: true },
    };

    if (opts.paymentProfileUUID) {
      body.paymentProfileUUID = opts.paymentProfileUUID;
      body.paymentProfileSelectionSource = 'CLIENT_SYSTEM';
    }
    if (opts.deliveryType) body.deliveryType = opts.deliveryType;
    if (opts.address) {
      const lat = opts.address.latitude || this.latitude;
      const lng = opts.address.longitude || this.longitude;
      const addr1 = opts.address.address1 || this.streetAddress || '';
      const city = opts.address.city || this.city || '';
      const state = opts.address.state || this.state || '';
      const zip = opts.address.postalCode || this.postalCode || '';
      const formatted = addr1 + (city ? `, ${city}` : '') + (state ? `, ${state}` : '') + (zip ? ` ${zip}` : '');

      body.deliveryAddress = {
        latitude: lat,
        longitude: lng,
        address: {
          address1: addr1,
          address2: opts.address.address2 || '',
          aptOrSuite: opts.address.aptOrSuite || '',
          eaterFormattedAddress: formatted,
          title: opts.address.title || addr1,
          subtitle: opts.address.subtitle || `${city}, ${state}`,
          uuid: '',
        },
        reference: `${lat},${lng}`,
        referenceType: 'uber',
        type: 'uber',
        source: 'manual_auto_complete',
        addressComponents: {
          countryCode: 'US',
          firstLevelSubdivisionCode: state,
          city,
          postalCode: zip,
        },
      };
    }

    return this._api('/_p/api/updateDraftOrderV2', body);
  }

  async getCheckoutPresentation(draftOrderUUID, payloadTypes) {
    const types = payloadTypes || ['paymentProfilesEligibility'];
    return this._api('/_p/api/getCheckoutPresentationV1', {
      payloadTypes: types,
      draftOrderUUID,
    });
  }

  async getFullCheckoutPresentation(draftOrderUUID) {
    return this._api('/_p/api/getCheckoutPresentationV1', {
      payloadTypes: [
        'subtotal', 'fulfillmentPromotionInfo', 'deliveryOptInInfo', 'eta',
        'fareBreakdown', 'upfrontTipping', 'basketSizeTracker', 'total',
        'cartItems', 'promotion', 'disclaimers', 'orderConfirmations',
        'passBanner', 'taxProfiles', 'addressNudge', 'basketSize',
        'complements', 'messageBanner', 'merchantMembership', 'giftInfo',
        'restrictedItems', 'timeWindowPicker', 'locationInfo',
        'paymentProfilesEligibility', 'upsellCatalogSections',
        'subTotalFareBreakdown', 'canonicalProductStorePickerPayload',
        'storeSwitcherActionableBannerPayload',
        'promoAndMembershipSavingBannerPayloadCheckout',
        'promoAndMembershipSavingBannerPayload', 'venueSectionPicker',
        'paymentBarPayload', 'allDetailsHeader', 'allDetailsActions',
        'autonomousDeliveryMessage', 'earningsOnThisOrderPayload',
        'requestUtensilPayload', 'subsRenewalBanner', 'splitPaymentMessageBanner',
      ],
      draftOrderUUID,
      isGroupOrder: false,
      clientFeaturesData: {
        paymentSelectionContext: {
          value: JSON.stringify({
            deviceContext: { thirdPartyApplications: ['apple_pay'] },
          }),
        },
      },
      webGiftingPersonalizationEnabled: false,
    });
  }

  async getDraftOrder(draftOrderUUID) {
    return this._api('/_p/api/getDraftOrderByUuidV2', { draftOrderUUID });
  }

  async joinGroupOrder(draftOrderUUID) {
    log(`Joining group order ${(draftOrderUUID || 'null').slice(0, 12)}...`);
    return this._nativeApi('/rt/eats/v2/eaters/add-member-draft-order', {
      request: {
        eaterUUID: this.userUuid || '',
        draftOrderUUID,
        paymentInfo: { useCredits: true },
        promotionOptions: { skipApplyingPromotion: false },
      },
    });
  }

  async leaveGroupOrder(draftOrderUUID) {
    log(`Leaving group order ${(draftOrderUUID || 'null').slice(0, 12)}...`);
    try {
      await this._nativeApi('/rt/eats/v2/eaters/remove-member-draft-order', {
        request: {
          eaterUUID: this.userUuid || '',
          draftOrderUUID,
        },
      });
    } catch (e) {
      log(`Leave group order: ${e.message.slice(0, 200)} (non-fatal)`);
    }
  }

  async scrapeGroupOrder(groupLink) {
    const uuidMatch = groupLink.match(/group-orders?\/([0-9a-f-]{36})/i)
      || groupLink.match(/\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
    if (!uuidMatch) throw new Error(`Cannot extract group UUID from: ${groupLink}`);
    const groupUUID = uuidMatch[1];
    log(`scrapeGroupOrder: groupUUID=${groupUUID}`);

    const joinUrl = `${ORCHID_BASE}/group-orders/${groupUUID}/join`;
    log(`Fetching ${joinUrl}...`);
    const pageRes = await this.http.request(joinUrl, {
      method: 'GET',
      headers: {
        'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'accept-language': 'en-US,en;q=0.9',
        'user-agent': this._ua(),
        'sec-fetch-site': 'none',
        'sec-fetch-mode': 'navigate',
        'sec-fetch-dest': 'document',
      },
    });
    const html = typeof pageRes.data === 'string' ? pageRes.data : (pageRes.raw || '').toString();
    if (pageRes.status !== 200 || html.length < 1000) {
      log(`Group join FAILED: status=${pageRes.status} body=${html.slice(0, 500)}`);
      throw new Error(`Group join page returned ${pageRes.status} (${html.length} bytes)`);
    }

    if (this._gitref === 'x') this._extractGitRef(html);

    const decoded = html
      .replace(/\\u0022/g, '"')
      .replace(/\\u002F/g, '/')
      .replace(/\\u0027/g, "'");

    const metaQueryIdx = decoded.indexOf('"getJoinGroupOrderMetaV1"');
    let metaData = null;

    if (metaQueryIdx > -1) {
      const before = decoded.slice(Math.max(0, metaQueryIdx - 5000), metaQueryIdx);
      const dataFieldIdx = before.lastIndexOf('"data":');
      if (dataFieldIdx > -1) {
        const absDataStart = metaQueryIdx - (before.length - dataFieldIdx) + 7;
        let braceCount = 0, objStart = -1, objEnd = -1;
        for (let i = absDataStart; i < decoded.length && i < absDataStart + 10000; i++) {
          if (decoded[i] === '{') { if (objStart === -1) objStart = i; braceCount++; }
          if (decoded[i] === '}') { braceCount--; if (braceCount === 0) { objEnd = i + 1; break; } }
        }
        if (objStart > -1 && objEnd > -1) {
          try {
            metaData = JSON.parse(decoded.slice(objStart, objEnd));
          } catch {}
        }
      }
    }

    let storeTitle = '';
    let storeSlug = '';
    let storeCity = '';
    let storeHeroImage = '';
    let storeLat = 0;
    let storeLng = 0;
    let storeFullAddress = '';
    let storeRegion = '';
    let storePostalCode = '';

    if (metaData?.storeUUID) {
      const storeUuidStr = `"uuid":"${metaData.storeUUID}"`;
      const storeIdx = decoded.indexOf(storeUuidStr, metaQueryIdx);
      if (storeIdx > -1) {
        const storeBefore = decoded.slice(Math.max(0, storeIdx - 500), storeIdx);
        const titleMatch = storeBefore.match(/"title"\s*:\s*"([^"]+)"/);
        if (titleMatch) storeTitle = titleMatch[1];

        const storeAfter = decoded.slice(storeIdx, storeIdx + 3000);
        const slugMatch = storeAfter.match(/"slug"\s*:\s*"([^"]+)"/);
        const cityMatch = storeAfter.match(/"citySlug"\s*:\s*"([^"]+)"/);
        const imgMatch = storeAfter.match(/"url"\s*:\s*"(https:\/\/tb-static\.uber\.com[^"]+)"/);
        if (slugMatch) storeSlug = slugMatch[1];
        if (cityMatch) storeCity = cityMatch[1];
        if (imgMatch) storeHeroImage = imgMatch[1];

        const latMatch = storeAfter.match(/"latitude"\s*:\s*([\d.-]+)/);
        const lngMatch = storeAfter.match(/"longitude"\s*:\s*([\d.-]+)/);
        if (latMatch) storeLat = parseFloat(latMatch[1]);
        if (lngMatch) storeLng = parseFloat(lngMatch[1]);

        const fullAddrMatch = storeAfter.match(/"address"\s*:\s*"([^"]+)"/);
        const regionMatch = storeAfter.match(/"region"\s*:\s*"([^"]+)"/);
        const postalMatch = storeAfter.match(/"postalCode"\s*:\s*"([^"]+)"/);
        const cityNameMatch = storeAfter.match(/"city"\s*:\s*"([^"]+)"/);
        if (fullAddrMatch) storeFullAddress = fullAddrMatch[1];
        if (regionMatch) storeRegion = regionMatch[1];
        if (postalMatch) storePostalCode = postalMatch[1];
        if (cityNameMatch && !storeCity) storeCity = cityNameMatch[1];
      }
    }

    let addressText = '';
    let creatorName = '';
    if (metaData?.joinGroupOrderPresentationData?.items) {
      const addrItem = metaData.joinGroupOrderPresentationData.items.find(i => i.icon === 'LOCATION_MARKER');
      if (addrItem) addressText = addrItem.title.replace(/^Deliver to\s*/i, '');

      const moneyItem = metaData.joinGroupOrderPresentationData.items.find(i => i.icon === 'MONEY');
      if (moneyItem) {
        const nameMatch = moneyItem.title.match(/^(\S+)\s+is paying/);
        if (nameMatch) creatorName = nameMatch[1];
      }
    }

    const storeUuid = metaData?.storeUUID || (decoded.match(/"storeUUID"\s*:\s*"([0-9a-f-]{36})"/i) || [])[1] || '';
    if (!storeUuid) throw new Error('Could not extract storeUUID from group order page');

    const storeName = storeTitle || storeUuid.slice(0, 8);
    return {
      groupId: groupUUID,
      storeUuid,
      storeName,
      storeSlug,
      storeCity,
      storeHeroImage,
      address: addressText ? { address1: addressText } : null,
      latitude: storeLat,
      longitude: storeLng,
      fullAddress: storeFullAddress,
      region: storeRegion,
      postalCode: storePostalCode,
      creator: creatorName,
      billSplit: metaData?.billSplitOption || '',
      isRepeat: metaData?.isRepeatOrder || false,
      displayName: storeName,
      subtitle: metaData?.joinGroupOrderPresentationData?.subtitle || '',
      ssrMenuItems: [],
    };
  }

  async getPaymentProfiles() {
    log('Fetching payment profiles from payments-orchid...');
    const ctx = encodeURIComponent(JSON.stringify({
      latitude: this.latitude, longitude: this.longitude,
    }));
    const url = `${PAYMENTS_ORCHID_BASE}/_api/payment-profiles?ctx=${ctx}&key=${PAYMENTS_ORCHID_KEY}&noCache=${Date.now()}`;
    const res = await this.http.request(url, {
      method: 'GET',
      headers: this._paymentsHeaders({ 'accept': 'application/json', 'content-type': 'application/json' }),
    });
    const profiles = res.data?.availablePaymentProfiles || [];
    return { availablePaymentProfiles: profiles };
  }

  async addCardDirect(card) {
    const { number, expMM, expYY, cvv, zip } = card;
    const bin = number.slice(0, 6);
    const last4 = number.slice(-4);

    const configHelperUrl = `${PAYMENTS_ORCHID_BASE}/config-helper?key=${PAYMENTS_ORCHID_KEY}&postOrigin=${encodeURIComponent(ORCHID_BASE)}`;
    await this.http.request(configHelperUrl, {
      method: 'GET',
      headers: {
        'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'user-agent': this._ua(),
        'accept-language': 'en-US,en;q=0.9',
        'sec-fetch-site': 'same-site',
        'sec-fetch-mode': 'navigate',
        'sec-fetch-dest': 'iframe',
        'referer': `${ORCHID_BASE}/`,
      },
    });

    const uberToken = buildUberToken({ number, expMM, expYY, cvv, zip });
    const btToken = buildBraintreeToken({ number, expMM, expYY, cvv });

    const tokenPayload = {
      body: {
        tokenType: 'bank_card',
        tokenData: {
          useCase: 'personal',
          cardBin: bin,
          cardLast4: last4,
          cardio: false,
          billingCountryIso2: 'US',
          userInputCountryIso2: 'US',
          billingZip: zip,
          uber: uberToken,
          braintree: btToken,
        },
      },
      headers: {},
      params: {},
    };

    const rpcName = this.http.jar.has('sid') ? 'paymentProfileCreate' : 'guestPaymentProfileCreate';
    const url = `${PAYMENTS_ORCHID_BASE}/api/${rpcName}?localeCode=en&key=${PAYMENTS_ORCHID_KEY}`;
    const res = await this.http.request(url, {
      method: 'POST',
      headers: {
        'accept': '*/*',
        'x-csrf-token': 'x',
        'content-type': 'application/json',
        'origin': PAYMENTS_ORCHID_BASE,
        'referer': configHelperUrl,
        'sec-fetch-site': 'same-origin',
        'sec-fetch-mode': 'cors',
        'sec-fetch-dest': 'empty',
        'user-agent': this._ua(),
        'accept-language': 'en-US,en;q=0.9',
      },
      body: JSON.stringify(tokenPayload),
    });

    const pp = res.data?.data;
    return pp?.uuid || pp?.paymentProfileUUID || pp?.id || null;
  }

  _findCardProfile(profiles) {
    return profiles.find(p =>
      p.tokenType === 'braintree' && p.status === 'active' && !p.isExpired
    ) || profiles.find(p =>
      p.status === 'active' && p.tokenType !== 'apple_pay_display'
    ) || null;
  }

  async modularCheckout(checkoutSessionUUID, paymentProfileUUID, amountE5, currencyCode = 'USD') {
    const params = new URLSearchParams({
      checkoutSessionUUID,
      ctx: JSON.stringify({ latitude: this.latitude, longitude: this.longitude }),
      isPost: 'true',
      key: PAYMENTS_ORCHID_KEY,
      localeCode: 'en-US',
      postOrigin: ORCHID_BASE,
      useCaseKey: USE_CASE_KEY,
    });

    const formBody = new URLSearchParams({
      estimatedPaymentPlan: JSON.stringify({
        defaultPaymentProfile: {
          paymentProfileUUID,
          currencyAmount: { amountE5, currencyCode },
          priceStatus: 'FINAL',
        },
        useCredits: true,
      }),
      isFirstCheckout: 'true',
    }).toString();

    return this.http.request(`${PAYMENTS_ORCHID_BASE}/modular-checkout?${params.toString()}`, {
      method: 'POST',
      headers: this._paymentsHeaders({
        'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'content-type': 'application/x-www-form-urlencoded',
        'sec-fetch-mode': 'navigate',
        'sec-fetch-dest': 'iframe',
      }),
      body: formBody,
    });
  }

  async modularCheckoutActions(checkoutSessionUUID, paymentProfileUUID, amountE5, currencyCode = 'USD') {
    const params = new URLSearchParams({
      checkoutSessionUUID,
      ctx: JSON.stringify({ latitude: this.latitude, longitude: this.longitude }),
      isPost: 'true',
      key: PAYMENTS_ORCHID_KEY,
      localeCode: 'en-US',
      postOrigin: ORCHID_BASE,
      useCaseKey: USE_CASE_KEY,
    });

    const formBody = new URLSearchParams({
      estimatedPaymentPlan: JSON.stringify({
        defaultPaymentProfile: {
          paymentProfileUUID,
          currencyAmount: { amountE5, currencyCode },
          priceStatus: 'FINAL',
        },
        useCredits: true,
      }),
      paymentProfile: JSON.stringify({
        paymentProfileUUID,
        tokenType: 'braintree',
      }),
      isFirstCheckout: 'true',
    }).toString();

    return this.http.request(`${PAYMENTS_ORCHID_BASE}/modular-checkout/actions?${params.toString()}`, {
      method: 'POST',
      headers: this._paymentsHeaders({
        'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'content-type': 'application/x-www-form-urlencoded',
        'sec-fetch-mode': 'navigate',
        'sec-fetch-dest': 'iframe',
      }),
      body: formBody,
    });
  }

  async preCheckoutActions(checkoutSessionUUID, paymentProfileUUID, amountE5, currencyCode = 'USD') {
    const ctx = encodeURIComponent(JSON.stringify({
      latitude: this.latitude, longitude: this.longitude,
    }));
    const url = `${PAYMENTS_ORCHID_BASE}/api/getPreCheckoutActions?key=${PAYMENTS_ORCHID_KEY}&ctx=${ctx}&localeCode=en`;
    const res = await this.http.request(url, {
      method: 'POST',
      headers: this._paymentsHeaders({
        'x-csrf-token': 'x',
        'content-type': 'application/json',
        'origin': PAYMENTS_ORCHID_BASE,
        'referer': `${PAYMENTS_ORCHID_BASE}/modular-checkout`,
        'sec-fetch-site': 'same-origin',
      }),
      body: JSON.stringify({
        checkoutSessionUUID,
        useCaseKey: USE_CASE_KEY,
        estimatedPaymentPlan: {
          defaultPaymentProfile: {
            paymentProfileUUID,
            currencyAmount: { amountE5, currencyCode },
            priceStatus: 'FINAL',
          },
          useCredits: true,
        },
        orderContext: {
          base: {
            businessLocation: {
              type: 'location',
              location: { regionID: 41, countryISO2: 'US' },
            },
          },
        },
        isFirstCheckout: true,
      }),
    });
    return res.data;
  }

  async _getBraintreeDeviceData() {
    const syntheticCorrelation = crypto.randomBytes(16).toString('hex');
    const syntheticSession = uuidv4();
    return JSON.stringify({
      correlation_id: syntheticCorrelation,
      device_session_id: syntheticSession,
    });
  }

  async checkoutOrder(draftOrderUUID, opts = {}) {
    const totalFare = opts.totalFare || 0;
    const ppUUID = opts.paymentProfileUUID || '';
    const tokenType = opts.tokenType || 'braintree';

    if (!this._cachedDeviceData) {
      this._cachedDeviceData = await this._getBraintreeDeviceData();
    }
    const deviceData = this._cachedDeviceData;
    const ccCookie = this.http.jar.get('_cc') || '';

    const extraParams = {
      timezone: this._guessTimezone(),
      trackingCode: opts.trackingCode || '',
      storeUuid: opts.storeUuid || '',
      cityName: opts.cityName || '',
      paymentIntent: 'personal',
      isTealiumEnabled: false,
      paymentProfileTokenType: tokenType,
      paymentProfileUuid: ppUUID,
      isNeutralZoneEnabled: true,
      isScheduledOrder: false,
      isBillSplitOrder: false,
      isDraftOrderParticipant: !!opts.isGroupOrder,
      isEditScheduledOrder: false,
      isCatering: false,
      orderTotalFare: totalFare,
      orderCurrency: 'USD',
      verticalLabel: 'RESTAURANT',
      cookieConsent: false,
      checkoutType: 'drafting',
      isAddOnOrder: false,
      isMatchbox: false,
      dataPrivacyConsent: {
        isThirdPartyAdTargetingOptOut: null,
        isAttributionAnalysisOptOut: null,
      },
      promotionUuid: '',
      fareBreakdownCharges: opts.fareBreakdownCharges || [],
      cartItems: opts.cartItems || [],
      cartItemsCount: opts.cartItemsCount || 0,
      isGiftingOrder: false,
      deviceLatitude: this.latitude,
      deviceLongitude: this.longitude,
      deviceLocationAccuracy: 10.0,
      deviceLocationTimestamp: Math.floor(Date.now() / 1000),
      clientPlatform: 'web',
      deviceSessionId: ccCookie,
    };

    const body = {
      draftOrderUUID,
      storeInstructions: opts.storeInstructions || '',
      isSingleUseItemsIncluded: false,
      extraPaymentData: deviceData,
      deviceData,
      shareCPFWithRestaurant: false,
      extraParams,
      currentEaterConsent: null,
      newEaterConsented: false,
      isGroupOrder: !!opts.isGroupOrder,
      bypassAuthDeclineForTrustedUser: false,
      skipOrderRequestedEvent: false,
    };

    if (opts.checkoutSessionUUID) {
      body.checkoutActionResultParams = {
        value: JSON.stringify({
          checkoutSessionUUID: opts.checkoutSessionUUID,
          useCaseKey: USE_CASE_KEY,
          actionResults: opts.checkoutActionResults || [],
          estimatedPaymentPlan: {
            defaultPaymentProfile: {
              paymentProfileUUID: ppUUID,
              currencyAmount: { amountE5: totalFare, currencyCode: 'USD' },
            },
            useCredits: true,
          },
        }),
      };
    }

    return this._api('/_p/api/checkoutOrdersByDraftOrdersV1', body);
  }

  async getActiveOrders() {
    return this._api('/_p/api/getActiveOrdersV1', {});
  }

  async getCarts() {
    return this._api('/_p/api/getCartsViewForEaterUuidV1', {});
  }

  async parseStoreLink(url) {
    const parsed = UberEats.parseStoreUrl(url);
    let storeUuid;
    let groupOrderUuid = null;

    if (parsed.type === 'store' || parsed.type === 'group-store') {
      storeUuid = UberEats.decodeStoreId(parsed.storeId);
      groupOrderUuid = parsed.groupOrderUuid || null;
    } else if (parsed.type === 'group-order') {
      storeUuid = UberEats.decodeStoreId(parsed.orderId);
      groupOrderUuid = parsed.orderId;
    } else {
      throw new Error(`Unsupported URL type: ${parsed.type}`);
    }

    const store = await this.getStore(storeUuid);
    const items = UberEats.extractMenuItems(store);
    return { store, items, storeUuid, groupOrderUuid };
  }
}

module.exports = { UberEats };