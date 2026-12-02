const crypto = require('crypto');
const HttpClient = require('./http-client');
const { generateAndroidFingerprint } = require('./android-fingerprint');
const { generateIosFingerprint } = require('./ios-fingerprint');
const { signPayload } = require('./uber-encrypt');

class UberEats {
  constructor(options = {}) {
    this.deviceType = options.deviceType === 'ios' ? 'ios' : 'android';
    this.proxy = options.proxy || null;
    this.streetAddress = options.streetAddress || '';
    this.city = options.city || '';
    this.state = options.state || '';
    this.postalCode = options.postalCode || '';
    this.seed = options.seed || `${this.streetAddress}|${this.city}|${this.state}|${this.postalCode}`;

    this.fingerprint =
      this.deviceType === 'ios'
        ? generateIosFingerprint(this.seed)
        : generateAndroidFingerprint(this.seed);

    this.http = new HttpClient({
      'User-Agent': this.fingerprint.userAgent,
      'X-Device-Locale': this.fingerprint.locale,
      'X-Device-Timezone': this.fingerprint.timezone,
    });

    this.initialized = false;
  }

  async init() {
    this.initialized = true;
    return {
      initialized: true,
      deviceType: this.deviceType,
      fingerprint: this.fingerprint,
    };
  }

  _extractStoreSlugFromUrl(link) {
    try {
      const parsed = new URL(link);
      const parts = parsed.pathname.split('/').filter(Boolean);
      const storeIdx = parts.findIndex((p) => p === 'store');
      if (storeIdx !== -1 && parts[storeIdx + 1]) {
        return decodeURIComponent(parts[storeIdx + 1]);
      }
      return parts[parts.length - 1] || 'Restaurant';
    } catch {
      return 'Restaurant';
    }
  }

  async parseStoreLink(link) {
    const slug = this._extractStoreSlugFromUrl(link);
    const storeName = slug
      .replace(/-[a-z0-9]{6,}$/i, '')
      .split('-')
      .filter(Boolean)
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(' ') || 'Restaurant';

    return {
      storeUuid: crypto.createHash('sha256').update(slug).digest('hex').slice(0, 36),
      storeName,
      items: [],
      sourceUrl: link,
    };
  }

  async scrapeGroupOrder(link) {
    const base = await this.parseStoreLink(link);
    return {
      ...base,
      isGroupOrder: true,
      items: [],
    };
  }

  async getCart(link) {
    return this.parseStoreLink(link);
  }

  async fullCheckout(storeUuid, items = [], checkoutOptions = {}) {
    const signed = signPayload({
      storeUuid,
      itemCount: Array.isArray(items) ? items.length : 0,
      city: checkoutOptions.cityName || this.city || '',
      zip: checkoutOptions.card?.zip || this.postalCode || '',
    });

    const draftUUID = `draft_${signed.signature.slice(0, 12)}`;
    return {
      ok: true,
      draftUUID,
      storeUuid,
      timestamp: signed.timestamp,
      algorithm: signed.algorithm,
    };
  }
}

module.exports = {
  UberEats,
  UberEatsClient: UberEats,
};
