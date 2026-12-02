const crypto = require('crypto');

class CookieJar {
  constructor() {
    this.cookies = new Map();
    this.size = 0;
  }

  _key(name, domain = 'uber.com') {
    return `${String(domain).replace(/^\./, '')}::${name}`;
  }

  get(name) {
    for (const [, cookie] of this.cookies.entries()) {
      if (cookie.name === name) return cookie.value;
    }
    return '';
  }

  has(name) {
    return Boolean(this.get(name));
  }

  set(name, value, domain = 'uber.com') {
    const cleanDomain = String(domain || 'uber.com').replace(/^\./, '');
    this.cookies.set(this._key(name, cleanDomain), {
      name,
      value: String(value),
      domain: cleanDomain,
    });
    this.size = this.cookies.size;
  }

  setFromHeaders(setCookieHeader, fallbackDomain = 'uber.com') {
    if (!setCookieHeader) return;
    const rawList = Array.isArray(setCookieHeader) ? setCookieHeader : [String(setCookieHeader)];
    for (const entry of rawList) {
      const firstPart = String(entry).split(';')[0] || '';
      const eqIdx = firstPart.indexOf('=');
      if (eqIdx <= 0) continue;
      const name = firstPart.slice(0, eqIdx).trim();
      const value = firstPart.slice(eqIdx + 1).trim();
      const domainMatch = String(entry).match(/domain=([^;]+)/i);
      const domain = domainMatch ? domainMatch[1].trim() : fallbackDomain;
      if (name) {
        this.set(name, value, domain);
      }
    }
  }

  headerFor(targetUrl) {
    let host = 'uber.com';
    try {
      host = new URL(targetUrl).hostname.toLowerCase();
    } catch {}

    const isPaymentsHost = host.includes('payments-orchid.uber.com');
    const parts = [];

    for (const [, cookie] of this.cookies.entries()) {
      const cDomain = cookie.domain.toLowerCase();
      const domainMatches =
        host === cDomain ||
        host.endsWith(`.${cDomain}`) ||
        cDomain.endsWith(`.${host}`) ||
        cDomain.includes('uber.com');

      if (!domainMatches) continue;

      // Avoid leaking session/auth cookies onto payments-orchid host unless needed
      if (isPaymentsHost && (cookie.name === 'sid' || cookie.name === 'csid' || cookie.name === 'smeta')) {
        continue;
      }

      parts.push(`${cookie.name}=${cookie.value}`);
    }

    return parts.join('; ');
  }
}

class HttpClient {
  constructor(opts = {}) {
    this.proxy = opts.proxy || null;
    this.userAgent = opts.userAgent || '';
    this._deviceProfile = opts.deviceProfile || 'android';
    this._tlsOverride = opts.tlsOverride || null;
    this.jar = new CookieJar();
    this.sessionId = crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex');
  }

  async destroySession() {
    this.sessionId = crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex');
  }

  async request(url, opts = {}) {
    const method = opts.method || 'GET';
    const headers = Object.assign({}, opts.headers || {});

    const hasCookieHeader = Object.keys(headers).some((k) => k.toLowerCase() === 'cookie');
    const cookieStr = this.jar.headerFor(url);
    if (cookieStr && !hasCookieHeader) {
      headers['cookie'] = cookieStr;
    }

    const fetchOpts = {
      method,
      headers,
      redirect: 'follow',
    };

    if (method !== 'GET' && method !== 'HEAD' && opts.body !== undefined) {
      fetchOpts.body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
    }

    const resp = await fetch(url, fetchOpts);
    const raw = await resp.text();

    const respHeaders = {};
    resp.headers.forEach((value, key) => {
      respHeaders[key.toLowerCase()] = value;
    });

    if (typeof resp.headers.getSetCookie === 'function') {
      this.jar.setFromHeaders(resp.headers.getSetCookie(), 'uber.com');
    } else if (respHeaders['set-cookie']) {
      this.jar.setFromHeaders(respHeaders['set-cookie'], 'uber.com');
    }

    let data = raw;
    try {
      data = JSON.parse(raw);
    } catch {}

    return {
      status: resp.status,
      data,
      raw,
      headers: respHeaders,
    };
  }
}

module.exports = { HttpClient, CookieJar };