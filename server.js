/**
 * Smart Recording – Server HTTP Node.js
 * Servizio standalone di session recording (replica Hotjar Recordings)
 *
 * API:
 *   POST /api/sessions/start              → crea sessione
 *   POST /api/sessions/:id/events         → aggiunge eventi (batch)
 *   POST /api/sessions/:id/end            → chiude sessione
 *   GET  /api/sessions                    → lista sessioni (metadata)
 *   GET  /api/sessions/:id                → metadata sessione
 *   GET  /api/sessions/:id/events         → eventi completi per replay
 *   DELETE /api/sessions/:id              → elimina sessione
 *
 * Storage: flat file JSON in DATA_DIR
 * Avvia: node server.js
 * Env:   PORT (default 4000), DATA_DIR (default ./data), SESSION_TTL_DAYS (default 30)
 */

const http   = require('http');
const fs     = require('fs');
const path   = require('path');
const zlib   = require('zlib');
const crypto = require('crypto');
const { URL } = require('url');

const PORT         = process.env.PORT || 4000;
const DATA_DIR     = process.env.DATA_DIR || path.join(__dirname, 'data');
const PUB_DIR      = path.join(__dirname, 'public');
const TTL_DAYS     = parseInt(process.env.SESSION_TTL_DAYS || '30', 10);
const TTL_MS       = TTL_DAYS * 24 * 60 * 60 * 1000;

// ─── IP da escludere dal tracking (uso interno) ──────────────────────────────
const BLOCKED_IPS  = new Set(
  (process.env.BLOCKED_IPS || '93.42.206.228').split(',').map(s => s.trim()).filter(Boolean)
);

// ─── Autenticazione stateless (HMAC — sopravvive ai restart/redeploy) ────────
const AUTH_USER   = process.env.AUTH_USER || 'amtitalia';
const AUTH_PASS   = process.env.AUTH_PASS || 'smartrec2026?!?!';
const COOKIE_NAME = 'sr_session';
const TOKEN_TTL   = 90 * 24 * 60 * 60 * 1000; // 90 giorni

// Segreto derivato dalle credenziali — stabile tra i redeploy finché la password non cambia
const TOKEN_SECRET = crypto.createHash('sha256')
  .update(AUTH_USER + ':' + AUTH_PASS + ':sr2026')
  .digest();

function createToken() {
  const ts  = Date.now().toString();
  const sig = crypto.createHmac('sha256', TOKEN_SECRET).update(ts).digest('hex');
  return ts + '.' + sig;
}

function validateToken(token) {
  if (!token) return false;
  const dot = token.indexOf('.');
  if (dot === -1) return false;
  const ts  = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!ts || !sig) return false;
  const expected = crypto.createHmac('sha256', TOKEN_SECRET).update(ts).digest('hex');
  if (expected !== sig) return false;          // firma non valida
  if (Date.now() - parseInt(ts) > TOKEN_TTL)  return false; // scaduto
  return true;
}

function parseCookies(req) {
  const cookies = {};
  (req.headers.cookie || '').split(';').forEach(part => {
    const [k, ...v] = part.trim().split('=');
    if (k) cookies[k.trim()] = v.join('=').trim();
  });
  return cookies;
}

function isAuthenticated(req) {
  // 1. Cookie (accesso diretto da browser)
  const cookieToken = parseCookies(req)[COOKIE_NAME];
  if (validateToken(cookieToken)) return true;
  // 2. Authorization: Bearer TOKEN (iframe / localStorage)
  const auth = req.headers['authorization'] || '';
  if (auth.startsWith('Bearer ')) {
    const bearerToken = auth.slice(7).trim();
    if (validateToken(bearerToken)) return true;
  }
  return false;
}

// Route pubbliche (tracker + login + pagine HTML) — non richiedono autenticazione
// L'auth delle pagine HTML è gestita lato client con localStorage
function isPublicRoute(method, pathname) {
  if (method === 'OPTIONS')              return true;
  if (pathname === '/')                  return true;   // auth client-side
  if (pathname === '/login')             return true;
  if (pathname === '/api/login')         return true;
  if (pathname === '/api/logout')        return true;
  if (pathname === '/tracker.js')        return true;
  if (pathname === '/test.html')         return true;
  if (method === 'POST' && pathname === '/api/sessions/start')                  return true;
  if (method === 'POST' && /^\/api\/sessions\/[^/]+\/events$/.test(pathname))  return true;
  if (method === 'POST' && /^\/api\/sessions\/[^/]+\/end$/.test(pathname))     return true;
  if (method === 'POST' && /^\/api\/sessions\/[^/]+\/page$/.test(pathname))    return true;
  return false;
}

// ─── Cartelle dati ─────────────────────────────────────────────────────────
const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');
const CLIENTS_FILE  = path.join(DATA_DIR, 'clients.json');
const EVENTS_DIR    = path.join(DATA_DIR, 'events');

function initStorage() {
  if (!fs.existsSync(DATA_DIR))    fs.mkdirSync(DATA_DIR,    { recursive: true });
  if (!fs.existsSync(EVENTS_DIR))  fs.mkdirSync(EVENTS_DIR,  { recursive: true });
  if (!fs.existsSync(SESSIONS_FILE)) fs.writeFileSync(SESSIONS_FILE, '[]', 'utf8');
  if (!fs.existsSync(CLIENTS_FILE))  fs.writeFileSync(CLIENTS_FILE,  '[]', 'utf8');
  seedInitialClients();
  finalizeSessions();
}

// Legge INITIAL_CLIENTS da env e aggiunge i client mancanti (sopravvive ai deploy)
// Formato: JSON array, es. [{"siteId":"okkia","name":"Okkia"}]
function seedInitialClients() {
  const raw = process.env.INITIAL_CLIENTS;
  if (!raw) return;
  let seeds;
  try { seeds = JSON.parse(raw); } catch (e) { return; }
  if (!Array.isArray(seeds)) return;
  const clients = readClients();
  let changed = false;
  seeds.forEach(function (s) {
    const siteId = (s.siteId || '').trim().toLowerCase().replace(/\s+/g, '-');
    if (!siteId) return;
    if (clients.find(c => c.siteId === siteId)) return; // già presente
    clients.push({ id: generateId(), siteId, name: s.name || siteId, createdAt: Date.now() });
    changed = true;
    console.log('[SR] seeded client from env:', siteId);
  });
  if (changed) writeClients(clients);
}

// ─── Ciclo di vita sessione ──────────────────────────────────────────────────
// /end segnala solo che una pagina si è chiusa: la sessione resta aperta per
// END_GRACE_MS così la pagina successiva (stesso tab) continua la stessa sessione.
const END_GRACE_MS    = 2 * 60 * 1000;
const STALE_MS        = 30 * 60 * 1000;
const MIN_DURATION_MS = 60 * 1000;
const MAX_DURATION_MS = 90 * 60 * 1000;
const REOPEN_MS       = 30 * 60 * 1000;
// Tetto per sessione: oltre questi limiti il server non accetta più eventi e il tracker si ferma.
// Evita sessioni da decine di MB (tab lasciati aperti, navigazioni lunghissime).
const MAX_SESSION_EVENTS = parseInt(process.env.MAX_SESSION_EVENTS || '15000', 10);
const MAX_SESSION_MS     = parseInt(process.env.MAX_SESSION_MINUTES || '30', 10) * 60 * 1000;

function sessionOverLimit(s) {
  return (s.eventsCount || 0) >= MAX_SESSION_EVENTS || Date.now() - s.startTime >= MAX_SESSION_MS;
}

function lastActivity(s) {
  return Math.max(s.lastEventAt || 0, s.endedAt || 0, s.startTime || 0);
}

function effectiveDuration(s) {
  if (s.duration) return s.duration;
  if (s.lastEventAt && s.lastEventAt > s.startTime) return Math.min(s.lastEventAt - s.startTime, MAX_DURATION_MS);
  return null;
}

function applyAutoTags(s) {
  const autoTags = new Set(s.tags || []);
  if (s.rageClicks    > 0) autoTags.add('😡 Frustration');
  if (s.consoleErrors > 0) autoTags.add('🐞 Bug');
  if (s.uturns        > 0) autoTags.add('😕 Confusion');
  s.tags = Array.from(autoTags);
}

function applyMetrics(s, m) {
  if (!m) return;
  if (m.rageClicks    !== undefined) s.rageClicks    = m.rageClicks;
  if (m.consoleErrors !== undefined) s.consoleErrors = m.consoleErrors;
  if (m.uturns        !== undefined) s.uturns        = m.uturns;
  if (m.pagesVisited  !== undefined) s.pagesVisited  = m.pagesVisited;
  if (Array.isArray(m.pageList))     s.pageList      = m.pageList.slice(0, 50);
  if (Array.isArray(m.markers))      s.markers       = m.markers.slice(0, 1000);
  if (m.siteLang && !s.siteLang)     s.siteLang      = String(m.siteLang).slice(0, 20);
}

function finalizeSession(s) {
  const last = lastActivity(s);
  s.status   = 'completed';
  s.endTime  = last;
  // Senza attività registrata dopo l'avvio (sessioni create dal vecchio tracker) la durata
  // resta vuota: la recupera backfillDurations() dal file eventi.
  s.duration = last > s.startTime ? Math.min(last - s.startTime, MAX_DURATION_MS) : null;
  const rel = computeRelevance(s);
  s.relevanceScore = rel.relevanceScore;
  s.relevance      = rel.relevance;
  applyAutoTags(s);
}

// Chiude le sessioni inattive. Le sessioni sotto 1 minuto vengono scartate solo se
// il tracker ha inviato /end (stessa regola di prima: bot e uscite immediate).
function finalizeSessions() {
  const now = Date.now();
  const sessions = readSessions();
  let finalized = 0, discarded = 0;
  const keep = sessions.filter(s => {
    if (s.status !== 'recording') return true;
    const closedByTracker = s.endedAt && s.endedAt >= (s.lastEventAt || 0) - 5000;
    if (now - lastActivity(s) < (closedByTracker ? END_GRACE_MS : STALE_MS)) return true;
    finalizeSession(s);
    if (s.endedAt && s.duration !== null && s.duration < MIN_DURATION_MS) {
      deleteEventFile(s.id);
      discarded++;
      return false;
    }
    finalized++;
    return true;
  });
  if (!finalized && !discarded) return;
  writeSessions(keep);
  console.log(`[finalize] chiuse ${finalized} sessioni, scartate ${discarded} sotto 1 minuto`);
}

// ─── Manutenzione da riga di comando ─────────────────────────────────────────
// Il server tiene le sessioni in memoria, quindi le cancellazioni massive vanno fatte
// dal processo stesso: chi ha accesso al volume scrive DATA_DIR/maintenance.json e il
// server lo esegue entro un minuto, scrivendo l'esito in maintenance-result.json.
//   { "dryRun": true, "actions": [ { "type": "ttl" },
//     { "type": "delete", "siteId": "www.okkia.it", "rule": "long" | "lowNoSignal" } ] }
const MAINT_RULES = {
  // Tab lasciati aperti: oltre 30 minuti
  long: s => (effectiveDuration(s) || 0) > 30 * 60 * 1000,
  // Rilevanza bassa senza eventi business, rage click o errori JS
  lowNoSignal: s => (s.relevance || 'low') === 'low' && !s.rageClicks && !s.consoleErrors &&
    !(s.markers || []).some(m => m && m.type && m.type.indexOf('custom_') === 0),
};
const KEEP = s => s.starred || s.note || s.status === 'recording' ||
  (s.tags || []).some(t => !/Frustration|Bug|Confusion/.test(t));

function eventFileSize(id) {
  let b = 0;
  for (const f of [id + '.json.gz', id + '.json']) { try { b += fs.statSync(path.join(EVENTS_DIR, f)).size; } catch {} }
  return b;
}

function runMaintenance() {
  const reqFile = path.join(DATA_DIR, 'maintenance.json');
  if (!fs.existsSync(reqFile)) return;
  let job;
  try { job = JSON.parse(fs.readFileSync(reqFile, 'utf8')); }
  catch (e) { job = null; }
  fs.unlinkSync(reqFile);
  const result = { at: new Date().toISOString(), dryRun: !(job && job.dryRun === false), actions: [] };
  if (!job || !Array.isArray(job.actions)) {
    result.error = 'maintenance.json non valido';
  } else {
    for (const a of job.actions) {
      if (a.type === 'ttl') {
        const before = readSessions().length;
        if (!result.dryRun) cleanupExpiredSessions();
        result.actions.push({ type: 'ttl', removed: result.dryRun ? 'non eseguito (dryRun)' : before - readSessions().length });
        continue;
      }
      const rule = MAINT_RULES[a.rule];
      if (a.type !== 'delete' || !rule || !a.siteId) { result.actions.push({ action: a, error: 'azione non valida' }); continue; }
      const all = readSessions();
      const del = all.filter(s => s.siteId === a.siteId && rule(s) && !KEEP(s));
      const bytes = del.reduce((t, s) => t + eventFileSize(s.id), 0);
      if (!result.dryRun) {
        del.forEach(s => deleteEventFile(s.id));
        const ids = new Set(del.map(s => s.id));
        writeSessions(all.filter(s => !ids.has(s.id)));
      }
      result.actions.push({ type: 'delete', siteId: a.siteId, rule: a.rule, sessions: del.length, mb: Math.round(bytes / 1048576) });
    }
  }
  if (!result.dryRun) flushSessions();
  fs.writeFileSync(path.join(DATA_DIR, 'maintenance-result.json'), JSON.stringify(result, null, 2));
  console.log('[maintenance]', JSON.stringify(result));
}

// ─── Storage sessioni: in memoria, salvato su disco con debounce e scrittura atomica ─
let _sessions  = null;
let _saveTimer = null;

function readSessions() {
  if (_sessions) return _sessions;
  try {
    _sessions = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
    if (!Array.isArray(_sessions)) throw new Error('sessions.json non è un array');
  } catch (e) {
    if (fs.existsSync(SESSIONS_FILE)) {
      const backup = SESSIONS_FILE + '.corrupt-' + Date.now();
      fs.copyFileSync(SESSIONS_FILE, backup);
      console.error('[storage] sessions.json illeggibile, copia salvata in', backup, '-', e.message);
    }
    _sessions = [];
  }
  return _sessions;
}

function writeSessions(sessions) {
  _sessions = sessions;
  if (!_saveTimer) _saveTimer = setTimeout(flushSessions, 1500);
}

function flushSessions() {
  clearTimeout(_saveTimer);
  _saveTimer = null;
  if (!_sessions) return;
  const tmp = SESSIONS_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(_sessions), 'utf8');
  fs.renameSync(tmp, SESSIONS_FILE);
}

['SIGTERM', 'SIGINT'].forEach(sig => process.on(sig, () => {
  try { flushSessions(); } catch (e) { console.error('[storage] flush fallito:', e.message); }
  process.exit(0);
}));

function eventsFilePath(sessionId) {
  const gz   = path.join(EVENTS_DIR, `${sessionId}.json.gz`);
  const json = path.join(EVENTS_DIR, `${sessionId}.json`);
  // Preferisce .gz se esiste, altrimenti legacy .json
  if (fs.existsSync(gz))   return { file: gz,   compressed: true  };
  if (fs.existsSync(json)) return { file: json,  compressed: false };
  return { file: gz, compressed: true }; // default per nuovi file
}

function readEvents(sessionId) {
  const { file, compressed } = eventsFilePath(sessionId);
  if (!fs.existsSync(file)) return [];
  try {
    const raw = fs.readFileSync(file);
    const txt = compressed ? zlib.gunzipSync(raw).toString('utf8') : raw.toString('utf8');
    return JSON.parse(txt);
  } catch { return []; }
}

function appendEvents(sessionId, newEvents) {
  const existing = readEvents(sessionId);
  const merged   = existing.concat(newEvents);
  const gz       = path.join(EVENTS_DIR, `${sessionId}.json.gz`);
  // Migra legacy .json → .gz se esiste
  const legacyJson = path.join(EVENTS_DIR, `${sessionId}.json`);
  if (fs.existsSync(legacyJson)) fs.unlinkSync(legacyJson);
  fs.writeFileSync(gz, zlib.gzipSync(JSON.stringify(merged)));
  return merged.length;
}

// ─── Geo lookup (ip-api.com, asincrono) ─────────────────────────────────────
function geoLookup(ip) {
  return new Promise(resolve => {
    const clean = (ip || '').replace(/^::ffff:/, '');
    if (!clean || clean === '127.0.0.1' || clean === '::1' || clean.startsWith('192.168') || clean.startsWith('10.')) {
      return resolve({ country: '', countryName: '' });
    }
    const options = { hostname: 'ip-api.com', path: `/json/${clean}?fields=country,countryCode`, timeout: 2000 };
    const req = http.get(options, res => {
      let data = '';
      res.on('data', d => data += d);
      res.on('end', () => {
        try { const j = JSON.parse(data); resolve({ country: j.countryCode || '', countryName: j.country || '' }); }
        catch { resolve({ country: '', countryName: '' }); }
      });
    });
    req.on('error', () => resolve({ country: '', countryName: '' }));
    req.on('timeout', () => { req.destroy(); resolve({ country: '', countryName: '' }); });
  });
}

// ─── Rilevanza sessione ──────────────────────────────────────────────────────
function computeRelevance(session) {
  let score = 0;
  // Durata (max 25): 0-30s=0, 30s-2min crescente, >5min=25
  const mins = (session.duration || 0) / 60000;
  score += Math.min(mins / 5 * 25, 25);
  // Pagine visitate (max 20): ogni pagina vale 4pt
  score += Math.min((session.pagesVisited || 1) * 4, 20);
  // Rage click (max 30): alta priorità → frustrazione
  score += Math.min((session.rageClicks || 0) * 12, 30);
  // Errori console (max 15): bug tecnici
  score += Math.min((session.consoleErrors || 0) * 8, 15);
  // U-turn (max 10): confusione di navigazione
  score += Math.min((session.uturns || 0) * 5, 10);

  const pct   = Math.min(Math.round(score), 100);
  const level = pct >= 60 ? 'high' : pct >= 30 ? 'medium' : 'low';
  return { relevanceScore: pct, relevance: level };
}

function deleteEventFile(sessionId) {
  const gz   = path.join(EVENTS_DIR, `${sessionId}.json.gz`);
  const json = path.join(EVENTS_DIR, `${sessionId}.json`);
  if (fs.existsSync(gz))   fs.unlinkSync(gz);
  if (fs.existsSync(json)) fs.unlinkSync(json);
}

// ─── TTL cleanup (rispetta ttlDays per-cliente) ──────────────────────────────
function cleanupExpiredSessions() {
  const sessions = readSessions();
  const clients  = readClients();
  const clientMap = {};
  clients.forEach(c => { clientMap[c.siteId] = c; });

  const now = Date.now();
  const expired = sessions.filter(s => {
    const client  = clientMap[s.siteId];
    const days    = (client && client.ttlDays > 0) ? client.ttlDays : TTL_DAYS;
    const cutoff  = now - days * 24 * 60 * 60 * 1000;
    return s.startTime < cutoff;
  });
  if (!expired.length) return;

  expired.forEach(s => deleteEventFile(s.id));
  const expiredIds = new Set(expired.map(s => s.id));
  writeSessions(sessions.filter(s => !expiredIds.has(s.id)));
  console.log(`[TTL] Eliminate ${expired.length} sessioni scadute.`);
}

// Esegui all'avvio e poi ogni 24 ore
function scheduleTTL() {
  cleanupExpiredSessions();
  setInterval(cleanupExpiredSessions, 24 * 60 * 60 * 1000);
}

function readClients() {
  try { return JSON.parse(fs.readFileSync(CLIENTS_FILE, 'utf8')); }
  catch { return []; }
}

// ─── Dati derivati per lista, filtri e statistiche ───────────────────────────
function fmtBrowser(ua) {
  if (!ua) return 'n/d';
  if (/FBAN|FBAV|FB_IAB/i.test(ua))  return 'Facebook in-app';
  if (/Instagram/i.test(ua))         return 'Instagram in-app';
  if (/Firefox|FxiOS/i.test(ua))     return 'Firefox';
  if (/Edg/i.test(ua))               return 'Edge';
  if (/OPR|Opera/i.test(ua))         return 'Opera';
  if (/SamsungBrowser/i.test(ua))    return 'Samsung Internet';
  if (/Chrome|CriOS/i.test(ua))      return 'Chrome';
  if (/Safari/i.test(ua))            return 'Safari';
  return 'Altro';
}

function hostOf(u) {
  try { return new URL(u).hostname.replace(/^www\./, '').toLowerCase(); } catch { return ''; }
}

function pathOf(u) {
  try { return new URL(u).pathname; } catch { return String(u || '').split('?')[0]; }
}

const SEARCH_ENGINES = [
  [/(^|\.)google\./, 'Google'], [/(^|\.)bing\.com$/, 'Bing'], [/(^|\.)yahoo\./, 'Yahoo'],
  [/duckduckgo\.com$/, 'DuckDuckGo'], [/ecosia\.org$/, 'Ecosia'], [/(^|\.)yandex\./, 'Yandex'],
];
const SOCIAL_SITES = [
  [/facebook\.com$|fb\.com$|^l\.facebook|^lm\.facebook/, 'Meta'], [/instagram\.com$/, 'Meta'],
  [/^t\.co$|twitter\.com$|^x\.com$/, 'X'], [/linkedin\.com$|lnkd\.in$/, 'LinkedIn'],
  [/pinterest\./, 'Pinterest'], [/tiktok\.com$/, 'TikTok'], [/youtube\.com$|youtu\.be$/, 'YouTube'],
  [/reddit\.com$/, 'Reddit'],
];
const MAIL_SITES = /mail\.google\.com$|outlook\.(live|office)\.com$|mail\.yahoo\.com$|webmail/;

function channelFromName(name) {
  const s = (name || '').toLowerCase();
  if (!s) return '';
  if (/google|gads|adwords|youtube/.test(s))                                 return 'Google';
  if (/facebook|^fb|instagram|^ig$|meta/.test(s))                            return 'Meta';
  if (/bing|microsoft/.test(s))                                              return 'Bing';
  if (/tiktok/.test(s))                                                      return 'TikTok';
  if (/linkedin/.test(s))                                                    return 'LinkedIn';
  if (/pinterest/.test(s))                                                   return 'Pinterest';
  if (/newsletter|e-?mail|klaviyo|mailchimp|brevo|sendinblue|activecampaign|mailup/.test(s)) return 'Email';
  return s.charAt(0).toUpperCase() + s.slice(1, 30);
}

// Canale (Google, Meta, Direct…), tipologia (Paid, Organic, Social, Email, Referral, Direct) e campagna
function trafficSource(url, referrer) {
  const p = {};
  try { new URL(url).searchParams.forEach((v, k) => { p[k.toLowerCase()] = v; }); } catch {}
  const campaign = (p.utm_campaign || '').slice(0, 120);
  const src = (p.utm_source || '').toLowerCase();
  const med = (p.utm_medium || '').toLowerCase();

  if (p.gclid || p.gbraid || p.wbraid || p.gad_source || p.dclid) return { channel: 'Google', type: 'Paid', campaign };
  if (p.msclkid)  return { channel: 'Bing',     type: 'Paid', campaign };
  if (p.ttclid)   return { channel: 'TikTok',   type: 'Paid', campaign };
  if (p.li_fat_id) return { channel: 'LinkedIn', type: 'Paid', campaign };

  if (src || med) {
    const channel = channelFromName(src) || channelFromName(med) || 'Altro';
    let type = 'Referral';
    if (/e-?mail|newsletter/.test(med) || channel === 'Email')            type = 'Email';
    else if (/cpc|ppc|paid|cpm|cpv|display|retarget|affiliate|ads?\b/.test(med)) type = 'Paid';
    else if (/social|sm$|community/.test(med))                         type = 'Social';
    else if (/organic|seo/.test(med))                                  type = 'Organic';
    else if (!med && channel === 'Meta' && p.fbclid)                   type = 'Social';
    return { channel: channel === 'Email' ? 'Email' : channel, type, campaign };
  }
  if (p.fbclid) return { channel: 'Meta', type: 'Social', campaign };

  const ref = hostOf(referrer);
  if (ref && ref !== hostOf(url)) {
    for (const [re, name] of SEARCH_ENGINES) if (re.test(ref)) return { channel: name, type: 'Organic', campaign };
    for (const [re, name] of SOCIAL_SITES)   if (re.test(ref)) return { channel: name, type: 'Social',  campaign };
    if (MAIL_SITES.test(ref)) return { channel: 'Email', type: 'Email', campaign };
    return { channel: ref, type: 'Referral', campaign };
  }
  return { channel: 'Direct', type: 'Direct', campaign: '' };
}

// Eventi della sessione: comportamentali e di business, dai marker del tracker
const BEHAVIOR_EVENTS = { rage_click: 1, console_error: 1, uturn: 1, form_submit: 1 };
const _eventsCache = new WeakMap();

function sessionEvents(s) {
  const markers = s.markers || [];
  const cached = _eventsCache.get(s);
  if (cached && cached.ref === markers) return cached.names;
  const names = new Set();
  for (const m of markers) {
    if (!m || !m.type) continue;
    if (BEHAVIOR_EVENTS[m.type]) names.add(m.type);
    else if (m.type.indexOf('custom_') === 0) names.add(m.type.slice(7));
  }
  _eventsCache.set(s, { ref: markers, names });
  return names;
}

function primaryLang(l) { return String(l || '').toLowerCase().split(/[-_]/)[0]; }

const _derivedCache = new WeakMap();
function derived(s) {
  let d = _derivedCache.get(s);
  if (d && d.url === s.url && d.pl === s.pageList) return d;
  const pages   = (s.pageList || []).map(p => p.path || '');
  const exit    = (pages.length ? pages[pages.length - 1] : pathOf(s.url)).split('?')[0];
  const browserLang = primaryLang(s.language);
  const siteLang    = primaryLang(s.siteLang);
  d = {
    url: s.url, pl: s.pageList,
    source:   s.source || trafficSource(s.landingUrl || s.url, s.referrer),
    browser:  fmtBrowser(s.userAgent),
    exitPage: exit,
    pages,
    browserLang,
    siteLang,
    langMismatch: !!(browserLang && siteLang && browserLang !== siteLang),
  };
  _derivedCache.set(s, d);
  return d;
}

function isVisible(s) {
  return (s.eventsCount || 0) > 0 && (s.status === 'completed' || s.status === 'recording');
}

function listFilters(q) {
  const csv = k => (q.get(k) || '').split(',').map(x => x.trim()).filter(Boolean);
  const num = k => { const v = parseFloat(q.get(k)); return isNaN(v) ? null : v; };
  return {
    siteId:   q.get('siteId') || '',
    q:        (q.get('q') || '').toLowerCase().trim(),
    qf:       q.get('qf') || 'all',
    device:   q.get('device') || '',
    os:       q.get('os') || '',
    browser:  q.get('browser') || '',
    channel:  q.get('channel') || '',
    type:     q.get('type') || '',
    campaign: q.get('campaign') || '',
    tag:      q.get('tag') || '',
    viewed:   q.get('viewed') || '',
    starred:  q.get('starred') === '1',
    country:  q.get('country') || '',
    lang:     q.get('lang') || '',
    siteLang: q.get('siteLang') || '',
    langMismatch: q.get('langMismatch') === '1',
    relevance: q.get('relevance') || '',
    ev:       csv('ev'),
    nev:      csv('nev'),
    minDur:   num('minDur'),
    minPages: num('minPages'),
    from:     num('from'),
    to:       num('to'),
  };
}

function matchesSearch(s, d, q, qf) {
  const has = v => String(v || '').toLowerCase().indexOf(q) !== -1;
  if (qf === 'landing') return has(s.landingUrl || s.url);
  if (qf === 'pages')   return d.pages.some(has) || has(s.url);
  if (qf === 'exit')    return has(d.exitPage);
  if (qf === 'tags')    return (s.tags || []).some(has);
  if (qf === 'note')    return has(s.note);
  const evMatch = () => Array.from(sessionEvents(s)).some(has) ||
    (s.markers || []).some(m => m && (has(m.term) || has(m.item) || (m.type === 'console_error' && has(m.msg))));
  if (qf === 'events')  return evMatch();
  return has(s.landingUrl || s.url) || d.pages.some(has) || (s.tags || []).some(has) || has(s.note) ||
         has(d.source.campaign) || evMatch();
}

// skip: chiave di filtro da ignorare (per calcolare i facet "a parità degli altri filtri")
function matchSession(s, f, skip) {
  if (f.siteId && s.siteId !== f.siteId) return false;
  const d = derived(s);
  if (f.device   && skip !== 'device'   && s.deviceType !== f.device)       return false;
  if (f.os       && skip !== 'os'       && s.os !== f.os)                   return false;
  if (f.browser  && skip !== 'browser'  && d.browser !== f.browser)         return false;
  if (f.channel  && skip !== 'channel'  && d.source.channel !== f.channel)  return false;
  if (f.type     && skip !== 'type'     && d.source.type !== f.type)        return false;
  if (f.campaign && skip !== 'campaign' && d.source.campaign !== f.campaign) return false;
  if (f.tag      && skip !== 'tag'      && (s.tags || []).indexOf(f.tag) === -1) return false;
  if (f.country  && skip !== 'country'  && s.country !== f.country)         return false;
  if (f.lang     && skip !== 'lang'     && d.browserLang !== f.lang)        return false;
  if (f.siteLang && skip !== 'siteLang' && d.siteLang !== f.siteLang)       return false;
  if (f.relevance && skip !== 'relevance' && (s.relevance || 'low') !== f.relevance) return false;
  if (f.langMismatch && !d.langMismatch) return false;
  if (f.viewed === 'seen'   && !s.viewed) return false;
  if (f.viewed === 'unseen' &&  s.viewed) return false;
  if (f.starred && !s.starred) return false;
  if (f.ev.length || f.nev.length) {
    const evs = sessionEvents(s);
    if (skip !== 'ev' && f.ev.some(e => !evs.has(e))) return false;
    if (f.nev.some(e => evs.has(e))) return false;
  }
  if (f.minDur   !== null && (effectiveDuration(s) || 0) < f.minDur * 1000) return false;
  if (f.minPages !== null && (s.pagesVisited || 1) < f.minPages)            return false;
  if (f.from     !== null && s.startTime < f.from) return false;
  if (f.to       !== null && s.startTime > f.to)   return false;
  if (f.q && !matchesSearch(s, d, f.q, f.qf)) return false;
  return true;
}

const SORTERS = {
  startTime: s => s.startTime || 0,
  duration:  s => effectiveDuration(s) || 0,
  events:    s => s.eventsCount || 0,
  pages:     s => s.pagesVisited || 1,
  country:   s => (s.country || '').toLowerCase(),
  relevance: s => s.relevanceScore || 0,
};

function sortSessions(list, field, dir) {
  const key = SORTERS[field] || SORTERS.startTime;
  const mul = dir === 'asc' ? 1 : -1;
  return list.sort((a, b) => {
    const va = key(a), vb = key(b);
    if (va < vb) return -mul;
    if (va > vb) return  mul;
    return (b.startTime || 0) - (a.startTime || 0);
  });
}

function filteredSorted(q) {
  const f = listFilters(q);
  const list = readSessions().filter(s => isVisible(s) && matchSession(s, f));
  return { f, list: sortSessions(list, q.get('sort') || 'startTime', q.get('dir') || 'desc') };
}

function countBy(list, fn) {
  const m = {};
  for (const s of list) {
    const vals = fn(s);
    for (const v of (Array.isArray(vals) ? vals : [vals])) if (v) m[v] = (m[v] || 0) + 1;
  }
  return Object.entries(m).sort((a, b) => b[1] - a[1]).slice(0, 60);
}

function computeFacets(f) {
  const base = readSessions().filter(s => isVisible(s) && (!f.siteId || s.siteId === f.siteId));
  const facet = (key, fn) => countBy(base.filter(s => matchSession(s, f, key)), fn);
  return {
    device:   facet('device',   s => s.deviceType || 'desktop'),
    os:       facet('os',       s => s.os),
    browser:  facet('browser',  s => derived(s).browser),
    channel:  facet('channel',  s => derived(s).source.channel),
    type:     facet('type',     s => derived(s).source.type),
    campaign: facet('campaign', s => derived(s).source.campaign),
    tag:      facet('tag',      s => s.tags || []),
    country:  facet('country',  s => s.country),
    lang:     facet('lang',     s => derived(s).browserLang),
    siteLang: facet('siteLang', s => derived(s).siteLang),
    relevance: facet('relevance', s => s.relevance || 'low'),
    ev:       facet('ev',       s => Array.from(sessionEvents(s))),
    viewed:   facet('viewed',   s => s.viewed ? 'seen' : 'unseen'),
  };
}

function siteStats(siteId) {
  const all = readSessions().filter(s => isVisible(s) && (!siteId || s.siteId === siteId));
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const durs = all.map(effectiveDuration).filter(Boolean);
  return {
    total:       all.length,
    today:       all.filter(s => s.startTime >= today.getTime()).length,
    avgDuration: durs.length ? Math.round(durs.reduce((a, b) => a + b, 0) / durs.length) : 0,
    rageClicks:  all.reduce((a, s) => a + (s.rageClicks || 0), 0),
    unseen:      all.filter(s => !s.viewed).length,
  };
}

// Versione leggera per la lista: niente marker né elenco pagine
function sessionLite(s) {
  const d = derived(s);
  const lite = {};
  for (const k in s) if (k !== 'markers' && k !== 'pageList' && k !== 'tagMarkers') lite[k] = s[k];
  lite.duration     = effectiveDuration(s);
  if (s.status === 'recording' || lite.relevanceScore === undefined || lite.relevanceScore === null) {
    const rel = computeRelevance(Object.assign({}, s, { duration: lite.duration }));
    lite.relevanceScore = rel.relevanceScore;
    lite.relevance      = rel.relevance;
  }
  lite.source       = d.source;
  lite.browser      = d.browser;
  lite.exitPage     = d.exitPage;
  lite.landingUrl   = s.landingUrl || s.url;
  lite.langMismatch = d.langMismatch;
  lite.events       = Array.from(sessionEvents(s));
  lite.live         = s.status === 'recording' && !s.endedAt && Date.now() - lastActivity(s) < END_GRACE_MS;
  return lite;
}

function sessionFull(s) {
  return Object.assign({}, s, sessionLite(s), { markers: s.markers || [], pageList: s.pageList || [], tagMarkers: s.tagMarkers || [] });
}

// ─── Recupero durata delle sessioni chiuse senza /end (dati storici) ─────────
// Legge solo il primo e l'ultimo timestamp dal file eventi, in background.
function backfillDurations() {
  const queue = readSessions().filter(s => s.status === 'completed' && !s.duration && !s.durationChecked && (s.eventsCount || 0) > 0);
  if (!queue.length) return;
  console.log(`[backfill] calcolo durata per ${queue.length} sessioni`);
  let done = 0;
  const next = () => {
    const s = queue.shift();
    if (!s) {
      if (done) writeSessions(readSessions());
      console.log(`[backfill] durata recuperata per ${done} sessioni`);
      return;
    }
    s.durationChecked = true;
    const { file, compressed } = eventsFilePath(s.id);
    fs.readFile(file, (err, raw) => {
      if (err) return setImmediate(next);
      const parse = (e2, buf) => {
        if (!e2) {
          const txt = buf.toString('utf8');
          const first = /"timestamp":(\d+)/.exec(txt);
          const lastIdx = txt.lastIndexOf('"timestamp":');
          const last = lastIdx !== -1 ? /"timestamp":(\d+)/.exec(txt.slice(lastIdx)) : null;
          if (first && last) {
            const dur = Math.min(Math.max(+last[1] - +first[1], 0), MAX_DURATION_MS);
            if (dur > 0) {
              s.duration = dur;
              s.endTime  = s.startTime + dur;
              const rel = computeRelevance(s);
              s.relevanceScore = rel.relevanceScore;
              s.relevance      = rel.relevance;
              done++;
              if (done % 200 === 0) writeSessions(readSessions());
            }
          }
        }
        setImmediate(next);
      };
      if (compressed) zlib.gunzip(raw, parse); else parse(null, raw);
    });
  };
  next();
}

function writeClients(clients) {
  fs.writeFileSync(CLIENTS_FILE, JSON.stringify(clients, null, 2), 'utf8');
}


function generateId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

// ─── Body reader ────────────────────────────────────────────────────────────
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => { data += chunk; });
    req.on('end',  () => {
      try { resolve(data ? JSON.parse(data) : {}); }
      catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

// ─── MIME ────────────────────────────────────────────────────────────────────
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js':   'application/javascript',
  '.css':  'text/css',
  '.json': 'application/json',
  '.png':  'image/png',
  '.svg':  'image/svg+xml',
  '.ico':  'image/x-icon',
};

// ─── CORS headers ────────────────────────────────────────────────────────────
function setCORS(res) {
  res.setHeader('Access-Control-Allow-Origin',  '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
}

function json(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

// ─── Router ─────────────────────────────────────────────────────────────────
async function router(req, res) {
  setCORS(res);

  // Preflight CORS
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  const parsed   = new URL(req.url, `http://localhost`);
  const pathname = parsed.pathname;
  const method   = req.method;

  // ── POST /api/login ───────────────────────────────────────────────────────
  if (method === 'POST' && pathname === '/api/login') {
    const body = await readBody(req);
    if (body.username === AUTH_USER && body.password === AUTH_PASS) {
      const token   = createToken(); // firmato HMAC, nessuno stato server necessario
      const isHttps = req.headers['x-forwarded-proto'] === 'https' || req.socket?.encrypted;
      const flags   = isHttps ? 'HttpOnly; SameSite=None; Secure' : 'HttpOnly; SameSite=Lax';
      res.setHeader('Set-Cookie', `${COOKIE_NAME}=${token}; Path=/; ${flags}`);
      json(res, 200, { ok: true, token }); // token in body per localStorage (iframe)
    } else {
      json(res, 401, { ok: false, error: 'Credenziali non valide' });
    }
    return;
  }

  // ── POST /api/logout ──────────────────────────────────────────────────────
  if (method === 'POST' && pathname === '/api/logout') {
    // Token HMAC: basta cancellare cookie e localStorage lato client
    const isHttps = req.headers['x-forwarded-proto'] === 'https' || req.socket?.encrypted;
    const flags   = isHttps ? 'HttpOnly; SameSite=None; Secure' : 'HttpOnly; SameSite=Lax';
    res.setHeader('Set-Cookie', `${COOKIE_NAME}=; Path=/; ${flags}; Max-Age=0`);
    json(res, 200, { ok: true });
    return;
  }

  // ── Auth guard — solo per chiamate API, non per pagine HTML ──────────────
  // Le pagine HTML (index.html, login.html) sono pubbliche:
  // l'auth è gestita client-side con localStorage + Bearer token
  if (!isPublicRoute(method, pathname) && !isAuthenticated(req)) {
    json(res, 401, { error: 'unauthorized' });
    return;
  }

  // ── GET /login → serve login.html ────────────────────────────────────────
  if (method === 'GET' && pathname === '/login') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    fs.createReadStream(path.join(PUB_DIR, 'login.html')).pipe(res);
    return;
  }

  // ── POST /api/sessions/start ──────────────────────────────────────────────
  if (method === 'POST' && pathname === '/api/sessions/start') {
    const clientIp = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '';
    const cleanIp  = clientIp.replace(/^::ffff:/, '');
    if (BLOCKED_IPS.has(cleanIp)) {
      json(res, 200, { ok: false, reason: 'blocked_ip' });
      return;
    }

    const body     = await readBody(req);
    const sessions = readSessions();
    const id       = body.sessionId || generateId();

    // Stesso tab, nuova pagina: continua la sessione (anche se chiusa da poco).
    // url resta la landing: le pagine successive sono in pageList.
    const existing = sessions.find(s => s.id === id);
    if (existing && sessionOverLimit(existing) && Date.now() - lastActivity(existing) < REOPEN_MS) {
      json(res, 200, { ok: false, reason: 'session_limit' });
      return;
    }
    if (existing && (existing.status === 'recording' || Date.now() - lastActivity(existing) < REOPEN_MS)) {
      existing.status = 'recording';
      delete existing.endedAt;
      if (body.siteLang && !existing.siteLang) existing.siteLang = String(body.siteLang).slice(0, 20);
      writeSessions(sessions);
      json(res, 200, { ok: true, sessionId: id, continuing: true });
      return;
    }
    const finalId = existing ? generateId() : id;

    const siteId  = body.siteId || 'default';
    const clients = readClients();
    const client  = clients.find(c => c.siteId === siteId);
    if (!client) {
      // Cliente non registrato: ignora silenziosamente (il tracker non deve crashare)
      json(res, 200, { ok: false, reason: 'unknown_site' });
      return;
    }

    // Sample rate server-side (es. 10% → scarta 90% delle sessioni in arrivo)
    const sampleRate = client.sampleRate !== undefined ? client.sampleRate : 100;
    if (sampleRate < 100 && Math.random() * 100 > sampleRate) {
      json(res, 200, { ok: false, reason: 'sampled_out' });
      return;
    }

    // Limite massimo sessioni giornaliere per cliente
    if (client.maxSessions > 0) {
      const todayStart = new Date(); todayStart.setHours(0,0,0,0);
      const clientCount = sessions.filter(s => s.siteId === siteId && s.startTime >= todayStart.getTime()).length;
      if (clientCount >= client.maxSessions) {
        json(res, 200, { ok: false, reason: 'limit_reached' });
        return;
      }
    }

    const session = {
      id: finalId,
      siteId,
      startTime:      Date.now(),
      endTime:        null,
      duration:       null,
      url:            body.url            || '',
      landingUrl:     body.url            || '',
      referrer:       body.referrer       || '',
      source:         trafficSource(body.url || '', body.referrer || ''),
      siteLang:       String(body.siteLang || '').slice(0, 20),
      userAgent:      body.userAgent      || '',
      viewport:       body.viewport       || {},
      deviceType:     body.deviceType     || 'desktop',
      os:             body.os             || '',
      language:       body.language       || '',
      timezone:       body.timezone       || '',
      connectionType: body.connectionType || '',
      pixelRatio:     body.pixelRatio     || 1,
      eventsCount:    0,
      status:         'recording',
      // Comportamentali (aggiornati a /end)
      country:        '',
      countryName:    '',
      pagesVisited:   1,
      rageClicks:     0,
      consoleErrors:  0,
      uturns:         0,
      relevanceScore: 0,
      relevance:      'low',
      markers:        [],
    };

    sessions.push(session);
    writeSessions(sessions);
    json(res, 200, { ok: true, sessionId: finalId });

    // Geo lookup asincrono (non blocca la risposta)
    geoLookup(cleanIp).then(geo => {
      if (!geo.country) return;
      const ss = readSessions();
      const ix = ss.findIndex(s => s.id === finalId);
      if (ix !== -1) { ss[ix].country = geo.country; ss[ix].countryName = geo.countryName; writeSessions(ss); }
    }).catch(() => {});
    return;
  }

  // ── POST /api/sessions/:id/events ─────────────────────────────────────────
  const eventsMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/events$/);
  if (method === 'POST' && eventsMatch) {
    const id       = eventsMatch[1];
    const body     = await readBody(req);
    const events   = body.events || [];
    const sessions = readSessions();
    const idx      = sessions.findIndex(s => s.id === id);

    if (idx === -1) { json(res, 404, { error: 'session not found' }); return; }

    const s = sessions[idx];
    applyMetrics(s, body.meta);
    if (sessionOverLimit(s)) {
      s.limitReached = true;
      writeSessions(sessions);
      json(res, 200, { ok: false, reason: 'session_limit', total: s.eventsCount || 0 });
      return;
    }
    const room  = MAX_SESSION_EVENTS - (s.eventsCount || 0);
    const total = events.length ? appendEvents(id, events.slice(0, room)) : (s.eventsCount || 0);
    s.eventsCount = total;
    s.lastEventAt = Date.now();
    if (s.status === 'completed' && Date.now() - (s.endTime || 0) < REOPEN_MS) s.status = 'recording';
    writeSessions(sessions);
    json(res, 200, { ok: true, total });
    return;
  }

  // ── POST /api/sessions/:id/page (nuova pagina, stessa sessione) ─────────────
  const pageMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/page$/);
  if (method === 'POST' && pageMatch) {
    const id       = pageMatch[1];
    const body     = await readBody(req);
    const sessions = readSessions();
    const idx      = sessions.findIndex(s => s.id === id);
    if (idx === -1) { json(res, 404, { error: 'session not found' }); return; }
    sessions[idx].url    = body.url || sessions[idx].url;
    sessions[idx].status = 'recording';
    sessions[idx].pagesVisited = (sessions[idx].pagesVisited || 1) + 1;
    writeSessions(sessions);
    json(res, 200, { ok: true });
    return;
  }

  // ── POST /api/sessions/:id/end ────────────────────────────────────────────
  const endMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/end$/);
  if (method === 'POST' && endMatch) {
    const id       = endMatch[1];
    const body     = await readBody(req);
    const sessions = readSessions();
    const idx      = sessions.findIndex(s => s.id === id);

    if (idx === -1) { json(res, 404, { error: 'session not found' }); return; }

    // La pagina si è chiusa: la sessione resta aperta per END_GRACE_MS in attesa
    // di un'eventuale pagina successiva; la chiude finalizeSessions().
    const s = sessions[idx];
    s.endedAt = Date.now();
    applyMetrics(s, body);
    writeSessions(sessions);
    json(res, 200, { ok: true });
    return;
  }

  // ── GET /api/clients ──────────────────────────────────────────────────────
  if (method === 'GET' && pathname === '/api/clients') {
    const clients  = readClients();
    const sessions = readSessions();
    const today    = new Date(); today.setHours(0, 0, 0, 0);
    const counts   = {};
    sessions.forEach(s => {
      const c = counts[s.siteId] || (counts[s.siteId] = { total: 0, today: 0, lastSeen: 0 });
      if (s.startTime >= today.getTime()) c.today++;
      if (!isVisible(s)) return;
      c.total++;
      c.lastSeen = Math.max(c.lastSeen, s.startTime || 0);
    });
    const enriched = clients.map(c => {
      const k = counts[c.siteId] || { total: 0, today: 0, lastSeen: 0 };
      return { ...c, sessionCount: k.total, todayCount: k.today, lastSeen: k.lastSeen || null };
    });
    json(res, 200, enriched.sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0)));
    return;
  }

  // ── POST /api/clients ─────────────────────────────────────────────────────
  if (method === 'POST' && pathname === '/api/clients') {
    const body    = await readBody(req);
    const siteId  = (body.siteId || '').trim().toLowerCase().replace(/\s+/g, '-');
    if (!siteId)  { json(res, 400, { error: 'siteId obbligatorio' }); return; }
    const clients = readClients();
    if (clients.find(c => c.siteId === siteId)) {
      json(res, 409, { error: 'siteId già esistente' }); return;
    }
    const client = { id: generateId(), siteId, name: body.name || siteId, createdAt: Date.now() };
    clients.push(client);
    writeClients(clients);
    json(res, 201, client);
    return;
  }

  // ── PATCH /api/clients/:id ────────────────────────────────────────────────
  const patchClientMatch = pathname.match(/^\/api\/clients\/([^/]+)$/);
  if (method === 'PATCH' && patchClientMatch) {
    const id      = patchClientMatch[1];
    const body    = await readBody(req);
    const clients = readClients();
    const idx     = clients.findIndex(c => c.id === id);
    if (idx === -1) { json(res, 404, { error: 'not found' }); return; }
    if (body.name        !== undefined) clients[idx].name        = body.name;
    if (body.maxSessions !== undefined) clients[idx].maxSessions = Number(body.maxSessions) || 0;
    if (body.ttlDays     !== undefined) clients[idx].ttlDays     = Number(body.ttlDays)     || 0;
    if (body.sampleRate  !== undefined) clients[idx].sampleRate  = Math.min(100, Math.max(1, Number(body.sampleRate) || 100));
    writeClients(clients);
    // Una conservazione più breve ha effetto subito, senza aspettare il giro giornaliero
    if (body.ttlDays !== undefined) setImmediate(cleanupExpiredSessions);
    json(res, 200, clients[idx]);
    return;
  }

  // ── DELETE /api/clients/:id ───────────────────────────────────────────────
  const delClientMatch = pathname.match(/^\/api\/clients\/([^/]+)$/);
  if (method === 'DELETE' && delClientMatch) {
    const id      = delClientMatch[1];
    const clients = readClients();
    const client  = clients.find(c => c.id === id);
    if (!client) { json(res, 404, { error: 'not found' }); return; }
    writeClients(clients.filter(c => c.id !== id));
    json(res, 200, { ok: true });
    return;
  }

  // ── GET /api/sessions (paginata, filtri e ordinamento su tutto l'archivio) ──
  if (method === 'GET' && pathname === '/api/sessions') {
    const q        = parsed.searchParams;
    const pageSize = Math.min(Math.max(parseInt(q.get('pageSize') || '50', 10) || 50, 1), 200);
    const { f, list } = filteredSorted(q);
    const pages    = Math.max(1, Math.ceil(list.length / pageSize));
    const page     = Math.min(Math.max(parseInt(q.get('page') || '1', 10) || 1, 1), pages);
    json(res, 200, {
      items:    list.slice((page - 1) * pageSize, page * pageSize).map(sessionLite),
      total:    list.length,
      page,
      pageSize,
      pages,
      facets:   q.get('facets') === '0' ? null : computeFacets(f),
      stats:    siteStats(f.siteId),
    });
    return;
  }

  // ── GET /api/stats ────────────────────────────────────────────────────────
  if (method === 'GET' && pathname === '/api/stats') {
    const siteId = parsed.searchParams.get('siteId') || '';
    const all    = readSessions().filter(s => isVisible(s) && (!siteId || s.siteId === siteId));
    const week   = Date.now() - 7 * 86400000;
    const hours  = new Array(24).fill(0);
    all.forEach(s => { hours[new Date(s.startTime).getHours()]++; });
    const base   = siteStats(siteId);
    json(res, 200, Object.assign(base, {
      week:        all.filter(s => s.startTime > week).length,
      totalEvents: all.reduce((a, s) => a + (s.eventsCount || 0), 0),
      hours,
      devices:     countBy(all, s => s.deviceType || 'desktop'),
      browsers:    countBy(all, s => derived(s).browser),
      oses:        countBy(all, s => s.os || 'n/d'),
      langs:       countBy(all, s => derived(s).browserLang || 'n/d'),
      sources:     countBy(all, s => { const x = derived(s).source; return x.channel === x.type ? x.channel : x.channel + ' · ' + x.type; }),
      topPages:    countBy(all, s => pathOf(s.landingUrl || s.url)).slice(0, 8),
      langMismatch: all.filter(s => derived(s).langMismatch).length,
    }));
    return;
  }

  // ── POST /api/sessions/viewed (segna come viste in blocco) ────────────────
  if (method === 'POST' && pathname === '/api/sessions/viewed') {
    const body = await readBody(req);
    const ids  = new Set(Array.isArray(body.ids) ? body.ids.slice(0, 50000) : []);
    const sessions = readSessions();
    let n = 0;
    sessions.forEach(s => { if (ids.has(s.id) && !s.viewed) { s.viewed = true; s.viewedAt = Date.now(); n++; } });
    if (n) writeSessions(sessions);
    json(res, 200, { ok: true, updated: n });
    return;
  }

  // ── GET /api/sessions/:id/neighbors (precedente/successiva con gli stessi filtri) ─
  const neighborsMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/neighbors$/);
  if (method === 'GET' && neighborsMatch) {
    const { list } = filteredSorted(parsed.searchParams);
    const i = list.findIndex(s => s.id === neighborsMatch[1]);
    json(res, 200, {
      index: i,
      total: list.length,
      prev:  i > 0 ? list[i - 1].id : null,
      next:  i !== -1 && i < list.length - 1 ? list[i + 1].id : null,
    });
    return;
  }

  // ── GET /api/sessions/:id/events ──────────────────────────────────────────
  const getEventsMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/events$/);
  if (method === 'GET' && getEventsMatch) {
    const id = getEventsMatch[1];
    json(res, 200, readEvents(id));
    return;
  }

  // ── GET /api/sessions/:id ─────────────────────────────────────────────────
  const getSessionMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);
  if (method === 'GET' && getSessionMatch) {
    const id      = getSessionMatch[1];
    const session = readSessions().find(s => s.id === id);
    if (!session) { json(res, 404, { error: 'not found' }); return; }
    json(res, 200, sessionFull(session));
    return;
  }

  // ── PATCH /api/sessions/:id (tags, starred, note) ────────────────────────
  const patchMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);
  if (method === 'PATCH' && patchMatch) {
    const id       = patchMatch[1];
    const body     = await readBody(req);
    const sessions = readSessions();
    const idx      = sessions.findIndex(s => s.id === id);
    if (idx === -1) { json(res, 404, { error: 'not found' }); return; }
    if (body.tags       !== undefined) sessions[idx].tags       = body.tags;
    if (body.tagMarkers !== undefined) sessions[idx].tagMarkers = body.tagMarkers;
    if (body.starred    !== undefined) sessions[idx].starred    = body.starred;
    if (body.note       !== undefined) sessions[idx].note       = body.note;
    if (body.viewed     !== undefined) { sessions[idx].viewed = !!body.viewed; sessions[idx].viewedAt = body.viewed ? Date.now() : null; }
    writeSessions(sessions);
    json(res, 200, sessionLite(sessions[idx]));
    return;
  }

  // ── DELETE /api/sessions (elimina tutto, opz. filtro ?siteId=) ──────────
  if (method === 'DELETE' && pathname === '/api/sessions') {
    if (!isAuthenticated(req)) { json(res, 401, { error: 'unauthorized' }); return; }
    const qSiteId  = new URL('http://x' + req.url).searchParams.get('siteId');
    const sessions = readSessions();
    const toDelete = qSiteId ? sessions.filter(s => s.siteId === qSiteId) : sessions;
    const keep     = qSiteId ? sessions.filter(s => s.siteId !== qSiteId) : [];
    toDelete.forEach(s => deleteEventFile(s.id));
    writeSessions(keep);
    json(res, 200, { ok: true, deleted: toDelete.length });
    return;
  }

  // ── DELETE /api/sessions/by-date (range di date per siteId) ─────────────
  if (method === 'DELETE' && pathname === '/api/sessions/by-date') {
    const body     = await readBody(req);
    const siteId   = body.siteId;
    const fromTs   = Number(body.from) || 0;
    const toTs     = Number(body.to)   || Date.now();
    if (!siteId) { json(res, 400, { error: 'siteId obbligatorio' }); return; }
    const sessions = readSessions();
    const toDelete = sessions.filter(s => s.siteId === siteId && s.startTime >= fromTs && s.startTime <= toTs);
    const keep     = sessions.filter(s => !(s.siteId === siteId && s.startTime >= fromTs && s.startTime <= toTs));
    toDelete.forEach(s => deleteEventFile(s.id));
    writeSessions(keep);
    json(res, 200, { ok: true, deleted: toDelete.length });
    return;
  }

  // ── DELETE /api/sessions/:id ──────────────────────────────────────────────
  const delMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);
  if (method === 'DELETE' && delMatch) {
    const id       = delMatch[1];
    const sessions = readSessions();
    const filtered = sessions.filter(s => s.id !== id);
    if (filtered.length === sessions.length) { json(res, 404, { error: 'not found' }); return; }
    writeSessions(filtered);
    deleteEventFile(id);
    json(res, 200, { ok: true });
    return;
  }

  // ── Serve file statici ────────────────────────────────────────────────────
  let filePath = pathname === '/' ? '/index.html' : pathname;
  filePath = path.join(PUB_DIR, filePath);

  // Sicurezza: blocca path traversal
  if (!filePath.startsWith(PUB_DIR)) {
    json(res, 403, { error: 'forbidden' });
    return;
  }

  if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
    const ext  = path.extname(filePath);
    const mime = MIME[ext] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': mime });
    fs.createReadStream(filePath).pipe(res);
    return;
  }

  json(res, 404, { error: 'not found' });
}

// ─── Avvio ───────────────────────────────────────────────────────────────────
initStorage();
scheduleTTL();
setInterval(finalizeSessions, 60 * 1000);
setInterval(() => { try { runMaintenance(); } catch (e) { console.error('[maintenance]', e.message); } }, 30 * 1000);
setTimeout(backfillDurations, 10 * 1000);
setInterval(backfillDurations, 30 * 60 * 1000);

// Log diagnostico: verifica volume montato correttamente
console.log('[startup] DATA_DIR =', DATA_DIR);
console.log('[startup] clients.json =', fs.existsSync(CLIENTS_FILE) ? fs.readFileSync(CLIENTS_FILE, 'utf8').slice(0, 200) : 'NOT FOUND');
console.log('[startup] sessions count =', (function(){ try { return JSON.parse(fs.readFileSync(SESSIONS_FILE,'utf8')).length; } catch(e){ return 'ERROR: '+e.message; } })());

const server = http.createServer(async (req, res) => {
  try {
    await router(req, res);
  } catch (err) {
    console.error('[Error]', err.message);
    if (!res.headersSent) json(res, 500, { error: 'internal server error' });
  }
});

server.listen(PORT, () => {
  console.log(`[Smart Recording] Server avviato su http://localhost:${PORT}`);
  console.log(`[Smart Recording] Dashboard: http://localhost:${PORT}/`);
  console.log(`[Smart Recording] Tracker:   http://localhost:${PORT}/tracker.js`);
});
