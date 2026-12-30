// Kouzenti — espace administration (/admin): journal des commandes, visites et tableau de bord.
// Sans dépendance. Les données vivent dans DATA_DIR (volume Easypanel /data) : un redéploiement ne les efface pas.
// Accès protégé par ADMIN_PASSWORD (variable Easypanel, jamais dans le code). Sans mot de passe, /admin est fermé.
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = process.env.DATA_DIR || '/data';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const KEEP_DAYS = 120;
const ORDERS_FILE = path.join(DATA_DIR, 'orders.jsonl');
const STATS_FILE = path.join(DATA_DIR, 'visits.json');
const TZ = 'Africa/Casablanca';

// ---------- storage ----------
let storageOk = true;
let storageError = '';
try {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.accessSync(DATA_DIR, fs.constants.W_OK);
} catch (e) {
  storageOk = false;
  storageError = `${DATA_DIR} n'est pas accessible en écriture (${e.code || e.message}) : ajoutez un volume monté sur ${DATA_DIR} dans Easypanel.`;
  console.error('[admin] ' + storageError);
}

const dayOf = (ts) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ts));
const cutoff = () => Date.now() - KEEP_DAYS * 86400000;

/** @type {Array<any>} */
let orders = [];
if (storageOk && fs.existsSync(ORDERS_FILE)) {
  const lines = fs.readFileSync(ORDERS_FILE, 'utf8').split('\n');
  for (const line of lines) {
    if (!line.trim()) continue;
    try { const o = JSON.parse(line); if (o.ts >= cutoff()) orders.push(o); } catch {}
  }
  // Drop what is older than KEEP_DAYS from the file too.
  if (orders.length < lines.filter(Boolean).length) {
    try { fs.writeFileSync(ORDERS_FILE, orders.map((o) => JSON.stringify(o)).join('\n') + (orders.length ? '\n' : '')); } catch {}
  }
}

/** visits: { 'YYYY-MM-DD': { views, uniques } } ; today's unique visitors are kept as salted hashes in memory. */
let visits = {};
if (storageOk && fs.existsSync(STATS_FILE)) {
  try { visits = JSON.parse(fs.readFileSync(STATS_FILE, 'utf8')) || {}; } catch { visits = {}; }
}
let todaySeen = { day: dayOf(Date.now()), salt: crypto.randomBytes(16).toString('hex'), set: new Set() };
let visitsDirty = false;
setInterval(() => {
  if (!visitsDirty || !storageOk) return;
  visitsDirty = false;
  const keep = dayOf(cutoff());
  for (const d of Object.keys(visits)) if (d < keep) delete visits[d];
  fs.writeFile(STATS_FILE, JSON.stringify(visits), (e) => e && console.error('[admin] visits save', e.message));
}, 30000).unref();

/** Where the visitor comes from: Meta's utm_source ({{site_source_name}}), the in-app browser, then the referrer. */
function platformOf({ utmSource, ua, referer }) {
  const u = String(utmSource || '').toLowerCase();
  if (/^(ig|instagram)/.test(u)) return 'Instagram';
  if (/^(fb|facebook)/.test(u)) return 'Facebook';
  if (/^(msg|messenger)/.test(u)) return 'Messenger';
  if (/^an$|audience/.test(u)) return 'Audience Network';
  if (/tiktok/.test(u)) return 'TikTok';
  if (/whatsapp/.test(u)) return 'WhatsApp';
  const a = String(ua || '');
  if (/Instagram/i.test(a)) return 'Instagram';
  if (/FBAN|FBAV|FB_IAB|FBIOS|FB4A/i.test(a)) return 'Facebook';
  if (/musical_ly|TikTok|BytedanceWebview/i.test(a)) return 'TikTok';
  if (/WhatsApp/i.test(a)) return 'WhatsApp';
  const r = String(referer || '').toLowerCase();
  if (r.includes('instagram')) return 'Instagram';
  if (r.includes('facebook') || r.includes('fb.com')) return 'Facebook';
  if (r.includes('google')) return 'Google';
  if (r.includes('tiktok')) return 'TikTok';
  if (r && !r.includes('kouzenti')) return 'Autre site';
  return 'Direct / inconnu';
}

function recordVisit(ip, ua, { utmSource, referer, city } = {}) {
  if (/bot|crawl|spider|facebookexternalhit|preview|monitor|curl|wget|headless/i.test(String(ua || ''))) return;
  const day = dayOf(Date.now());
  if (todaySeen.day !== day) todaySeen = { day, salt: crypto.randomBytes(16).toString('hex'), set: new Set() };
  const v = visits[day] || (visits[day] = { views: 0, uniques: 0 });
  v.views++;
  const h = crypto.createHash('sha256').update(todaySeen.salt + String(ip)).digest('hex').slice(0, 16);
  if (!todaySeen.set.has(h)) {
    todaySeen.set.add(h);
    v.uniques++;
    // Counted once per visitor and day.
    const src = platformOf({ utmSource, ua, referer });
    v.sources = v.sources || {};
    v.sources[src] = (v.sources[src] || 0) + 1;
    const c = String(city || '').trim() || 'Inconnue';
    v.cities = v.cities || {};
    v.cities[c] = (v.cities[c] || 0) + 1;
  }
  visitsDirty = true;
}

/**
 * status: sent | failed | duplicate | bot | qa
 * Bots keep no personal data.
 */
function recordOrder(entry) {
  const o = { ts: Date.now(), ...entry };
  if (o.status === 'bot') { delete o.name; delete o.phone; delete o.city; delete o.address; }
  orders.push(o);
  const min = cutoff();
  while (orders.length && orders[0].ts < min) orders.shift();
  if (storageOk) fs.appendFile(ORDERS_FILE, JSON.stringify(o) + '\n', (e) => e && console.error('[admin] order save', e.message));
}

// ---------- auth ----------
const SESSION_KEY = crypto.createHash('sha256').update('kz-admin|' + ADMIN_PASSWORD).digest();
const SESSION_HOURS = 12;
const sign = (v) => crypto.createHmac('sha256', SESSION_KEY).update(v).digest('base64url');
function makeSession() {
  const exp = String(Date.now() + SESSION_HOURS * 3600000);
  return `${exp}.${sign(exp)}`;
}
function validSession(req) {
  const m = /(?:^|;\s*)kz_admin=([^;]+)/.exec(req.headers.cookie || '');
  if (!m) return false;
  const [exp, sig] = m[1].split('.');
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  const good = sign(exp);
  return sig.length === good.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good));
}
function passwordMatches(given) {
  const a = crypto.createHash('sha256').update(String(given)).digest();
  const b = crypto.createHash('sha256').update(ADMIN_PASSWORD).digest();
  return crypto.timingSafeEqual(a, b);
}
const loginHits = new Map();
function loginLimited(ip) {
  const now = Date.now(), win = 15 * 60000;
  const arr = (loginHits.get(ip) || []).filter((t) => now - t < win);
  loginHits.set(ip, arr);
  return arr.length >= 5;
}
function loginFailed(ip) { (loginHits.get(ip) || loginHits.set(ip, []).get(ip)).push(Date.now()); }

// ---------- html ----------
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const mad = (n) => `${Math.round(n).toLocaleString('fr-FR')} DH`;
const pct = (a, b) => (b && a <= b ? `${((a / b) * 100).toFixed(1)} %` : '—'); // — when the visits of that period were not tracked yet
const timeFmt = (ts) => new Intl.DateTimeFormat('fr-FR', { timeZone: TZ, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }).format(new Date(ts));
const maskPhone = (p) => (p ? String(p).replace(/^(\d{4})\d{3}(\d{3})$/, '$1•••$2') : '');

const ADMIN_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'X-Robots-Tag': 'noindex, nofollow',
  'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'Strict-Transport-Security': 'max-age=31536000',
};

const CSS = `
:root{--ink:#2e1c16;--muted:#6b5d57;--bg:#fff9ee;--card:#fff;--line:#efe4d6;--brand:#cf3f24;--brand-dark:#a8321b;--gold:#ffb933;--ok:#2b8a3e;--steel:#e9edf0}
*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}
body{margin:0;font-family:'Cairo',system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:var(--bg);color:var(--ink)}
a{color:inherit}
.top{position:sticky;top:0;z-index:5;background:var(--bg);border-bottom:1px solid var(--line);box-shadow:0 2px 12px rgba(46,28,22,.05)}
.top .in{max-width:1220px;margin:0 auto;padding:10px 18px;display:flex;align-items:center;justify-content:space-between;gap:12px}
.top img{height:42px;display:block}
.top .who{display:flex;align-items:center;gap:10px;font-size:13px;color:var(--muted)}
.pill{display:inline-flex;align-items:center;gap:6px;background:#fff4e0;color:var(--brand-dark);border:1px solid #ffd98a;border-radius:999px;padding:4px 10px;font-weight:700;font-size:12px}
.btn{background:var(--ink);color:#fff;border:0;border-radius:10px;padding:8px 14px;font:inherit;font-weight:700;font-size:13px;cursor:pointer}
.btn.ghost{background:#fff;color:var(--ink);border:1px solid var(--line)}
main{max-width:1220px;margin:0 auto;padding:18px}
.hello{display:flex;justify-content:space-between;align-items:flex-end;gap:12px;flex-wrap:wrap;margin:4px 0 14px}
.hello h1{margin:0;font-size:22px;font-weight:800}.hello p{margin:2px 0 0;color:var(--muted);font-size:13px}
.tabs{display:flex;gap:6px;flex-wrap:wrap}.tabs a{padding:7px 13px;border-radius:999px;background:#fff;border:1px solid var(--line);text-decoration:none;font-size:13px;font-weight:700;color:var(--muted)}
.tabs a.on{background:var(--brand);border-color:var(--brand);color:#fff;box-shadow:0 4px 12px rgba(207,63,36,.25)}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(175px,1fr));gap:12px;margin-bottom:16px}
.card{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:14px 16px;position:relative;overflow:hidden}
.card:before{content:"";position:absolute;inset:0 auto 0 0;width:4px;background:var(--steel)}
.card.hot:before{background:var(--brand)}.card.gold:before{background:var(--gold)}.card.green:before{background:var(--ok)}.card.red:before{background:#b91c1c}
.card .l{font-size:12px;color:var(--muted);font-weight:700}.card .v{font-size:28px;font-weight:800;margin-top:2px;line-height:1.2}.card .s{font-size:12px;color:var(--muted)}
.box{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:16px;margin-bottom:16px;overflow-x:auto}
h2{font-size:15px;margin:0 0 12px;font-weight:800;display:flex;align-items:center;gap:8px}h2 i{font-style:normal}
table{width:100%;border-collapse:collapse;font-size:13px}th,td{text-align:left;padding:9px 10px;border-bottom:1px solid #f4ece1;white-space:nowrap}
th{font-size:11px;text-transform:uppercase;letter-spacing:.04em;color:var(--muted);background:#fffaf2}tr:hover td{background:#fffaf2}
.b{display:inline-block;padding:2px 9px;border-radius:999px;font-size:11px;font-weight:800}.sent{background:#e3f4e6;color:#1e6b2f}.failed{background:#fde4df;color:#a8321b}.duplicate{background:#fff1d0;color:#8a5a00}.bot{background:var(--steel);color:#55636e}.qa{background:#ece7ff;color:#4b3aa8}
.num{font-weight:800;color:var(--brand-dark)}
.alert{display:flex;gap:10px;align-items:flex-start;padding:11px 14px;border-radius:12px;margin-bottom:12px;font-size:13px;font-weight:600}
.alert.warn{background:#fde4df;border:1px solid #f5b7aa;color:#7c2412}.alert.ok{background:#e9f6ec;border:1px solid #bfe3c7;color:#1e6b2f}
.bars div{display:grid;grid-template-columns:minmax(90px,170px) 1fr 34px;align-items:center;gap:8px;font-size:12px;margin:6px 0}
.bars .k{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.bars .t{background:#f6efe5;border-radius:6px;height:12px;overflow:hidden}.bars .t span{display:block;height:100%;background:linear-gradient(90deg,var(--brand),var(--gold));border-radius:6px}
.bars b{text-align:right}
.two{display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:16px}
.chart{display:flex;align-items:flex-end;gap:6px;height:150px;padding-top:10px;border-bottom:1px solid var(--line);overflow-x:auto}
.chart .c{flex:1;min-width:26px;display:flex;flex-direction:column;align-items:center;gap:4px;font-size:10px;color:var(--muted)}
.chart .c .col{width:100%;max-width:34px;display:flex;align-items:flex-end;gap:2px;height:110px}
.chart .c .col span{flex:1;border-radius:5px 5px 0 0}.chart .vis{background:#f3d9b5}.chart .ord{background:var(--brand)}
.legend{display:flex;gap:14px;font-size:12px;color:var(--muted);margin-top:8px}.legend span:before{content:"";display:inline-block;width:10px;height:10px;border-radius:3px;margin-right:5px;vertical-align:-1px}
.legend .lv:before{background:#f3d9b5}.legend .lo:before{background:var(--brand)}
.foot{font-size:12px;color:var(--muted);margin-top:10px}
.login-wrap{min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px;background:radial-gradient(circle at 20% 10%,#ffe7c2 0,transparent 40%),radial-gradient(circle at 90% 90%,#ffd6cc 0,transparent 40%),var(--bg)}
.login{width:100%;max-width:380px;background:var(--bg);border:1px solid var(--line);border-radius:22px;padding:28px;box-shadow:0 20px 50px rgba(46,28,22,.1);text-align:center}
.login img{width:220px;max-width:80%}.login h1{font-size:16px;margin:14px 0 4px}.login p{color:var(--muted);font-size:13px;margin:0 0 14px}
.login input{width:100%;padding:12px 14px;border:1px solid #e3d6c6;border-radius:12px;font:inherit;font-size:15px;margin:6px 0 12px;background:#fffdf9}
.login input:focus{outline:2px solid var(--gold);border-color:var(--gold)}
.login button{width:100%;padding:12px;border:0;border-radius:12px;background:var(--brand);color:#fff;font:inherit;font-weight:800;font-size:15px;cursor:pointer;box-shadow:0 8px 18px rgba(207,63,36,.3)}
.login button:hover{background:var(--brand-dark)}
.login .alert{text-align:left}
@media(max-width:600px){.top img{height:34px}.top .who .pill{display:none}.card .v{font-size:24px}main{padding:12px}}
`;

const page = (title, body) =>
  `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>${esc(title)}</title><link rel="icon" href="/images/icon.png"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Cairo:wght@400;600;700;800&display=swap"><style>${CSS}</style></head><body>${body}</body></html>`;

function loginPage(msg) {
  return page('Kouzenti — Administration', `<div class="login-wrap"><form class="login" method="post" action="/admin/login">
    <img src="/images/logo.png" alt="Kouzenti">
    <h1>Espace administration</h1><p>Commandes, visiteurs et performance de la boutique.</p>
    ${msg ? `<div class="alert warn">${esc(msg)}</div>` : ''}
    <input type="password" name="password" placeholder="Mot de passe" autocomplete="current-password" required autofocus>
    <button type="submit">Se connecter</button></form></div>`);
}

const PERIODS = { today: 'Aujourd\u2019hui', yesterday: 'Hier', '7d': '7 jours', '30d': '30 jours', all: 'Tout' };
function periodRange(key) {
  const today = dayOf(Date.now());
  const back = (n) => dayOf(Date.now() - n * 86400000);
  if (key === 'today') return [today, today];
  if (key === 'yesterday') return [back(1), back(1)];
  if (key === '30d') return [back(29), today];
  if (key === 'all') return ['0000-00-00', today];
  return [back(6), today];
}

function count(list, keyFn) {
  const m = new Map();
  for (const o of list) { const k = keyFn(o) || '—'; m.set(k, (m.get(k) || 0) + 1); }
  return [...m.entries()].sort((a, b) => b[1] - a[1]);
}
function bars(entries, max = 8) {
  if (!entries.length) return '<p style="color:var(--muted);font-size:13px;margin:0">Rien pour cette période.</p>';
  const top = entries.slice(0, max), peak = top[0][1];
  return `<div class="bars">${top.map(([k, n]) => `<div><span class="k" title="${esc(k)}">${esc(k)}</span><span class="t"><span style="width:${Math.max(4, (n / peak) * 100)}%"></span></span><b>${n}</b></div>`).join('')}</div>`;
}

function dashboard(url, health) {
  const key = PERIODS[url.searchParams.get('p')] ? url.searchParams.get('p') : '7d';
  const show = url.searchParams.get('s') || 'real';
  const [from, to] = periodRange(key);
  const inRange = orders.filter((o) => { const d = dayOf(o.ts); return d >= from && d <= to; });
  const sent = inRange.filter((o) => o.status === 'sent');
  const failed = inRange.filter((o) => o.status === 'failed');
  const dup = inRange.filter((o) => o.status === 'duplicate');
  const bots = inRange.filter((o) => o.status === 'bot');
  const revenue = sent.reduce((a, o) => a + (o.total || 0), 0);
  const pieces = sent.reduce((a, o) => a + (o.qty || 0), 0);

  let views = 0, uniques = 0;
  const dayRows = [];
  const srcVisits = new Map(), cityVisits = new Map();
  for (const [d, v] of Object.entries(visits)) if (d >= from && d <= to) {
    views += v.views; uniques += v.uniques;
    for (const [k, n] of Object.entries(v.sources || {})) srcVisits.set(k, (srcVisits.get(k) || 0) + n);
    for (const [k, n] of Object.entries(v.cities || {})) cityVisits.set(k, (cityVisits.get(k) || 0) + n);
  }
  const srcOrders = new Map();
  for (const o of sent) { const k = o.platform || 'Direct / inconnu'; srcOrders.set(k, (srcOrders.get(k) || 0) + 1); }
  const srcKeys = [...new Set([...srcVisits.keys(), ...srcOrders.keys()])].sort((a, b) => (srcVisits.get(b) || 0) - (srcVisits.get(a) || 0));
  const srcTable = srcKeys.length
    ? `<table><tr><th>Source</th><th>Visiteurs</th><th>Commandes</th><th>Conversion</th></tr>${srcKeys.map((k) => `<tr><td><b>${esc(k)}</b></td><td>${srcVisits.get(k) || 0}</td><td>${srcOrders.get(k) || 0}</td><td>${pct(srcOrders.get(k) || 0, srcVisits.get(k) || 0)}</td></tr>`).join('')}</table>`
    : '<p style="color:var(--muted);font-size:13px;margin:0">Rien pour cette période.</p>';
  const cityEntries = [...cityVisits.entries()].sort((a, b) => b[1] - a[1]);
  const onlyUnknown = cityEntries.length && cityEntries.every(([k]) => k === 'Inconnue');
  const days = [...new Set([...Object.keys(visits), ...inRange.map((o) => dayOf(o.ts))])].filter((d) => d >= from && d <= to).sort().reverse();
  for (const d of days) {
    const dayOrders = inRange.filter((o) => dayOf(o.ts) === d && o.status === 'sent');
    const v = visits[d] || { views: 0, uniques: 0 };
    dayRows.push(`<tr><td>${esc(d)}</td><td>${v.uniques}</td><td>${dayOrders.length}</td><td>${pct(dayOrders.length, v.uniques)}</td><td>${mad(dayOrders.reduce((a, o) => a + o.total, 0))}</td></tr>`);
  }

  const listSource = show === 'all' ? inRange : show === 'problems' ? inRange.filter((o) => o.status === 'failed' || o.status === 'duplicate') : sent;
  const rows = listSource.slice().reverse().slice(0, 300).map((o) => `<tr>
    <td>${timeFmt(o.ts)}</td><td><span class="b ${esc(o.status)}">${esc({ sent: 'Envoyée', failed: 'Échec', duplicate: 'Doublon', bot: 'Bot', qa: 'Test' }[o.status] || o.status)}</span></td>
    <td class="num">${esc(o.orderNumber || '')}</td><td>${esc(o.name || '')}</td><td dir="ltr">${esc(o.phone || '')}</td><td>${esc(o.city || '')}</td>
    <td>${o.qty ? `${o.qty} × ` : ''}${o.total ? mad(o.total) : ''}</td><td>${esc(o.utmContent || o.utmCampaign || o.source || '')}</td><td style="color:#991b1b">${esc(o.error || '')}</td></tr>`).join('');

  const tab = (k) => `<a class="${k === key ? 'on' : ''}" href="/admin?p=${k}&s=${esc(show)}">${PERIODS[k]}</a>`;
  const stab = (k, label) => `<a class="${k === show ? 'on' : ''}" href="/admin?p=${key}&s=${k}">${label}</a>`;

  const alerts = [];
  if (!health.sanadokomConfigured) alerts.push('SANADOKOM_SECRET n\u2019est pas configuré : les commandes ne sont PAS envoyées à Sanadokom.');
  if (!storageOk) alerts.push(storageError);
  const lastFail = orders.slice().reverse().find((o) => o.status === 'failed');
  if (lastFail && Date.now() - lastFail.ts < 6 * 3600000) alerts.push(`Dernier échec d\u2019envoi vers Sanadokom : ${timeFmt(lastFail.ts)} (${lastFail.error || 'erreur'}). Ces clients doivent être rappelés.`);

  // Daily chart (oldest -> newest, last 14 days of the period at most).
  const chartDays = days.slice(0, 14).reverse();
  const peak = Math.max(1, ...chartDays.map((d) => (visits[d] || {}).uniques || 0), ...chartDays.map((d) => inRange.filter((o) => dayOf(o.ts) === d && o.status === 'sent').length));
  const chart = chartDays.length ? `<div class="chart">${chartDays.map((d) => {
    const v = (visits[d] || {}).uniques || 0;
    const n = inRange.filter((o) => dayOf(o.ts) === d && o.status === 'sent').length;
    return `<div class="c" title="${esc(d)} : ${v} visiteurs, ${n} commandes"><div class="col"><span class="vis" style="height:${(v / peak) * 100}%"></span><span class="ord" style="height:${(n / peak) * 100}%"></span></div>${esc(d.slice(8))}/${esc(d.slice(5, 7))}</div>`;
  }).join('')}</div><div class="legend"><span class="lv">Visiteurs</span><span class="lo">Commandes</span></div>` : '<p style="color:var(--muted);font-size:13px;margin:0">Aucune donnée pour cette période.</p>';

  return page('Kouzenti — Tableau de bord', `
  <div class="top"><div class="in">
    <a href="/admin"><img src="/images/logo.png" alt="Kouzenti"></a>
    <div class="who"><span class="pill">● Boutique en ligne</span><a class="btn ghost" href="/" target="_blank" rel="noopener">Voir le site</a><form method="post" action="/admin/logout" style="margin:0"><button class="btn">Déconnexion</button></form></div>
  </div></div>
  <main>
    ${alerts.map((a) => `<div class="alert warn">⚠️ <span>${esc(a)}</span></div>`).join('') || `<div class="alert ok">✅ <span>Tout fonctionne : les commandes partent vers Sanadokom${storageOk ? ' et sont enregistrées ici' : ''}.</span></div>`}
    <div class="hello"><div><h1>Tableau de bord</h1><p>${esc(PERIODS[key])} · ${esc(from === '0000-00-00' ? 'depuis le début' : from === to ? from : `${from} → ${to}`)}</p></div><div class="tabs">${Object.keys(PERIODS).map(tab).join('')}</div></div>
    <div class="grid">
      <div class="card"><div class="l">👀 Visiteurs</div><div class="v">${uniques}</div><div class="s">${views} pages vues</div></div>
      <div class="card hot"><div class="l">🛒 Commandes</div><div class="v">${sent.length}</div><div class="s">${pieces} pièces</div></div>
      <div class="card gold"><div class="l">🎯 Conversion</div><div class="v">${pct(sent.length, uniques)}</div><div class="s">commandes / visiteurs</div></div>
      <div class="card green"><div class="l">💰 Chiffre commandé</div><div class="v">${mad(revenue)}</div><div class="s">panier moyen ${sent.length ? mad(revenue / sent.length) : '—'}</div></div>
      <div class="card ${failed.length ? 'red' : ''}"><div class="l">📵 Échecs d\u2019envoi</div><div class="v" style="color:${failed.length ? '#b91c1c' : 'inherit'}">${failed.length}</div><div class="s">à rappeler à la main</div></div>
      <div class="card"><div class="l">🛡️ Bloqués</div><div class="v">${dup.length + bots.length}</div><div class="s">${dup.length} doublons · ${bots.length} bots</div></div>
    </div>
    <div class="box"><h2><i>📈</i> Évolution par jour</h2>${chart}</div>
    <div class="two">
      <div class="box"><h2><i>📱</i> D\u2019où viennent les visiteurs</h2>${srcTable}<p class="foot">Facebook / Instagram : lu dans le lien de la pub (utm_source) ou dans le navigateur de l\u2019appli.</p></div>
      <div class="box"><h2><i>🗺️</i> Villes des visiteurs</h2>${onlyUnknown ? '<p style="font-size:13px;margin:0">Ville non disponible : activez dans Cloudflare <b>Règles &gt; Transformations gérées &gt; « Ajouter les en-têtes de localisation des visiteurs »</b>.</p>' : bars(cityEntries, 10)}<p class="foot">Ville estimée depuis l\u2019adresse IP (Cloudflare) : approximative sur les réseaux mobiles.</p></div>
    </div>
    <div class="two">
      <div class="box"><h2><i>🍳</i> Offres choisies</h2>${bars(count(sent, (o) => `${o.qty} pièce${o.qty > 1 ? 's' : ''} — ${mad(o.total)}`))}</div>
      <div class="box"><h2><i>📍</i> Villes des commandes</h2>${bars(count(sent, (o) => o.city))}</div>
      <div class="box"><h2><i>📣</i> Publicités (utm_content)</h2>${bars(count(sent, (o) => o.utmContent || o.source || 'sans pub'))}</div>
      <div class="box"><h2><i>🗂️</i> Campagnes (utm_campaign)</h2>${bars(count(sent, (o) => o.utmCampaign || 'sans campagne'))}</div>
    </div>
    <div class="box"><h2><i>🗓️</i> Par jour</h2><table><tr><th>Jour</th><th>Visiteurs</th><th>Commandes</th><th>Conversion</th><th>Chiffre</th></tr>${dayRows.join('') || '<tr><td colspan="5">Aucune donnée.</td></tr>'}</table></div>
    <div class="box"><h2><i>📦</i> Commandes</h2>
      <div class="tabs" style="margin-bottom:12px">${stab('real', 'Envoyées')}${stab('problems', 'Échecs & doublons')}${stab('all', 'Tout')}</div>
      <table><tr><th>Date</th><th>État</th><th>N° Sanadokom</th><th>Client</th><th>Téléphone</th><th>Ville</th><th>Offre</th><th>Pub</th><th>Erreur</th></tr>${rows || '<tr><td colspan="9">Aucune commande pour cette période.</td></tr>'}</table>
      <p class="foot">Le suivi (confirmation, livraison) se fait dans Sanadokom avec le N° de commande. Données gardées ${KEEP_DAYS} jours.</p>
    </div>
  </main>`);
}

/** Returns true when the request was an /admin request (handled here). */
async function handleAdmin(req, res, { clientIp, readBody, health }) {
  const url = new URL(req.url, 'http://x');
  if (url.pathname !== '/admin' && !url.pathname.startsWith('/admin/')) return false;

  if (!ADMIN_PASSWORD) {
    res.writeHead(503, ADMIN_HEADERS);
    res.end(page('Administration fermée', '<div class="login"><b>Administration fermée</b><p>Ajoutez la variable <code>ADMIN_PASSWORD</code> dans Easypanel puis redéployez.</p></div>'));
    return true;
  }
  const ip = clientIp(req);

  if (url.pathname === '/admin/login' && req.method === 'POST') {
    if (loginLimited(ip)) { res.writeHead(429, ADMIN_HEADERS); res.end(loginPage('Trop d\u2019essais. Réessayez dans 15 minutes.')); return true; }
    let body = '';
    try { body = await readBody(req, 4000); } catch {}
    const given = new URLSearchParams(body).get('password') || '';
    if (!passwordMatches(given)) {
      loginFailed(ip);
      console.warn(`[admin] failed login ip=${ip}`);
      res.writeHead(401, ADMIN_HEADERS); res.end(loginPage('Mot de passe incorrect.')); return true;
    }
    res.writeHead(303, { ...ADMIN_HEADERS, Location: '/admin', 'Set-Cookie': `kz_admin=${makeSession()}; Path=/admin; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_HOURS * 3600}` });
    res.end(); return true;
  }
  if (url.pathname === '/admin/logout' && req.method === 'POST') {
    res.writeHead(303, { ...ADMIN_HEADERS, Location: '/admin', 'Set-Cookie': 'kz_admin=; Path=/admin; HttpOnly; Secure; SameSite=Strict; Max-Age=0' });
    res.end(); return true;
  }
  if (req.method !== 'GET') { res.writeHead(405, ADMIN_HEADERS); res.end(); return true; }
  if (!validSession(req)) { res.writeHead(200, ADMIN_HEADERS); res.end(loginPage('')); return true; }

  res.writeHead(200, ADMIN_HEADERS);
  res.end(dashboard(url, health()));
  return true;
}

module.exports = { handleAdmin, recordOrder, recordVisit, platformOf };
