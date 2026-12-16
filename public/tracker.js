/**
 * Smart Recording – Tracker v3
 * Rileva: rage click, u-turn, errori console, navigazione SPA e multi-pagina
 *
 * Uso base:
 *   window.SmartRecordingConfig = { siteId: 'mio-sito' };
 *   <script src="https://smart-recording.../tracker.js"></script>
 *
 * API pubblica:
 *   SmartRecording.track('event_name', { ...payload })  // evento custom
 *
 * Eventi di business automatici (nessun codice sul sito):
 *   - dataLayer GA4/GTM: add_to_cart, begin_checkout, add_payment_info, purchase, search, sign_up…
 *   - aggiunta al carrello via fetch/XHR o form (Shopify, WooCommerce, Magento, PrestaShop)
 *   - invio form: ricerca (con testo cercato), newsletter, assistenza, contatti, generico
 *   SmartRecording.stop()
 *   SmartRecording.getSessionId()
 */
try { (function () {
  'use strict';

  var cfg            = window.SmartRecordingConfig || {};
  var SERVER_URL     = (cfg.serverUrl    || 'http://localhost:4000').replace(/\/$/, '');
  var SITE_ID        = cfg.siteId        || 'default';
  var MASK_INPUTS    = cfg.maskInputs   !== false;
  var FLUSH_INTERVAL = cfg.flushInterval || 5000;
  var FLUSH_BATCH    = cfg.flushBatch   || 50;
  var SAMPLE_RATE    = cfg.sampleRate    !== undefined ? parseFloat(cfg.sampleRate)    : 1.0;
  var COOLDOWN_HOURS = cfg.cooldownHours !== undefined ? parseFloat(cfg.cooldownHours) : 0;
  var MAX_EVENTS     = 15000;  // cap eventi per pagina (il server applica anche un tetto per sessione)
  var emittedCount   = 0;
  var IDLE_TIMEOUT   = 30 * 60 * 1000; // 30 min inattività = chiudi sessione

  // ── Session ID persistente per navigazioni multi-pagina (stesso tab) ────────
  var _SID_KEY      = '__sr_sid_' + SITE_ID;
  var _MET_KEY      = '__sr_met_' + SITE_ID;
  var _storedId     = sessionStorage.getItem(_SID_KEY);
  var _continuing   = !!_storedId;                        // true = continuazione di una sessione
  var SESSION_ID    = _storedId || generateId();
  if (!_storedId) sessionStorage.setItem(_SID_KEY, SESSION_ID);

  // Carica metriche cumulative dalle pagine precedenti (se continuazione)
  var _saved        = _continuing ? (function () {
    try { return JSON.parse(sessionStorage.getItem(_MET_KEY) || 'null'); } catch(e) { return null; }
  })() : null;

  function shouldRecord() {
    if (_continuing) return true;   // già deciso al caricamento della prima pagina
    if (Math.random() > SAMPLE_RATE) return false;
    if (COOLDOWN_HOURS > 0) {
      var key  = '__sr_last_' + SITE_ID;
      var last = parseInt(localStorage.getItem(key) || '0', 10);
      var now  = Date.now();
      if (last && (now - last) < COOLDOWN_HOURS * 3600 * 1000) return false;
      localStorage.setItem(key, String(now));
    }
    return true;
  }

  if (window.__smartRecordingActive) return;
  window.__smartRecordingActive = true;

  function generateId() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  var events         = [];
  var flushTimer     = null;
  var stopFn         = null;
  var sessionStarted = false;
  var sessionReady   = false; // true solo dopo conferma dal server

  // ── Metriche comportamentali (cumulative tra pagine) ─────────────────────────
  var rageClicks    = _saved ? _saved.rageClicks    : 0;
  var consoleErrors = _saved ? _saved.consoleErrors : 0;
  var uturns        = _saved ? _saved.uturns        : 0;
  var pageList      = _saved ? _saved.pageList      : [];   // { path, time }[]
  var markers       = _saved ? _saved.markers       : [];   // { type, t, ... }[]

  // Timestamp di inizio sessione (originale, non resettato ad ogni pagina)
  var SESSION_START_TS = _saved ? _saved.startTs : null;

  function relTime() {
    return SESSION_START_TS ? Date.now() - SESSION_START_TS : 0;
  }

  var metaDirty = true;
  function addMarker(type, payload) {
    if (markers.length >= 1000) return;
    markers.push(Object.assign({ type: type, t: relTime() }, payload || {}));
    metaDirty = true;
  }

  // Evento di business: nome normalizzato, proprietà solo primitive e brevi, niente doppioni ravvicinati
  var lastBiz = {};
  function trackBusiness(name, props) {
    name = String(name || '').toLowerCase().replace(/[^a-z0-9_]+/g, '_').slice(0, 40);
    if (!name) return;
    var now = Date.now();
    if (lastBiz[name] && now - lastBiz[name] < 1500) return;
    lastBiz[name] = now;
    var clean = {};
    if (props && typeof props === 'object') {
      Object.keys(props).slice(0, 8).forEach(function (k) {
        var v = props[k];
        if (typeof v === 'string') clean[k] = v.slice(0, 100);
        else if (typeof v === 'number' || typeof v === 'boolean') clean[k] = v;
      });
    }
    addMarker('custom_' + name, clean);
  }

  // ── Pagina corrente ──────────────────────────────────────────────────────────
  var currentPath = window.location.pathname + window.location.search;
  var lastPath    = pageList.length ? pageList[pageList.length - 1].path : null;
  if (currentPath !== lastPath) {
    pageList.push({ path: currentPath, time: Date.now() });
    if (_continuing) addMarker('page_change', { path: currentPath });
  }

  // ── Rage click (3+ click in <700ms entro 30px) ─────────────────────────────
  var clickHistory = [];
  function onDocClick(e) {
    var now = Date.now();
    clickHistory = clickHistory.filter(function (c) { return now - c.time < 700; });
    clickHistory.push({ time: now, x: e.clientX, y: e.clientY });
    var nearby = clickHistory.filter(function (c) {
      return Math.sqrt(Math.pow(c.x - e.clientX, 2) + Math.pow(c.y - e.clientY, 2)) < 30;
    });
    if (nearby.length >= 3) {
      rageClicks++;
      metaDirty = true;
      addMarker('rage_click', { x: Math.round(e.clientX), y: Math.round(e.clientY) });
    }
  }
  document.addEventListener('click', onDocClick, true);

  // ── Navigazione SPA (pushState / popstate) ──────────────────────────────────
  var lastNavTime = Date.now();

  function onPageChange(newPath) {
    var now  = Date.now();
    var prev = pageList.length ? pageList[pageList.length - 1].path : null;
    if (newPath === prev) return;

    var recentPaths = pageList.slice(-5).map(function (p) { return p.path; });
    if (recentPaths.indexOf(newPath) !== -1 && (now - lastNavTime) < 30000) {
      uturns++;
      metaDirty = true;
      addMarker('uturn', { from: prev, to: newPath });
    }

    pageList.push({ path: newPath, time: now });
    addMarker('page_change', { path: newPath });
    lastNavTime = now;
    checkSearchUrl();
  }

  function wrapHistory(method) {
    var orig = history[method];
    history[method] = function () {
      orig.apply(history, arguments);
      onPageChange(window.location.pathname + window.location.search);
    };
  }
  wrapHistory('pushState');
  wrapHistory('replaceState');
  window.addEventListener('popstate', function () {
    onPageChange(window.location.pathname + window.location.search);
  });

  // ── Console errors ──────────────────────────────────────────────────────────
  var _origError = console.error;
  console.error = function () {
    _origError.apply(console, arguments);
    consoleErrors++;
    metaDirty = true;
    try {
      var parts = Array.prototype.slice.call(arguments).map(function(a) {
        if (a instanceof Error)    return a.message + (a.stack ? ' (' + a.stack.split('\n')[1].trim() + ')' : '');
        if (typeof a === 'object' && a !== null) {
          // Response object (fetch API)
          if (typeof a.status === 'number' && typeof a.url === 'string')
            return 'HTTP ' + a.status + ' ' + (a.statusText || '') + ' ' + a.url;
          // Oggetti generici → JSON
          try { return JSON.stringify(a).substring(0, 200); } catch(e2) { return Object.prototype.toString.call(a); }
        }
        return String(a);
      });
      addMarker('console_error', { source: 'console.error', msg: parts.join(' ').substring(0, 300) });
    } catch (e) {}
  };
  window.addEventListener('error', function (e) {
    consoleErrors++;
    metaDirty = true;
    try {
      var file = e.filename ? e.filename.replace(/^.*\//, '') : '';  // solo nome file
      var loc  = file ? file + (e.lineno ? ':' + e.lineno : '') : '';
      addMarker('console_error', {
        source: 'uncaught',
        msg:    (e.message || 'Errore JS').substring(0, 300),
        loc:    loc,
      });
    } catch (ex) {}
  });
  window.addEventListener('unhandledrejection', function (e) {
    consoleErrors++;
    metaDirty = true;
    try {
      var reason = '';
      if (e.reason instanceof Error) reason = e.reason.message;
      else if (e.reason)             reason = String(e.reason).substring(0, 200);
      addMarker('console_error', { source: 'promise', msg: reason || 'Unhandled Promise rejection' });
    } catch (ex) {}
  });

  // ── Fetch helper ────────────────────────────────────────────────────────────
  function post(path, body, keepalive) {
    try {
      fetch(SERVER_URL + path, {
        method:    'POST',
        headers:   { 'Content-Type': 'application/json' },
        body:      JSON.stringify(body),
        keepalive: !!keepalive,
      }).catch(function () {});
    } catch (e) {}
  }

  // ── Flush rrweb events ──────────────────────────────────────────────────────
  // Non invia nulla finché sessionReady=false (evita 404 su sessioni non ancora confermate)
  function metricsPayload() {
    return {
      rageClicks:    rageClicks,
      consoleErrors: consoleErrors,
      uturns:        uturns,
      pagesVisited:  pageList.length,
      pageList:      pageList.slice(0, 50),
      markers:       markers,
      siteLang:      siteLang(),
    };
  }

  function siteLang() {
    return (document.documentElement.getAttribute('lang') || '').slice(0, 20);
  }

  // Le metriche viaggiano con gli eventi: se /end non arriva (tab chiuso da mobile)
  // il server ha comunque durata, pagine e marker aggiornati.
  function flush(keepalive) {
    pollDataLayer();
    if (!sessionReady || (events.length === 0 && !metaDirty)) return;
    var batch = events.splice(0);
    var body  = { events: batch };
    if (metaDirty) { body.meta = metricsPayload(); metaDirty = false; }
    var json  = JSON.stringify(body);
    // keepalive ha un limite di 64KB: oltre, invio normale
    if (keepalive && json.length > 60000) keepalive = false;
    try {
      fetch(SERVER_URL + '/api/sessions/' + SESSION_ID + '/events', {
        method:    'POST',
        headers:   { 'Content-Type': 'application/json' },
        body:      json,
        keepalive: !!keepalive,
      }).then(function (r) { return r.json(); })
        .then(function (d) { if (d && d.reason === 'session_limit') stopForLimit(); })
        .catch(function () {});
    } catch (e) {}
  }

  // Tetto della sessione raggiunto: smette di registrare in questo tab
  function stopForLimit() {
    if (typeof stopFn === 'function') { try { stopFn(); } catch (e) {} stopFn = null; }
    events.length  = 0;
    sessionReady   = false;
    sessionStarted = false;
  }

  function scheduleFlush() {
    clearTimeout(flushTimer);
    flushTimer = setTimeout(function () { flush(false); }, FLUSH_INTERVAL);
  }

  // ── Device info ─────────────────────────────────────────────────────────────
  function getDeviceType() {
    var w = window.innerWidth;
    var t = ('ontouchstart' in window) || navigator.maxTouchPoints > 0;
    if (w <= 768 && t) return 'mobile';
    if (w <= 1024 && t) return 'tablet';
    return 'desktop';
  }

  function getOS() {
    var ua = navigator.userAgent;
    if (/Android/i.test(ua))          return 'Android';
    if (/iPhone|iPad|iPod/i.test(ua)) return 'iOS';
    if (/Windows/i.test(ua))          return 'Windows';
    if (/Mac OS X/i.test(ua))         return 'macOS';
    if (/Linux/i.test(ua))            return 'Linux';
    return 'Unknown';
  }

  function startFullSession() {
    SESSION_START_TS = Date.now();
    var conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    fetch(SERVER_URL + '/api/sessions/start', {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({
        sessionId:      SESSION_ID,
        siteId:         SITE_ID,
        url:            window.location.href,
        referrer:       document.referrer || '',
        userAgent:      navigator.userAgent,
        viewport:       { width: window.innerWidth, height: window.innerHeight },
        deviceType:     getDeviceType(),
        os:             getOS(),
        language:       navigator.language || '',
        timezone:       Intl ? Intl.DateTimeFormat().resolvedOptions().timeZone : '',
        connectionType: conn ? (conn.effectiveType || conn.type || '') : '',
        pixelRatio:     window.devicePixelRatio || 1,
        siteLang:       siteLang(),
      }),
    }).then(function (r) { return r.json(); })
      .then(function (data) {
        // Se il server ha rifiutato (qualsiasi motivo: sampled_out, unknown_site, limit_reached)
        // → ferma tutto, non inviare eventi (evita 404 su /events)
        if (!data || data.ok === false) {
          console.warn('[SmartRecording] session rejected:', data && data.reason);
          if (typeof stopFn === 'function') { stopFn(); stopFn = null; }
          sessionStorage.removeItem(_SID_KEY);
          sessionStorage.removeItem(_MET_KEY);
          return;
        }
        // Il server può assegnare un nuovo ID (sessione precedente chiusa da tempo)
        if (data.sessionId && data.sessionId !== SESSION_ID) {
          SESSION_ID = data.sessionId;
          sessionStorage.setItem(_SID_KEY, SESSION_ID);
        }
        sessionReady   = true;
        sessionStarted = true;
        scheduleFlush();
      })
      .catch(function (err) {
        // Errore di rete → prova comunque
        console.warn('[SmartRecording] network error on start:', err && err.message);
        sessionReady   = true;
        sessionStarted = true;
      });
  }

  // ── Avvio sessione ───────────────────────────────────────────────────────────
  // Chiama sempre /start: il server aggiorna la sessione se esiste già,
  // oppure la crea. Nessun endpoint /page separato → nessun 404.
  function startSession() {
    if (!SESSION_START_TS) SESSION_START_TS = Date.now();
    startFullSession();
  }

  // ── Carica rrweb ─────────────────────────────────────────────────────────────
  function loadRrweb(callback) {
    if (window.rrweb) { callback(); return; }
    var script   = document.createElement('script');
    script.src   = 'https://cdn.jsdelivr.net/npm/rrweb@1/dist/rrweb.min.js';
    script.async = true;
    script.onload  = callback;
    document.head.appendChild(script);
  }

  // ── Idle timeout: 30 min senza attività = chiudi sessione ───────────────────
  var lastActivityTs = Date.now();
  function resetIdle() { lastActivityTs = Date.now(); }
  document.addEventListener('mousemove',  resetIdle, { passive: true });
  document.addEventListener('keydown',    resetIdle, { passive: true });
  document.addEventListener('scroll',     resetIdle, { passive: true });
  document.addEventListener('touchstart', resetIdle, { passive: true });
  setInterval(function () {
    if (sessionStarted && Date.now() - lastActivityTs > IDLE_TIMEOUT) {
      onUnload(false);
    }
  }, 60000); // controlla ogni minuto

  function startRecording() {
    if (!window.rrweb) return;
    startSession();
    stopFn = rrweb.record({
      emit: function (event) {
        if (emittedCount >= MAX_EVENTS) return; // cap raggiunto, smetti di registrare
        emittedCount++;
        events.push(event);
        if (events.length >= FLUSH_BATCH) flush(false);
        else scheduleFlush();
      },
      maskAllInputs:            MASK_INPUTS,
      maskTextSelector:         MASK_INPUTS ? 'input[type="password"]' : undefined,
      recordCrossOriginIframes: false,
      sampling: {
        mousemove: 100,   // max 1 evento ogni 100ms
        scroll:    200,   // max 1 evento ogni 200ms
        input:    'last', // solo valore finale di ogni campo
      },
    });
  }

  // ── Salva metriche cumulative in sessionStorage ──────────────────────────────
  function saveMetrics() {
    try {
      sessionStorage.setItem(_MET_KEY, JSON.stringify({
        rageClicks:    rageClicks,
        consoleErrors: consoleErrors,
        uturns:        uturns,
        pageList:      pageList.slice(0, 50),
        markers:       markers.slice(0, 500),
        startTs:       SESSION_START_TS,
      }));
    } catch (e) {}
  }

  // ── Chiusura pagina: salva metriche + flush + /end ───────────────────────────
  // /end segnala solo la chiusura della pagina: se nello stesso tab si apre un'altra
  // pagina del sito, il server continua la stessa sessione.
  function onUnload(keepRecording) {
    if (!sessionStarted) return;
    saveMetrics();
    metaDirty = true;
    flush(true);
    post('/api/sessions/' + SESSION_ID + '/end', {
      rageClicks: rageClicks, consoleErrors: consoleErrors, uturns: uturns, pagesVisited: pageList.length,
    }, true);
    if (keepRecording) return;
    sessionStarted = false;
    if (typeof stopFn === 'function') stopFn();
  }

  // pagehide.persisted = pagina messa in back/forward cache: può tornare attiva
  window.addEventListener('pagehide', function (e) { onUnload(e && e.persisted); });
  // Cambio scheda o app: si invia tutto ma si continua a registrare
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'hidden' && sessionStarted) {
      saveMetrics();
      metaDirty = true;
      flush(true);
    }
  });

  // ── API pubblica ────────────────────────────────────────────────────────────
  window.SmartRecording = {
    stop:         function () { if (typeof stopFn === 'function') { stopFn(); stopFn = null; } flush(false); },
    getSessionId: function () { return SESSION_ID; },
    track:        function (eventName, payload) { trackBusiness(eventName, payload); },
  };

  // ── Eventi di business ───────────────────────────────────────────────────────
  var DL_EVENTS = {
    add_to_cart: 1, remove_from_cart: 1, view_cart: 1, begin_checkout: 1, add_shipping_info: 1,
    add_payment_info: 1, purchase: 1, refund: 1, search: 1, view_search_results: 1, sign_up: 1,
    generate_lead: 1, login: 1, newsletter_signup: 1, subscribe: 1, contact: 1, support_ticket: 1,
  };
  (cfg.trackEvents || []).forEach(function (n) { DL_EVENTS[String(n).toLowerCase()] = 1; });

  function bizProps(p) {
    p = p || {};
    var eco = p.ecommerce || p;
    var out = {};
    if (eco.value !== undefined)          out.value          = Number(eco.value) || 0;
    if (eco.currency)                     out.currency       = String(eco.currency);
    if (eco.transaction_id)               out.transaction_id = String(eco.transaction_id);
    if (p.search_term || eco.search_term) out.term           = String(p.search_term || eco.search_term);
    if (Array.isArray(eco.items))         out.items          = eco.items.length;
    if (Array.isArray(eco.items) && eco.items[0] && eco.items[0].item_name) out.item = String(eco.items[0].item_name);
    return out;
  }

  function handleDataLayerEntry(entry) {
    if (!entry || typeof entry !== 'object') return;
    // gtag('event', name, params) → dataLayer.push(arguments)
    if (entry[0] === 'event' && typeof entry[1] === 'string') {
      if (DL_EVENTS[entry[1]]) trackBusiness(entry[1], bizProps(entry[2]));
      return;
    }
    if (typeof entry.event === 'string' && DL_EVENTS[entry.event]) trackBusiness(entry.event, bizProps(entry));
  }

  // Lettura a polling: funziona anche quando GTM sostituisce dataLayer.push
  var dlRef = null, dlIndex = 0;
  function pollDataLayer() {
    var dl = window.dataLayer;
    if (!dl || !dl.length) return;
    if (dl !== dlRef) { dlRef = dl; dlIndex = 0; }
    for (; dlIndex < dl.length; dlIndex++) {
      try { handleDataLayerEntry(dl[dlIndex]); } catch (e) {}
    }
  }

  var CART_ADD_RE = /\/cart\/add|checkout\/cart\/add|controller=cart[^#]*add=1|[?&]add-to-cart=|wc-ajax=add_to_cart|\/cart\/items/i;
  function checkCartRequest(url, method) {
    if (String(method || 'GET').toUpperCase() !== 'POST') return;
    if (CART_ADD_RE.test(String(url || ''))) trackBusiness('add_to_cart', { via: 'request' });
  }
  function installBusinessHooks() {
  setInterval(pollDataLayer, 1000);
  if (window.fetch) {
    var _fetch = window.fetch;
    window.fetch = function (input, init) {
      try {
        var u = typeof input === 'string' ? input : (input && input.url);
        var m = (init && init.method) || (input && input.method);
        if (u && u.indexOf(SERVER_URL) !== 0) checkCartRequest(u, m);
      } catch (e) {}
      return _fetch.apply(window, arguments);
    };
  }
  if (window.XMLHttpRequest) {
    var _open = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (m, u) {
      try { checkCartRequest(u, m); } catch (e) {}
      return _open.apply(this, arguments);
    };
  }
  installFormHooks();
  }

  var SEARCH_PARAMS = ['q', 'query', 'search', 'search_query', 'keyword', 'keywords'];
  var lastSearchTerm = '';
  function recordSearch(term) {
    term = String(term || '').trim().slice(0, 100);
    if (!term || term === lastSearchTerm) return;
    lastSearchTerm = term;
    trackBusiness('search', cfg.captureSearchTerm === false ? {} : { term: term });
  }
  function checkSearchUrl() {
    try {
      var params = new URLSearchParams(window.location.search);
      for (var i = 0; i < SEARCH_PARAMS.length; i++) {
        if (params.get(SEARCH_PARAMS[i])) { recordSearch(params.get(SEARCH_PARAMS[i])); return; }
      }
      if (/search|cerca|ricerca/i.test(window.location.pathname) && params.get('s')) recordSearch(params.get('s'));
    } catch (e) {}
  }

  function formKind(form) {
    var sig = [form.id, form.className, form.getAttribute('action'), form.getAttribute('name'), form.getAttribute('role')]
      .join(' ').toLowerCase();
    var searchInput = form.querySelector('input[type="search"], input[name="q"], input[name="s"], input[name="search"], input[name="query"], input[name="search_query"]');
    if (searchInput || /search|ricerca|cerca/.test(sig)) return { kind: 'search', input: searchInput };
    if (CART_ADD_RE.test(sig)) return { kind: 'add_to_cart' };
    if (/ticket|support|assistenza|helpdesk|zendesk|freshdesk|reclam/.test(sig)) return { kind: 'support_ticket' };
    var email = form.querySelector('input[type="email"], input[name*="email" i]');
    var fields = form.querySelectorAll('input:not([type="hidden"]):not([type="submit"]):not([type="checkbox"]), textarea, select').length;
    if (email && !form.querySelector('input[type="password"]') &&
        (/newsletter|subscribe|iscriv|klaviyo|mailchimp|brevo|signup/.test(sig) || fields <= 2)) return { kind: 'newsletter_signup' };
    if (/contact|contatt/.test(sig)) return { kind: 'contact' };
    return { kind: 'form_submit' };
  }

  function installFormHooks() {
  document.addEventListener('submit', function (e) {
    try {
      var form = e.target;
      if (!form || form.tagName !== 'FORM') return;
      var k = formKind(form);
      if (k.kind === 'search') { recordSearch(k.input && k.input.value); return; }
      if (k.kind === 'form_submit') {
        var action = form.getAttribute('action') || '';
        addMarker('form_submit', { form: (form.id || form.getAttribute('name') || '').slice(0, 40), action: action.split('?')[0].slice(0, 80) });
        return;
      }
      trackBusiness(k.kind, { via: 'form' });
    } catch (ex) {}
  }, true);

  document.addEventListener('click', function (e) {
    try {
      var el = e.target && e.target.closest && e.target.closest('[name="checkout"], a[href*="/checkout"], button[href*="/checkout"]');
      if (el) trackBusiness('begin_checkout', { via: 'click' });
    } catch (ex) {}
  }, true);
  }

  // ── Init ─────────────────────────────────────────────────────────────────────
  if (!shouldRecord()) return;
  try { installBusinessHooks(); } catch (e) {}
  checkSearchUrl();

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { loadRrweb(startRecording); });
  } else {
    loadRrweb(startRecording);
  }

})(); } catch (e) { console.warn('[SmartRecording] fatal error:', e && e.message); }
