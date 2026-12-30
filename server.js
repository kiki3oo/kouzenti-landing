// Kouzenti landing — static site + order relay to Sanadokom.
// No dependencies (Node >= 18). The Sanadokom webhook secret stays on the server (env var), never in the page.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const admin = require('./admin');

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

const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'",
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Strict-Transport-Security': 'max-age=31536000',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

function send(res, code, obj) {
  res.writeHead(code, { ...SEC_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

// Cloudflare's addresses (https://www.cloudflare.com/ips). Behind Cloudflare every request reaches
// Traefik from one of them, and the visitor's real address is in cf-connecting-ip.
const CLOUDFLARE_V4 = ['173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18',
  '108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15',
  '104.16.0.0/13', '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22'];
const CLOUDFLARE_V6 = ['2400:cb00', '2606:4700', '2803:f800', '2405:b500', '2405:8100', '2c0f:f248']; // /32 prefixes
const v4ToInt = ip => ip.split('.').reduce((n, part) => n * 256 + Number(part), 0);
function fromCloudflare(ip) {
  const addr = String(ip || '').replace(/^::ffff:/i, '');
  if (/^\d+\.\d+\.\d+\.\d+$/.test(addr)) {
    const n = v4ToInt(addr);
    return CLOUDFLARE_V4.some(cidr => {
      const [base, bits] = cidr.split('/');
      const size = 2 ** (32 - Number(bits));
      return Math.floor(n / size) === Math.floor(v4ToInt(base) / size);
    });
  }
  const lower = addr.toLowerCase();
  if (/^2a06:98c[0-7]:/.test(lower)) return true; // 2a06:98c0::/29
  return CLOUDFLARE_V6.some(prefix => lower.startsWith(prefix + ':'));
}

function safeDecode(v) { try { return decodeURIComponent(String(v || '')); } catch { return String(v || ''); } }

function lastHop(req) {
  const parts = (req.headers['x-forwarded-for'] || '').split(',').map(x => x.trim()).filter(Boolean);
  return parts[parts.length - 1] || req.socket.remoteAddress || '';
}

function clientIp(req) {
  // Traefik APPENDS the address it saw: the last entry is trustworthy, the first can be forged.
  const parts = (req.headers['x-forwarded-for'] || '').split(',').map(x => x.trim()).filter(Boolean);
  const seen = parts[parts.length - 1] || req.socket.remoteAddress || '';
  // Behind Cloudflare that address is a Cloudflare server shared by many visitors: the real one is in
  // cf-connecting-ip, believed only when the request really comes from Cloudflare.
  const visitor = String(req.headers['cf-connecting-ip'] || '').trim();
  return visitor && fromCloudflare(seen) ? visitor : seen;
}

function normPhone(p) {
  p = String(p || '').replace(/[\s\-.()]/g, '');
  p = p.replace(/^\+212/, '0').replace(/^00212/, '0').replace(/^212(?=[5-7]\d{8}$)/, '0');
  return p;
}

const clean = (s, max) => String(s == null ? '' : s).replace(/[\u0000-\u001f<>]/g, ' ').trim().slice(0, max);

// --- same phone: max 2 forwarded orders / 24 h (duplicates & spam protection) ---
const phoneHits = new Map();
function phoneLimited(phone) {
  const now = Date.now(), win = 24 * 3600 * 1000;
  const arr = (phoneHits.get(phone) || []).filter(t => now - t < win);
  if (phoneHits.size > 20000) for (const [k, v] of phoneHits) if (!v.some(t => now - t < win)) phoneHits.delete(k);
  if (arr.length >= 2) { phoneHits.set(phone, arr); return true; }
  arr.push(now); phoneHits.set(phone, arr); return false;
}

function readBody(req, limit = 20000) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) { reject(new Error('too_large')); req.pause(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function handleOrder(req, res) {
  const ip = clientIp(req);
  if (limited(ip)) return send(res, 429, { ok: false, error: 'rate_limited' });

  let b;
  try { b = JSON.parse(await readBody(req)); } catch (e) {
    if (e && e.message === 'too_large') { res.setHeader('Connection', 'close'); return send(res, 413, { ok: false, error: 'too_large' }); }
    return send(res, 400, { ok: false, error: 'bad_json' });
  }
  if (!b || typeof b !== 'object') return send(res, 400, { ok: false, error: 'bad_json' });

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

  // Bots: hidden field filled, or form sent < 3 s after page load -> fake success, not forwarded, no Lead.
  const fillMs = Number(b.t);
  if ((b.website && String(b.website).trim()) || (Number.isFinite(fillMs) && fillMs >= 0 && fillMs < 3000)) {
    console.warn(`[order][BOT] dropped ip=${ip} fillMs=${b.t}`);
    admin.recordOrder({ status: 'bot', eventId, offer: String(b.offer_id) });
    return send(res, 200, { ok: true, eventId, track: false });
  }
  if (!qa && phoneLimited(phone)) {
    console.warn(`[order][DUP] phone limit reached ***${phone.slice(-3)} event=${eventId}`);
    admin.recordOrder({ status: 'duplicate', eventId, offer: String(b.offer_id), qty: offer.qty, total: offer.total, name, phone, city, error: 'Même numéro : plus de 2 commandes en 24 h' });
    return send(res, 200, { ok: true, eventId, track: false, duplicate: true });
  }
  const utm = (b.utm && typeof b.utm === 'object') ? b.utm : {};
  const logBase = {
    eventId, offer: String(b.offer_id), qty: offer.qty, total: offer.total, name, phone, city,
    address: clean(b.address, 200), utmCampaign: clean(utm.utm_campaign, 100), utmContent: clean(utm.utm_content, 100),
    source: clean(utm.utm_source, 100),
    platform: admin.platformOf({ utmSource: utm.utm_source, ua: req.headers['user-agent'], referer: b.referrer }),
  };

  if (qa) {
    console.log(`[order][QA] offer=${b.offer_id} event=${eventId} (not sent to Sanadokom)`);
    admin.recordOrder({ ...logBase, status: 'qa' });
    return send(res, 200, { ok: true, qa: true, eventId, track: false });
  }
  if (!SANADOKOM_SECRET) {
    console.error('[order] SANADOKOM_SECRET is not set — order NOT forwarded');
    admin.recordOrder({ ...logBase, status: 'failed', error: 'SANADOKOM_SECRET non configuré' });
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
      admin.recordOrder({ ...logBase, status: 'failed', error: `Sanadokom HTTP ${r.status}` });
      return send(res, 502, { ok: false, error: 'upstream', status: r.status });
    }
    const orderNumber = data && (data.orderNumber || (data.order && (data.order.orderNumber || data.order.id)) || data.id);
    console.log(`[order] OK event=${eventId} offer=${b.offer_id} sanadokom=${orderNumber || '?'}`);
    admin.recordOrder({ ...logBase, status: 'sent', orderNumber: orderNumber ? String(orderNumber) : '' });
    return send(res, 200, { ok: true, eventId, orderNumber: orderNumber || null, value: offer.total, qty: offer.qty, track: true });
  } catch (e) {
    console.error(`[order] Sanadokom error event=${eventId}: ${e.name} ${e.message}`);
    admin.recordOrder({ ...logBase, status: 'failed', error: `Réseau/délai : ${e.name}` });
    return send(res, 504, { ok: false, error: 'timeout_or_network' });
  }
}

function serveStatic(req, res) {
  let urlPath;
  try { urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname); }
  catch { res.writeHead(400, SEC_HEADERS); return res.end(); }
  if (urlPath === '/') urlPath = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, urlPath));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end(); }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Not found');
    }
    const ext = path.extname(file).toLowerCase();
    if (urlPath === '/index.html' && req.method === 'GET') {
      const q = new URL(req.url, 'http://x').searchParams;
      const viaCloudflare = fromCloudflare(lastHop(req));
      admin.recordVisit(clientIp(req), req.headers['user-agent'], {
        utmSource: q.get('utm_source') || '',
        referer: req.headers.referer || '',
        // Cloudflare "visitor location headers" (Managed Transforms); trusted only when the request came through Cloudflare.
        city: viaCloudflare ? safeDecode(req.headers['cf-ipcity']).slice(0, 60) : '',
      });
    }
    const cache = ext === '.html' ? 'no-cache' : 'public, max-age=604800';
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': cache, ...SEC_HEADERS });
    fs.createReadStream(file).pipe(res);
  });
}

process.on('uncaughtException', e => console.error('[fatal-guard]', e && e.stack || e));
process.on('unhandledRejection', e => console.error('[fatal-guard]', e && e.stack || e));

http.createServer(async (req, res) => {
  const p = req.url.split('?')[0];
  if (p === '/admin' || p.startsWith('/admin/')) {
    return admin.handleAdmin(req, res, { clientIp, readBody, health: () => ({ sanadokomConfigured: Boolean(SANADOKOM_SECRET) }) })
      .catch((e) => { console.error('[admin]', e); if (!res.headersSent) { res.writeHead(500); res.end(); } });
  }
  if (p === '/api/orders' && req.method === 'POST') return handleOrder(req, res);
  if (p === '/api/health') return send(res, 200, { ok: true, sanadokomConfigured: Boolean(SANADOKOM_SECRET), sku: SKU });
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, SEC_HEADERS); return res.end(); }
  return serveStatic(req, res);
}).listen(PORT, () => console.log(`Kouzenti landing on :${PORT} (Sanadokom configured: ${Boolean(SANADOKOM_SECRET)})`));
