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

function recordVisit(ip, ua) {
  if (/bot|crawl|spider|facebookexternalhit|preview|monitor|curl|wget/i.test(String(ua || ''))) return;
  const day = dayOf(Date.now());
  if (todaySeen.day !== day) todaySeen = { day, salt: crypto.randomBytes(16).toString('hex'), set: new Set() };
  const v = visits[day] || (visits[day] = { views: 0, uniques: 0 });
  v.views++;
  const h = crypto.createHash('sha256').update(todaySeen.salt + String(ip)).digest('hex').slice(0, 16);
  if (!todaySeen.set.has(h)) { todaySeen.set.add(h); v.uniques++; }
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
const pct = (a, b) => (b ? `${((a / b) * 100).toFixed(1)} %` : '—');
const timeFmt = (ts) => new Intl.DateTimeFormat('fr-FR', { timeZone: TZ, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }).format(new Date(ts));
const maskPhone = (p) => (p ? String(p).replace(/^(\d{4})\d{3}(\d{3})$/, '$1•••$2') : '');

const ADMIN_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'X-Robots-Tag': 'noindex, nofollow',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'Strict-Transport-Security': 'max-age=31536000',
};

const CSS = `
*{box-sizing:border-box}body{margin:0;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#f4f6fa;color:#0f172a}
header{background:#0f172a;color:#fff;padding:14px 18px;display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap}
header b{font-size:16px}header form{margin:0}header button{background:#334155;color:#fff;border:0;border-radius:8px;padding:7px 12px;cursor:pointer}
main{max-width:1200px;margin:0 auto;padding:16px}
.tabs{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:14px}.tabs a{padding:7px 12px;border-radius:999px;background:#e2e8f0;color:#0f172a;text-decoration:none;font-size:13px;font-weight:600}.tabs a.on{background:#0f172a;color:#fff}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px;margin-bottom:16px}
.card{background:#fff;border:1px solid #e2e8f0;border-radius:14px;padding:14px}.card .l{font-size:11px;text-transform:uppercase;letter-spacing:.04em;color:#64748b;font-weight:700}.card .v{font-size:26px;font-weight:800;margin-top:4px}.card .s{font-size:12px;color:#64748b;margin-top:2px}
.box{background:#fff;border:1px solid #e2e8f0;border-radius:14px;padding:14px;margin-bottom:16px;overflow-x:auto}
h2{font-size:15px;margin:0 0 10px}table{width:100%;border-collapse:collapse;font-size:13px}th,td{text-align:left;padding:7px 8px;border-bottom:1px solid #eef2f7;white-space:nowrap}th{font-size:11px;text-transform:uppercase;color:#64748b}
.b{display:inline-block;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:700}.sent{background:#dcfce7;color:#166534}.failed{background:#fee2e2;color:#991b1b}.duplicate{background:#fef3c7;color:#92400e}.bot{background:#e2e8f0;color:#475569}.qa{background:#e0e7ff;color:#3730a3}
.warn{background:#fef2f2;border:1px solid #fecaca;color:#991b1b;padding:10px 12px;border-radius:10px;margin-bottom:14px;font-size:13px}
.ok{background:#f0fdf4;border:1px solid #bbf7d0;color:#166534;padding:10px 12px;border-radius:10px;margin-bottom:14px;font-size:13px}
.bars div{display:flex;align-items:center;gap:8px;font-size:12px;margin:3px 0}.bars span.bar{height:10px;background:#6366f1;border-radius:4px;display:inline-block}
.two{display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:16px}
.login{max-width:360px;margin:12vh auto;background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:24px}.login input{width:100%;padding:11px;border:1px solid #cbd5e1;border-radius:10px;font-size:15px;margin:10px 0}.login button{width:100%;padding:11px;border:0;border-radius:10px;background:#0f172a;color:#fff;font-weight:700;font-size:15px;cursor:pointer}
`;

const page = (title, body) =>
  `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>${esc(title)}</title><style>${CSS}</style></head><body>${body}</body></html>`;

function loginPage(msg) {
  return page('Kouzenti — Administration', `<form class="login" method="post" action="/admin/login">
    <b style="font-size:18px">Kouzenti — Administration</b>
    ${msg ? `<div class="warn" style="margin-top:12px">${esc(msg)}</div>` : ''}
    <input type="password" name="password" placeholder="Mot de passe" autocomplete="current-password" required autofocus>
    <button type="submit">Se connecter</button></form>`);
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
  if (!entries.length) return '<p style="color:#64748b;font-size:13px">Rien pour cette période.</p>';
  const top = entries.slice(0, max), peak = top[0][1];
  return `<div class="bars">${top.map(([k, n]) => `<div><span style="width:150px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(k)}</span><span class="bar" style="width:${Math.max(4, (n / peak) * 160)}px"></span><b>${n}</b></div>`).join('')}</div>`;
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
  for (const [d, v] of Object.entries(visits)) if (d >= from && d <= to) { views += v.views; uniques += v.uniques; }
  const days = [...new Set([...Object.keys(visits), ...inRange.map((o) => dayOf(o.ts))])].filter((d) => d >= from && d <= to).sort().reverse();
  for (const d of days) {
    const dayOrders = inRange.filter((o) => dayOf(o.ts) === d && o.status === 'sent');
    const v = visits[d] || { views: 0, uniques: 0 };
    dayRows.push(`<tr><td>${esc(d)}</td><td>${v.uniques}</td><td>${dayOrders.length}</td><td>${pct(dayOrders.length, v.uniques)}</td><td>${mad(dayOrders.reduce((a, o) => a + o.total, 0))}</td></tr>`);
  }

  const listSource = show === 'all' ? inRange : show === 'problems' ? inRange.filter((o) => o.status === 'failed' || o.status === 'duplicate') : sent;
  const rows = listSource.slice().reverse().slice(0, 300).map((o) => `<tr>
    <td>${timeFmt(o.ts)}</td><td><span class="b ${esc(o.status)}">${esc({ sent: 'Envoyée', failed: 'Échec', duplicate: 'Doublon', bot: 'Bot', qa: 'Test' }[o.status] || o.status)}</span></td>
    <td><b>${esc(o.orderNumber || '')}</b></td><td>${esc(o.name || '')}</td><td dir="ltr">${esc(o.phone || '')}</td><td>${esc(o.city || '')}</td>
    <td>${o.qty ? `${o.qty} × ` : ''}${o.total ? mad(o.total) : ''}</td><td>${esc(o.utmContent || o.utmCampaign || o.source || '')}</td><td style="color:#991b1b">${esc(o.error || '')}</td></tr>`).join('');

  const tab = (k) => `<a class="${k === key ? 'on' : ''}" href="/admin?p=${k}&s=${esc(show)}">${PERIODS[k]}</a>`;
  const stab = (k, label) => `<a class="${k === show ? 'on' : ''}" href="/admin?p=${key}&s=${k}">${label}</a>`;

  const alerts = [];
  if (!health.sanadokomConfigured) alerts.push('SANADOKOM_SECRET n\u2019est pas configuré : les commandes ne sont PAS envoyées à Sanadokom.');
  if (!storageOk) alerts.push(storageError);
  const lastFail = orders.slice().reverse().find((o) => o.status === 'failed');
  if (lastFail && Date.now() - lastFail.ts < 6 * 3600000) alerts.push(`Dernier échec d\u2019envoi vers Sanadokom : ${timeFmt(lastFail.ts)} (${lastFail.error || 'erreur'}). Ces clients doivent être rappelés.`);

  return page('Kouzenti — Tableau de bord', `
  <header><b>Kouzenti — Administration</b><form method="post" action="/admin/logout"><button>Déconnexion</button></form></header>
  <main>
    ${alerts.map((a) => `<div class="warn">${esc(a)}</div>`).join('') || `<div class="ok">Tout fonctionne : les commandes partent vers Sanadokom${storageOk ? ' et sont enregistrées ici' : ''}.</div>`}
    <div class="tabs">${Object.keys(PERIODS).map(tab).join('')}</div>
    <div class="grid">
      <div class="card"><div class="l">Visiteurs</div><div class="v">${uniques}</div><div class="s">${views} pages vues</div></div>
      <div class="card"><div class="l">Commandes</div><div class="v">${sent.length}</div><div class="s">${pieces} pièces</div></div>
      <div class="card"><div class="l">Taux de conversion</div><div class="v">${pct(sent.length, uniques)}</div><div class="s">commandes / visiteurs</div></div>
      <div class="card"><div class="l">Chiffre commandé</div><div class="v">${mad(revenue)}</div><div class="s">panier moyen ${sent.length ? mad(revenue / sent.length) : '—'}</div></div>
      <div class="card"><div class="l">Échecs d\u2019envoi</div><div class="v" style="color:${failed.length ? '#b91c1c' : 'inherit'}">${failed.length}</div><div class="s">à rappeler à la main</div></div>
      <div class="card"><div class="l">Bloqués</div><div class="v">${dup.length + bots.length}</div><div class="s">${dup.length} doublons · ${bots.length} bots</div></div>
    </div>
    <div class="two">
      <div class="box"><h2>Offres choisies</h2>${bars(count(sent, (o) => `${o.qty} pièce${o.qty > 1 ? 's' : ''} — ${mad(o.total)}`))}</div>
      <div class="box"><h2>Villes</h2>${bars(count(sent, (o) => o.city))}</div>
      <div class="box"><h2>Publicités (utm_content)</h2>${bars(count(sent, (o) => o.utmContent || o.source || 'sans pub'))}</div>
      <div class="box"><h2>Campagnes (utm_campaign)</h2>${bars(count(sent, (o) => o.utmCampaign || 'sans campagne'))}</div>
    </div>
    <div class="box"><h2>Par jour</h2><table><tr><th>Jour</th><th>Visiteurs</th><th>Commandes</th><th>Conversion</th><th>Chiffre</th></tr>${dayRows.join('') || '<tr><td colspan="5">Aucune donnée.</td></tr>'}</table></div>
    <div class="box"><h2>Commandes</h2>
      <div class="tabs">${stab('real', 'Envoyées')}${stab('problems', 'Échecs & doublons')}${stab('all', 'Tout')}</div>
      <table><tr><th>Date</th><th>État</th><th>N° Sanadokom</th><th>Client</th><th>Téléphone</th><th>Ville</th><th>Offre</th><th>Pub</th><th>Erreur</th></tr>${rows || '<tr><td colspan="9">Aucune commande pour cette période.</td></tr>'}</table>
      <p style="font-size:12px;color:#64748b">Le suivi (confirmation, livraison) se fait dans Sanadokom avec le N° de commande. Données gardées ${KEEP_DAYS} jours.</p>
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

module.exports = { handleAdmin, recordOrder, recordVisit, maskPhone };
