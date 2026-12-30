'use strict';
const https = require('https');
const zlib = require('zlib');
const { URL } = require('url');
const { getToken } = require('./secrets');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class ScreepsError extends Error {
  constructor(message, status, body) {
    super(message);
    this.name = 'ScreepsError';
    this.status = status;
    this.body = body;
  }
}

class ScreepsClient {
  constructor(cfg, opts = {}) {
    this.cfg = cfg;
    this.api = cfg.api;
    this.verbose = !!opts.verbose;
    this.lastRequestAt = 0;
    this.requestCount = 0;
  }

  async _throttle() {
    const min = this.api.minIntervalMs || 0;
    const wait = this.lastRequestAt + min - Date.now();
    if (wait > 0) await sleep(wait);
    this.lastRequestAt = Date.now();
  }

  _rawRequest(method, url, headers, body) {
    return new Promise((resolve, reject) => {
      const u = new URL(url);
      const req = https.request({
        method,
        hostname: u.hostname,
        port: u.port || 443,
        path: u.pathname + u.search,
        headers
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          let buf = Buffer.concat(chunks);
          const enc = String(res.headers['content-encoding'] || '').toLowerCase();
          try {
            if (enc === 'gzip') buf = zlib.gunzipSync(buf);
            else if (enc === 'deflate') buf = zlib.inflateSync(buf);
            else if (enc === 'br') buf = zlib.brotliDecompressSync(buf);
          } catch (e) { /* leave raw */ }
          resolve({ status: res.statusCode, headers: res.headers, body: buf });
        });
      });
      req.setTimeout(this.api.timeoutMs || 25000, () => {
        req.destroy(new Error('request timeout'));
      });
      req.on('error', reject);
      if (body) req.write(body);
      req.end();
    });
  }

  async request(method, path, body, opts = {}) {
    const base = opts.season ? this.api.seasonBaseUrl : this.api.baseUrl;
    const url = /^https?:\/\//.test(path) ? path : base + path;
    const token = getToken();
    const headers = {
      'X-Token': token,
      'X-Username': token,
      'Accept': 'application/json',
      'Accept-Encoding': 'gzip, deflate',
      'User-Agent': 'screeps-screeps-autopilot/1.0'
    };
    let payload;
    if (body !== undefined && body !== null) {
      if (opts.form) {
        payload = new URLSearchParams(body).toString();
        headers['Content-Type'] = 'application/x-www-form-urlencoded';
      } else {
        payload = JSON.stringify(body);
        headers['Content-Type'] = 'application/json';
      }
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    const retries = opts.retries !== undefined ? opts.retries : (this.api.retries || 0);
    let lastErr;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        await this._throttle();
        this.requestCount++;
        const res = await this._rawRequest(method, url, headers, payload);
        if (this.verbose) console.error(`[http] ${method} ${url.replace(/\?.*/, '')} -> ${res.status}`);
        let data;
        const text = res.body.toString('utf8');
        try { data = JSON.parse(text); } catch (e) { data = text; }
        if (res.status === 429 || res.status >= 500) {
          lastErr = new ScreepsError(`HTTP ${res.status} for ${path}`, res.status, data);
          if (attempt < retries) { await sleep((this.api.retryDelayMs || 500) * (attempt + 1)); continue; }
          throw lastErr;
        }
        if (res.status >= 400) {
          throw new ScreepsError(`HTTP ${res.status} for ${path}: ${typeof data === 'string' ? data : JSON.stringify(data)}`, res.status, data);
        }
        if (data && data.error) {
          throw new ScreepsError(`API error for ${path}: ${data.error}`, res.status, data);
        }
        return data;
      } catch (err) {
        lastErr = err;
        const retriable = !(err instanceof ScreepsError) || err.status === 429 || err.status >= 500;
        if (attempt < retries && retriable) {
          await sleep((this.api.retryDelayMs || 500) * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
    throw lastErr;
  }

  get(path, opts) { return this.request('GET', path, undefined, opts); }
  post(path, body, opts) { return this.request('POST', path, body, opts); }
}

module.exports = { ScreepsClient, ScreepsError };
