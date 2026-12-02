const https = require('https');
const http = require('http');
const { URL } = require('url');

class HttpClient {
  constructor(defaultHeaders = {}) {
    this.defaultHeaders = {
      Accept: 'application/json, text/plain, */*',
      ...defaultHeaders,
    };
  }

  request(targetUrl, options = {}) {
    const method = (options.method || 'GET').toUpperCase();
    const headers = {
      ...this.defaultHeaders,
      ...(options.headers || {}),
    };

    return new Promise((resolve, reject) => {
      let parsedUrl;
      try {
        parsedUrl = new URL(targetUrl);
      } catch (err) {
        return reject(new Error(`Invalid URL: ${targetUrl}`));
      }

      const transport = parsedUrl.protocol === 'https:' ? https : http;
      const bodyData =
        options.body !== undefined && options.body !== null
          ? typeof options.body === 'string'
            ? options.body
            : JSON.stringify(options.body)
          : null;

      if (bodyData && !headers['Content-Type'] && !headers['content-type']) {
        headers['Content-Type'] = 'application/json';
      }
      if (bodyData && !headers['Content-Length'] && !headers['content-length']) {
        headers['Content-Length'] = Buffer.byteLength(bodyData);
      }

      const req = transport.request(
        parsedUrl,
        {
          method,
          headers,
          timeout: options.timeout || 15000,
        },
        (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => {
            const rawText = Buffer.concat(chunks).toString('utf8');
            let parsedJson = null;
            try {
              parsedJson = rawText ? JSON.parse(rawText) : null;
            } catch (_) {
              parsedJson = null;
            }
            resolve({
              status: res.statusCode,
              ok: res.statusCode >= 200 && res.statusCode < 300,
              headers: res.headers,
              text: rawText,
              data: parsedJson,
            });
          });
        }
      );

      req.on('timeout', () => {
        req.destroy(new Error(`Request timed out for ${targetUrl}`));
      });
      req.on('error', (err) => reject(err));

      if (bodyData) {
        req.write(bodyData);
      }
      req.end();
    });
  }

  get(targetUrl, options = {}) {
    return this.request(targetUrl, { ...options, method: 'GET' });
  }

  post(targetUrl, body, options = {}) {
    return this.request(targetUrl, { ...options, method: 'POST', body });
  }
}

module.exports = HttpClient;
