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
    this.seed =
      options.seed ||
      `${this.streetAddress}|${this.city}|${this.state}|${this.postalCode}`;

    this.fingerprint =
      this.deviceType === 'ios'
        ? generateIosFingerprint(this.seed)
        : generateAndroidFingerprint(this.seed);

    this.http = new HttpClient(
      {
        'User-Agent': this.fingerprint.userAgent,
        'X-Device-Locale': this.fingerprint.locale,
        'X-Device-Timezone': this.fingerprint.timezone,
      },
      this.proxy
    );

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

  _extractItemsFromPayload(payload, depth = 0) {
    if (!payload || depth > 6) return [];
    const found = [];

    if (Array.isArray(payload)) {
      for (const entry of payload) {
        if (entry && typeof entry === 'object') {
          const title =
            entry.title || entry.name || entry.itemTitle || entry.productName;
          const rawPrice =
            entry.price ??
            entry.unitPrice ??
            entry.totalPrice ??
            entry.amount ??
            entry.priceCents;
          const qty = Number(entry.quantity ?? entry.qty ?? 1) || 1;
          if (typeof title === 'string' && title.trim() && rawPrice !== undefined) {
            found.push({
              title: title.trim(),
              quantity: qty > 0 ? qty : 1,
              price: rawPrice,
              modSummary: '',
            });
          } else {
            found.push(...this._extractItemsFromPayload(entry, depth + 1));
          }
        }
      }
      return found;
    }

    if (typeof payload === 'object') {
      for (const val of Object.values(payload)) {
        if (val && typeof val === 'object') {
          found.push(...this._extractItemsFromPayload(val, depth + 1));
        }
      }
    }
    return found;
  }

  _parseHtmlOrJson(rawText, fallbackStoreName, link) {
    const items = [];
    let storeName = fallbackStoreName;
    let deliveryAddress = '';

    if (!rawText) {
      return {
        storeUuid: '',
        storeName,
        deliveryAddress,
        items: [],
        sourceUrl: link,
      };
    }

    let parsedJson = null;
    try {
      parsedJson = JSON.parse(rawText);
    } catch (_) {
      parsedJson = null;
    }

    if (parsedJson) {
      items.push(...this._extractItemsFromPayload(parsedJson));
      storeName =
        parsedJson.storeName ||
        parsedJson.store?.title ||
        parsedJson.store?.name ||
        storeName;
      deliveryAddress =
        parsedJson.address?.address1 || parsedJson.deliveryAddress || '';
    } else {
      const titleMatch = rawText.match(/<title[^>]*>([^<]+)<\/title>/i);
      if (titleMatch && titleMatch[1]) {
        storeName =
          titleMatch[1].replace(/\s*[-|–]\s*Uber Eats.*$/i, '').trim() ||
          storeName;
      }

      const scriptMatches = [
        ...rawText.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi),
      ];
      for (const m of scriptMatches) {
        const content = (m[1] || '').trim();
        if (!content) continue;
        const jsonStart = content.indexOf('{');
        const jsonEnd = content.lastIndexOf('}');
        if (jsonStart !== -1 && jsonEnd > jsonStart) {
          try {
            const obj = JSON.parse(content.slice(jsonStart, jsonEnd + 1));
            items.push(...this._extractItemsFromPayload(obj));
            if (!deliveryAddress) {
              deliveryAddress =
                obj?.address?.address1 || obj?.deliveryAddress || '';
            }
          } catch (_) {}
        }
      }
    }

    const seen = new Set();
    const deduped = items.filter((it) => {
      const key = `${it.title}|${it.quantity}|${it.price}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    const slug = this._extractStoreSlugFromUrl(link);
    return {
      storeUuid: crypto.createHash('sha256').update(slug).digest('hex').slice(0, 36),
      storeName,
      deliveryAddress,
      items: deduped,
      sourceUrl: link,
    };
  }

  async parseStoreLink(link) {
    const slug = this._extractStoreSlugFromUrl(link);
    const fallbackName =
      slug
        .replace(/-[a-z0-9]{6,}$/i, '')
        .split('-')
        .filter(Boolean)
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
        .join(' ') || 'Restaurant';

    try {
      const res = await this.http.get(link, {
        headers: {
          Accept:
            'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
        },
      });
      return this._parseHtmlOrJson(res.text, fallbackName, link);
    } catch (_) {
      return {
        storeUuid: crypto.createHash('sha256').update(slug).digest('hex').slice(0, 36),
        storeName: fallbackName,
        deliveryAddress: '',
        items: [],
        sourceUrl: link,
      };
    }
  }

  async scrapeGroupOrder(link) {
    const base = await this.parseStoreLink(link);
    return {
      ...base,
      isGroupOrder: true,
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
