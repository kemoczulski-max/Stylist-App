/* Closet Stylist web platform.
 * Gives closet/index.html the same window.claude surface it had inside the claude.ai artifact (db, user, assets), backed by the owner's own Dropbox.
 * No server and no secret: sign-in is the OAuth code flow with PKCE. Everything the page stores is on this device and in the owner's Dropbox.
 *
 *   /closet.json      every closet document: {schema, savedAt, docs: {path: {d, t} | {x: 1, t}}}  (t = last change time, x = deleted)
 *   /photos/<id>      one file per photo (full and thumb are separate ids)
 *
 * Two devices: every write goes up with the revision it was based on. If Dropbox says it changed, the remote copy is merged in per document
 * (the newer t wins) and the write is retried. Reads come from a local copy first (IndexedDB), then the network.
 * sample (Claude) and mcp are not provided yet: the page hides what needs them and everything else works.
 */
(function () {
  'use strict';
  var CFG = window.CLOSET_CONFIG || {};
  var UID = 'owner';
  var REDIRECT = location.origin + location.pathname.replace(/index\.html$/, '');   // the address registered in the Dropbox app
  var FILE = '/closet.json';
  var ls = {
    get: function (k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set: function (k, v) { try { localStorage.setItem(k, v); return true; } catch (e) { return false; } },
    del: function (k) { try { localStorage.removeItem(k); } catch (e) { /* private mode */ } },
  };
  function err(code, extra) { return Object.assign(new Error(code), { code: code }, extra || {}); }

  // ---- small helpers -------------------------------------------------------------------------------------------------------
  function form(o) { return Object.keys(o).map(function (k) { return encodeURIComponent(k) + '=' + encodeURIComponent(o[k]); }).join('&'); }
  function b64url(buf) { var s = ''; new Uint8Array(buf).forEach(function (b) { s += String.fromCharCode(b); }); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
  function rand(n) { var a = new Uint8Array(n); crypto.getRandomValues(a); return b64url(a); }
  function ascii(o) { return JSON.stringify(o).replace(/[\u007f-￿]/g, function (c) { return '\\u' + ('0000' + c.charCodeAt(0).toString(16)).slice(-4); }); }   // Dropbox-API-Arg must be ASCII
  function clone(x) { return x === undefined ? undefined : JSON.parse(JSON.stringify(x)); }
  function sniff(buf) {
    var u = new Uint8Array(buf.slice(0, 12));
    if (u[0] === 0x89 && u[1] === 0x50) return 'image/png';
    if (u[0] === 0xff && u[1] === 0xd8) return 'image/jpeg';
    if (u[0] === 0x52 && u[1] === 0x49 && u[8] === 0x57 && u[9] === 0x45) return 'image/webp';
    if (u[0] === 0x47 && u[1] === 0x49) return 'image/gif';
    return 'application/octet-stream';
  }

  // ---- local copy (IndexedDB; every call resolves null when it is not available) -------------------------------------------------------
  var idbReady = new Promise(function (res) {
    try {
      if (!window.indexedDB) return res(null);
      var r = indexedDB.open('closet-web', 1);
      r.onupgradeneeded = function () { r.result.createObjectStore('kv'); r.result.createObjectStore('blobs'); };
      r.onsuccess = function () { res(r.result); };
      r.onerror = function () { res(null); };
    } catch (e) { res(null); }
  });
  function idb(store, mode, fn) {
    return idbReady.then(function (db) {
      if (!db) return null;
      return new Promise(function (res) {
        try { var tx = db.transaction(store, mode), out = fn(tx.objectStore(store)); tx.oncomplete = function () { res(out && out.result !== undefined ? out.result : null); }; tx.onerror = tx.onabort = function () { res(null); }; }
        catch (e) { res(null); }
      });
    });
  }
  var cache = {
    get: function (store, key) { return idb(store, 'readonly', function (s) { return s.get(key); }); },
    put: function (store, key, val) { return idb(store, 'readwrite', function (s) { return s.put(val, key); }); },
    del: function (store, key) { return idb(store, 'readwrite', function (s) { return s.delete(key); }); },
  };

  // ---- Dropbox sign-in ------------------------------------------------------------------------------------------------------------
  function tokens() { try { return JSON.parse(ls.get('dbx-tokens') || 'null'); } catch (e) { return null; } }
  function appKey() { return CFG.dropboxKey || ls.get('dbx-key') || ''; }
  async function tokenCall(body) {
    var r = await fetch('https://api.dropboxapi.com/oauth2/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: form(body) });
    var j = await r.json().catch(function () { return {}; });
    if (!r.ok) throw err(j.error === 'invalid_grant' ? 'auth_expired' : 'auth_failed', { detail: j.error_description || j.error || String(r.status) });
    return j;
  }
  function saveTokens(j, prev) {
    var t = { access: j.access_token, refresh: j.refresh_token || (prev && prev.refresh) || '', expires: Date.now() + (j.expires_in || 14400) * 1000 };
    ls.set('dbx-tokens', JSON.stringify(t)); return t;
  }
  async function access(force) {
    var t = tokens(); if (!t) throw err('auth_expired');
    if (!force && Date.now() < t.expires - 60000) return t.access;
    if (!t.refresh) throw err('auth_expired');
    try { return saveTokens(await tokenCall({ grant_type: 'refresh_token', refresh_token: t.refresh, client_id: appKey() }), t).access; }
    catch (e) { if (e.code === 'auth_expired') { ls.del('dbx-tokens'); showConnect('Your Dropbox sign-in expired. Connect again.'); } throw e; }
  }
  async function dbx(url, headers, body) {
    var h = Object.assign({ Authorization: 'Bearer ' + await access(false) }, headers || {});
    var r = await fetch(url, { method: 'POST', headers: h, body: body });
    if (r.status === 401) { h.Authorization = 'Bearer ' + await access(true); r = await fetch(url, { method: 'POST', headers: h, body: body }); }
    return r;
  }
  async function jsonCall(path, body) { return dbx('https://api.dropboxapi.com/2/' + path, { 'Content-Type': 'application/json' }, JSON.stringify(body)); }
  async function fileUpload(path, body, mode) {
    return dbx('https://content.dropboxapi.com/2/files/upload', { 'Content-Type': 'application/octet-stream', 'Dropbox-API-Arg': ascii({ path: path, mode: mode, autorename: false, mute: true }) }, body);
  }
  async function fileDownload(path) { return dbx('https://content.dropboxapi.com/2/files/download', { 'Dropbox-API-Arg': ascii({ path: path }) }); }
  async function metadata(path) {   // {rev} or null when the file does not exist
    var r = await jsonCall('files/get_metadata', { path: path });
    if (r.status === 409) return null;
    if (!r.ok) throw err('unavailable', { status: r.status });
    return r.json();
  }
  function netError(e) { return e && e.code ? e : err('unavailable', { cause: String(e && e.message || e) }); }

  // ---- connect screen -----------------------------------------------------------------------------------------------------------------
  var connectEl = null;
  function showConnect(message, busy) {
    if (!document.body) { document.addEventListener('DOMContentLoaded', function () { showConnect(message, busy); }); return; }
    if (connectEl) connectEl.remove();
    var el = connectEl = document.createElement('div');
    el.id = 'connect';
    el.style.cssText = 'position:fixed;inset:0;z-index:9999;overflow:auto;background:var(--surface,#F3F7F7);color:var(--text,#0F3D56);font-family:var(--f,system-ui,sans-serif);padding:max(24px,env(safe-area-inset-top)) 24px 24px';
    var box = document.createElement('div'); box.style.cssText = 'max-width:30rem;margin:0 auto;display:grid;gap:14px';
    function add(tag, text, css) { var n = document.createElement(tag); n.textContent = text; if (css) n.style.cssText = css; box.appendChild(n); return n; }
    add('h1', 'Closet Stylist', 'font-size:28px;margin:12px 0 0');
    add('p', 'Your closet is saved in your own Dropbox, in the Apps folder. Nothing is kept on a server. Connect Dropbox to open it.', 'margin:0;line-height:1.5');
    if (message) add('p', message, 'margin:0;padding:10px 12px;background:#fff;border-left:5px solid #9A6A00;border-radius:8px');
    if (busy) { add('p', 'Signing in…'); el.appendChild(box); document.body.appendChild(el); return; }
    var key = document.createElement('input');
    key.type = 'text'; key.placeholder = 'Dropbox app key'; key.value = appKey(); key.autocomplete = 'off'; key.autocapitalize = 'off'; key.spellcheck = false; key.setAttribute('aria-label', 'Dropbox app key');
    key.style.cssText = 'font:inherit;padding:12px;border:1px solid var(--hair,#D5E1E3);border-radius:10px;width:100%;box-sizing:border-box';
    if (!CFG.dropboxKey) box.appendChild(key);
    var btn = document.createElement('button'); btn.type = 'button'; btn.textContent = 'Connect Dropbox';
    btn.style.cssText = 'font:inherit;font-weight:600;padding:14px 18px;border:0;border-radius:10px;background:var(--primary,#0F3D56);color:var(--on-primary,#fff)';
    btn.onclick = function () { connect(key.value.trim()); };
    box.appendChild(btn);
    if (!CFG.dropboxKey) add('p', 'The app key comes from the Dropbox app you created. It is saved on this device only. Register this address as its redirect:', 'margin:0;font-size:13px;color:var(--muted,#3E5A6B)');
    if (!CFG.dropboxKey) add('code', REDIRECT, 'font-size:13px;word-break:break-all');
    el.appendChild(box); document.body.appendChild(el);
  }
  function hideConnect() { if (connectEl) { connectEl.remove(); connectEl = null; } }
  async function connect(key) {
    if (!key) { showConnect('Paste the Dropbox app key first.'); return; }
    ls.set('dbx-key', key);
    var verifier = rand(48); ls.set('dbx-verifier', verifier);
    var challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
    location.href = 'https://www.dropbox.com/oauth2/authorize?' + form({ client_id: key, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', token_access_type: 'offline', redirect_uri: REDIRECT });
  }
  // Back from Dropbox with ?code=...
  var signInDone = (async function () {
    var q = new URLSearchParams(location.search), code = q.get('code');
    if (q.get('error')) { history.replaceState(null, '', REDIRECT); showConnect('Dropbox said: ' + (q.get('error_description') || q.get('error'))); return false; }
    if (!code) return !!tokens();
    history.replaceState(null, '', REDIRECT);
    showConnect('', true);
    try {
      saveTokens(await tokenCall({ grant_type: 'authorization_code', code: code, code_verifier: ls.get('dbx-verifier') || '', client_id: appKey(), redirect_uri: REDIRECT }));
      ls.del('dbx-verifier'); hideConnect(); return true;
    } catch (e) { showConnect("Couldn't sign in to Dropbox (" + (e.detail || e.code) + '). Check the app key and the redirect address, then try again.'); return false; }
  })();
  var connectedPromise = signInDone.then(function (ok) {
    if (ok) return true;
    if (!connectEl) showConnect('');
    return new Promise(function () { /* the page leaves for Dropbox and comes back signed in */ });
  });

  // ---- the closet documents ---------------------------------------------------------------------------------------------------------
  var docs = new Map();   // path -> {d, t} | {x: 1, t}
  var st = { rev: null, remoteLoaded: false, cacheRead: false, pending: false, offline: false };
  var listeners = [], notifyTimer = 0;
  var version = 0, savedVersion = 0, saving = false;

  function segs(p) { return p.split('/').length; }
  function docSnap(path, fromCache) {
    var e = docs.get(path), d = e && !e.x ? e.d : undefined;
    return { id: path.split('/').pop(), exists: d !== undefined, data: function () { return clone(d); }, metadata: { fromCache: !!fromCache, hasPendingWrites: false } };
  }
  function collSnap(path, fromCache) {
    var out = [];
    docs.forEach(function (e, p) { if (!e.x && p.indexOf(path + '/') === 0 && segs(p) === segs(path) + 1) out.push(p); });
    out.sort();
    var list = out.map(function (p) { return docSnap(p, fromCache); });
    return { docs: list, size: list.length, empty: !list.length, docChanges: function () { return []; }, metadata: { fromCache: !!fromCache, hasPendingWrites: false } };
  }
  function fire(l) { if (l.dead || !st.cacheRead) return; var fc = !st.remoteLoaded; try { l.next(l.kind === 'doc' ? docSnap(l.path, fc) : collSnap(l.path, fc)); } catch (e) { /* a listener's own bug */ } }
  function notify() { if (notifyTimer) return; notifyTimer = setTimeout(function () { notifyTimer = 0; listeners.slice().forEach(fire); }, 0); }
  function persist() {
    var arr = []; docs.forEach(function (e, p) { arr.push([p, e]); });
    return cache.put('kv', 'state', { rev: st.rev, pending: st.pending, docs: arr });
  }
  function mergeIn(remote) {
    var changed = false;
    Object.keys(remote || {}).forEach(function (p) {
      var r = remote[p], l = docs.get(p);
      if (r && typeof r.t === 'number' && (!l || r.t > l.t)) { docs.set(p, r); changed = true; }
    });
    return changed;
  }
  function localChanged() { st.pending = true; persist(); notify(); }
  function write(path, entry) {
    var prev = docs.get(path); entry.t = Math.max(Date.now(), prev ? prev.t + 1 : 0);
    docs.set(path, entry); localChanged(); return commit();
  }

  // Fetch the remote copy if its revision changed, and merge it in. Resolves true when something new arrived.
  async function pull() {
    var m;
    try { m = await metadata(FILE); } catch (e) { st.offline = true; throw netError(e); }
    st.offline = false;
    if (!m) { st.rev = null; if (!st.remoteLoaded) { st.remoteLoaded = true; notify(); } return false; }
    if (st.remoteLoaded && m.rev === st.rev) return false;
    var r; try { r = await fileDownload('rev:' + m.rev); } catch (e) { st.offline = true; throw netError(e); }
    if (!r.ok) throw err('unavailable', { status: r.status });
    var body = await r.json();
    mergeIn(body && body.docs);
    st.rev = m.rev; st.remoteLoaded = true; persist(); notify();
    return true;
  }
  function body() {
    var out = {}, cutoff = Date.now() - 30 * 86400000;
    docs.forEach(function (e, p) { if (e.x && e.t < cutoff) return; out[p] = e; });
    return JSON.stringify({ schema: 1, savedAt: Date.now(), docs: out });
  }
  async function saveOnce() {
    for (var attempt = 0; attempt < 4; attempt++) {
      var r = await fileUpload(FILE, body(), st.rev ? { '.tag': 'update', update: st.rev } : 'add');
      if (r.ok) { st.rev = (await r.json()).rev; st.pending = false; persist(); return; }
      var j = await r.json().catch(function () { return {}; });
      if (r.status === 409 && /conflict/.test(j.error_summary || '')) { st.rev = null; st.remoteLoaded = true; var m = await metadata(FILE); if (m) { var dl = await fileDownload('rev:' + m.rev); if (dl.ok) { mergeIn((await dl.json()).docs); st.rev = m.rev; notify(); } } continue; }
      throw err('unavailable', { status: r.status, detail: j.error_summary });
    }
    throw err('unavailable', { detail: 'too many conflicts' });
  }
  // Local first: a write is applied here at once and uploaded shortly after as ONE save (the page writes documents one after another, and a
  // save per document would take about a second each). The corner pill says "Saving…" or, if Dropbox can't be reached, that the change is only
  // on this device for now. Unsaved changes are remembered across a close and reopen (st.pending) and retried.
  var syncTimer = 0, retryTimer = 0, pill = null;
  function setSync(state) {   // idle | saving | error
    if (state === 'idle') { if (pill) { pill.remove(); pill = null; } return; }
    if (!document.body) return;
    if (!pill) {
      pill = document.createElement('div'); pill.setAttribute('role', 'status');
      pill.style.cssText = 'position:fixed;z-index:9000;right:8px;top:max(6px,env(safe-area-inset-top));padding:6px 10px;border-radius:10px;font:13px var(--f,system-ui,sans-serif);background:#fff;color:#0F3D56;box-shadow:0 1px 6px rgba(0,0,0,.18);max-width:18rem';
      document.body.appendChild(pill);
    }
    pill.textContent = state === 'saving' ? 'Saving…' : 'Not saved to Dropbox yet. Kept on this device, will retry.';
    pill.style.borderLeft = '4px solid ' + (state === 'saving' ? '#7FCCC2' : '#9A6A00');
  }
  function commit() { version++; setSync('saving'); clearTimeout(syncTimer); syncTimer = setTimeout(kick, 400); return Promise.resolve(); }
  function retryLater() { clearTimeout(retryTimer); retryTimer = setTimeout(function () { if (st.pending) commit(); }, 15000); }
  async function kick() {
    if (saving) return;   // the running loop picks up newer versions
    saving = true; clearTimeout(retryTimer);
    try {
      if (!st.remoteLoaded) await pull();
      while (savedVersion < version) { var sv = version; await saveOnce(); savedVersion = sv; }
      setSync(st.pending ? 'saving' : 'idle');
    } catch (e) { st.pending = true; persist(); setSync('error'); retryLater(); }
    finally { saving = false; }
  }

  function doc(path) {
    if (segs(path) % 2 !== 0) throw new TypeError('document paths have an even number of segments: ' + path);
    return {
      path: path, id: path.split('/').pop(),
      get: function () { return Promise.resolve(docSnap(path, !st.remoteLoaded)); },
      set: function (data) { return write(path, { d: clone(data) }); },
      update: function (data) {
        var e = docs.get(path);
        if (!e || e.x) return Promise.reject(err('invalid_argument'));
        return write(path, { d: Object.assign({}, e.d, clone(data)) });
      },
      delete: function () { return write(path, { x: 1 }); },
      onSnapshot: function (next) { return subscribe(path, 'doc', next); },
    };
  }
  function collection(path) {
    if (segs(path) % 2 !== 1) throw new TypeError('collection paths have an odd number of segments: ' + path);
    return { path: path, onSnapshot: function (next) { return subscribe(path, 'coll', next); } };
  }
  function subscribe(path, kind, next) {
    var l = { path: path, kind: kind, next: next, dead: false };
    listeners.push(l);
    if (st.cacheRead) setTimeout(function () { fire(l); }, 0);
    return function () { l.dead = true; listeners = listeners.filter(function (x) { return x !== l; }); };
  }
  var dbNs = { doc: doc, collection: collection };
  var userNs = { id: function () { return Promise.resolve(UID); } };

  // ---- photos --------------------------------------------------------------------------------------------------------------------------
  var urls = new Map();       // id -> blob: URL
  var loading = new Map();    // id -> promise of a blob: URL
  var slots = 0, waitQ = [];
  function take() { return new Promise(function (res) { if (slots < 4) { slots++; res(); } else waitQ.push(res); }); }
  function give() { var n = waitQ.shift(); if (n) n(); else slots--; }
  async function loadPhoto(id) {
    var c = await cache.get('blobs', id);
    if (c && c.buf) return new Blob([c.buf], { type: c.type });
    await take();
    try {
      var r = await fileDownload('/photos/' + id);
      if (!r.ok) throw err('not_found', { status: r.status });
      var buf = await r.arrayBuffer(), type = sniff(buf);
      cache.put('blobs', id, { buf: buf, type: type });
      return new Blob([buf], { type: type });
    } finally { give(); }
  }
  function photoUrl(id) {
    if (urls.has(id)) return Promise.resolve(urls.get(id));
    if (!loading.has(id)) loading.set(id, loadPhoto(id).then(function (b) { var u = URL.createObjectURL(b); urls.set(id, u); loading.delete(id); return u; }, function (e) { loading.delete(id); throw e; }));
    return loading.get(id);
  }
  var assetsNs = {
    upload: async function (blob) {
      var id = 'p' + rand(12), buf = await blob.arrayBuffer(), type = blob.type || sniff(buf);
      await cache.put('blobs', id, { buf: buf, type: type });
      var r;
      try { r = await fileUpload('/photos/' + id, blob, 'overwrite'); } catch (e) { cache.del('blobs', id); throw netError(e); }
      if (!r.ok) { cache.del('blobs', id); throw err('unavailable', { status: r.status }); }
      return { id: id, url: '/_blob/' + id, sizeBytes: blob.size, contentType: type };
    },
    delete: async function (id) {
      var r;
      try { r = await jsonCall('files/delete_v2', { path: '/photos/' + id }); } catch (e) { throw netError(e); }
      if (!r.ok && r.status !== 409) throw err('unavailable', { status: r.status });
      cache.del('blobs', id);
      if (urls.has(id)) { URL.revokeObjectURL(urls.get(id)); urls.delete(id); }
      return { deleted: true };
    },
  };

  // Import from an export file: upload a photo under its original id (the documents already point at it). Retries when Dropbox says slow down.
  async function putPhoto(id, blob) {
    var buf = await blob.arrayBuffer(), type = blob.type || sniff(buf);
    await cache.put('blobs', id, { buf: buf, type: type });
    for (var attempt = 0; attempt < 6; attempt++) {
      var r; try { r = await fileUpload('/photos/' + id, blob, 'overwrite'); } catch (e) { cache.del('blobs', id); throw netError(e); }
      if (r.ok) return;
      var j = await r.json().catch(function () { return {}; });
      if (r.status === 429 || /too_many_write_operations|rate_limit/.test(j.error_summary || '')) { await new Promise(function (res) { setTimeout(res, 800 * (attempt + 1)); }); continue; }
      cache.del('blobs', id); throw err('unavailable', { status: r.status, detail: j.error_summary });
    }
    cache.del('blobs', id); throw err('unavailable', { detail: 'rate limited' });
  }
  function hasPhoto(id) { return cache.get('blobs', id).then(function (c) { return !!(c && c.buf); }); }   // on this device means it was uploaded or downloaded

  // The page asks the rules library for an address per photo. A photo already on this device gets its blob: address at once; any other gets a
  // placeholder that is swapped for the photo as soon as it arrives (only for images near the screen), so a first open does not fetch 236 files.
  var PH = 'about:blank#';
  function hookRules() {
    var R = window.ClosetRules; if (!R) return;
    R.assetUrl = function (id) { return urls.has(id) ? urls.get(id) : PH + id; };
  }
  var io = window.IntersectionObserver ? new IntersectionObserver(function (entries) {
    entries.forEach(function (en) { if (en.isIntersecting) { io.unobserve(en.target); fillImg(en.target); } });
  }, { rootMargin: '600px' }) : null;
  function fillImg(img) {
    var src = img.getAttribute('src') || ''; if (src.indexOf(PH) !== 0) return;
    var id = src.slice(PH.length);
    photoUrl(id).then(function (u) { if (img.getAttribute('src') === PH + id) img.setAttribute('src', u); }, function () { /* leave the placeholder */ });
  }
  function scan(root) {
    (root.querySelectorAll ? root.querySelectorAll('img[src^="about:blank#"]') : []).forEach(function (img) { if (io) io.observe(img); else fillImg(img); });
    if (root.matches && root.matches('img[src^="about:blank#"]')) { if (io) io.observe(root); else fillImg(root); }
  }
  new MutationObserver(function (muts) {
    muts.forEach(function (m) {
      if (m.type === 'attributes') scan(m.target);
      else m.addedNodes.forEach(function (n) { if (n.nodeType === 1) scan(n); });
    });
  }).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] });
  var realFetch = window.fetch.bind(window);
  window.fetch = function (url, init) {
    var u = typeof url === 'string' ? url : (url && url.url) || '';
    if (u.indexOf(PH) === 0) { var id = u.slice(PH.length); return photoUrl(id).then(function (b) { return realFetch(b); }); }
    if (u.indexOf('blob:') === 0 || u.indexOf('/_blob/') !== 0) return realFetch(url, init);
    return photoUrl(u.slice(7)).then(function (b) { return realFetch(b); });
  };

  // ---- start up and keep fresh ----------------------------------------------------------------------------------------------------
  var started = false;
  function start() {
    if (started) return; started = true;
    cache.get('kv', 'state').then(function (s) {
      if (s && Array.isArray(s.docs)) { s.docs.forEach(function (p) { docs.set(p[0], p[1]); }); st.rev = s.rev || null; st.pending = !!s.pending; }
      st.cacheRead = true; notify();
      pull().then(function () { if (st.pending) commit(); }, function () { if (st.pending) { setSync('error'); retryLater(); } /* offline: the saved copy stays on screen */ });
    });
    function refresh() { if (document.visibilityState === 'visible' && !saving) { (st.remoteLoaded ? pull() : pull()).then(function () { if (st.pending && !saving) commit(); }, function () {}); } }
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('online', refresh);
    setInterval(refresh, 45000);
  }
  // Export to the Claude app: the browser saves the file (Downloads on a computer, Files on an iPhone).
  var downloadsNs = {
    save: function (o) {
      var u = URL.createObjectURL(o.data), a = document.createElement('a');
      a.href = u; a.download = o.filename || 'closet-export.zip'; a.rel = 'noopener'; a.style.display = 'none';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(u); }, 60000);
      return Promise.resolve({ saved: true });
    },
  };
  var perms = { state: function () { return Promise.resolve({}); }, request: function () { return Promise.resolve({}); }, manage: function () { return Promise.reject(err('unavailable')); } };
  window.claude = {
    use: function (name) {
      if (name === 'db' || name === 'user' || name === 'assets') return connectedPromise.then(function () { start(); return name === 'db' ? dbNs : name === 'user' ? userNs : assetsNs; });
      if (name === 'permissions') return Promise.resolve(perms);
      if (name === 'downloads') return Promise.resolve(downloadsNs);
      return Promise.resolve(null);   // sample and mcp: not in the web app yet
    },
  };
  window.ClosetPlatform = { putPhoto: putPhoto, hasPhoto: hasPhoto, hookRules: hookRules, status: function () { return { remoteLoaded: st.remoteLoaded, pending: st.pending, rev: st.rev, docs: docs.size, offline: st.offline }; }, disconnect: function () { ls.del('dbx-tokens'); location.reload(); } };
  hookRules();
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(function () { /* the app works without it */ });
})();
