// Kouzenti landing — static site + order relay to Sanadokom.
// No dependencies (Node >= 18). The Sanadokom webhook secret stays on the server (env var), never in the page.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT || 3000);
const PUBLIC_DIR = path.join(__dirname, 'public');
const SANADOKOM_URL = process.env.SANADOKOM_URL || 'https://app.rovanx.com/api/webhooks/orders';
const SANADOKOM_SECRET = process.env.SANADOKOM_SECRET || '';
const SKU = process.env.PRODUCT_SKU || 'KZ-FRIT-12';
const PRODUCT_NAME = process.env.PRODUCT_NAME || 'Friteuse Inox 1.2L';

// Prices are decided here, never trusted from the browser.
const OFFERS = {
  '1': { qty: 1, total: 199 },
  '2': { qty: 2, total: 299 },
  '3': { qty: 3, total: 399 },
};

const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.mp3': 'audio/mpeg', '.mp4': 'video/mp4', '.json': 'application/json',
};

// --- tiny per-IP rate limit: 5 orders / 10 min ---
const hits = new Map();
function limited(ip) {
  const now = Date.now(), win = 10 * 60 * 1000;
  const arr = (hits.get(ip) || []).filter(t => now - t < win);
  arr.push(now); hits.set(ip, arr);
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.some(t => now - t < win)) hits.delete(k);
  return arr.length > 5;
}

function send(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function clientIp(req) {
  const xf = (req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return xf || req.socket.remoteAddress || '';
}

function normPhone(p) {
  p = String(p || '').replace(/[\s\-.()]/g, '');
  p = p.replace(/^\+212/, '0').replace(/^00212/, '0').replace(/^212(?=[5-7]\d{8}$)/, '0');
  return p;
}

const clean = (s, max) => String(s == null ? '' : s).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);

function readBody(req, limit = 20000) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) { reject(new Error('too_large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function handleOrder(req, res) {
  const ip = clientIp(req);
  if (limited(ip)) return send(res, 429, { ok: false, error: 'rate_limited' });

  let b;
  try { b = JSON.parse(await readBody(req)); } catch { return send(res, 400, { ok: false, error: 'bad_json' }); }

  const offer = OFFERS[String(b.offer_id)];
  const name = clean(b.name, 80);
  const phone = normPhone(b.phone);
  const city = clean(b.city, 160);
  const errors = [];
  if (!offer) errors.push('offer');
  if (name.length < 3) errors.push('name');
  if (!/^0[5-7]\d{8}$/.test(phone)) errors.push('phone');
  if (city.length < 2) errors.push('city');
  if (errors.length) return send(res, 400, { ok: false, error: 'invalid', fields: errors });

  const eventId = clean(b.event_id, 64) || crypto.randomUUID();
  const qa = b.qa === true;
  const utm = (b.utm && typeof b.utm === 'object') ? b.utm : {};

  if (qa) {
    console.log(`[order][QA] offer=${b.offer_id} event=${eventId} (not sent to Sanadokom)`);
    return send(res, 200, { ok: true, qa: true, eventId, track: false });
  }
  if (!SANADOKOM_SECRET) {
    console.error('[order] SANADOKOM_SECRET is not set — order NOT forwarded');
    return send(res, 503, { ok: false, error: 'not_configured' });
  }

  const unitPrice = Math.round((offer.total / offer.qty) * 100) / 100;
  const payload = {
    webhookSecret: SANADOKOM_SECRET,
    customerName: name,
    customerPhone: phone,
    customerCity: city,
    customerAddress: clean(b.address, 200) || city,
    items: [{ sku: SKU, productName: PRODUCT_NAME, quantity: offer.qty, unitPrice }],
    totalAmount: offer.total,
    utm_source: clean(utm.utm_source, 100) || undefined,
    utm_campaign: clean(utm.utm_campaign, 100) || undefined,
    utm_term: clean(utm.utm_term, 100) || undefined,
    utm_content: clean(utm.utm_content, 100) || undefined,
    fbc: clean(b.fbc, 300) || undefined,
    fbp: clean(b.fbp, 100) || undefined,
    event_id: eventId,
    client_ip_address: ip || undefined,
    client_user_agent: clean(req.headers['user-agent'], 400) || undefined,
    event_source_url: clean(b.page, 500) || undefined,
  };

  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 12000);
    const r = await fetch(SANADOKOM_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': eventId },
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    const text = await r.text();
    let data = null; try { data = JSON.parse(text); } catch {}
    if (!r.ok) {
      console.error(`[order] Sanadokom HTTP ${r.status} event=${eventId} body=${text.slice(0, 300)}`);
      return send(res, 502, { ok: false, error: 'upstream', status: r.status });
    }
    const orderNumber = data && (data.orderNumber || (data.order && (data.order.orderNumber || data.order.id)) || data.id);
    console.log(`[order] OK event=${eventId} offer=${b.offer_id} sanadokom=${orderNumber || '?'}`);
    return send(res, 200, { ok: true, eventId, orderNumber: orderNumber || null, value: offer.total, qty: offer.qty, track: true });
  } catch (e) {
    console.error(`[order] Sanadokom error event=${eventId}: ${e.name} ${e.message}`);
    return send(res, 504, { ok: false, error: 'timeout_or_network' });
  }
}

function serveStatic(req, res) {
  let urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (urlPath === '/') urlPath = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, urlPath));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end(); }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Not found');
    }
    const ext = path.extname(file).toLowerCase();
    const cache = ext === '.html' ? 'no-cache' : 'public, max-age=604800';
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': cache, 'X-Content-Type-Options': 'nosniff' });
    fs.createReadStream(file).pipe(res);
  });
}

http.createServer((req, res) => {
  const p = req.url.split('?')[0];
  if (p === '/api/orders' && req.method === 'POST') return handleOrder(req, res);
  if (p === '/api/health') return send(res, 200, { ok: true, sanadokomConfigured: Boolean(SANADOKOM_SECRET), sku: SKU });
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
  return serveStatic(req, res);
}).listen(PORT, () => console.log(`Kouzenti landing on :${PORT} (Sanadokom configured: ${Boolean(SANADOKOM_SECRET)})`));
