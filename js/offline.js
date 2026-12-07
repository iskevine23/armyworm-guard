/* Offline memory for the app: the last good answer from the server, kept on the phone.
   Loaded on every page before js/ui.js. Nothing here changes what happens when the
   network is up — the cache is only read when a request cannot be made at all.

   What it keeps: successful GET /api/… replies (the session, the farm, the scans, the
   requests, the nearby outbreaks, the field conditions). What it never keeps: passwords,
   POST bodies, photo uploads. It is emptied on logout.

   The honesty rule: a page that is showing saved data says so, with the time it was
   saved. It never pretends the number in front of you is live. */

const Offline = (() => {
  const PREFIX = 'umurima.snap:';
  const INDEX = 'umurima.snap.index';
  const BUDGET = 2_400_000;              // characters; localStorage is about 5 MB per origin
  const MAX_ONE = 700_000;               // a single reply that big is not worth the quota
  const DAY = 24 * 3600 * 1000;

  const state = { on: navigator.onLine === false, at: 0, usedSaved: false, back: false };

  const keyOf = (url) => String(url);

  // the session is the one thing that must survive a long time offline
  const maxAge = (url) => (/\/api\/auth\?action=me/.test(url) ? 7 * DAY : 30 * DAY);

  function readIndex() {
    try { return JSON.parse(localStorage.getItem(INDEX) || '[]'); } catch { return []; }
  }
  function writeIndex(list) {
    try { localStorage.setItem(INDEX, JSON.stringify(list)); } catch { /* private mode */ }
  }

  function read(key) {
    try {
      const raw = localStorage.getItem(PREFIX + key);
      if (!raw) return null;
      const rec = JSON.parse(raw);
      if (!rec || typeof rec.at !== 'number' || !('data' in rec)) return null;
      if (Date.now() - rec.at > maxAge(key)) return null;
      return rec;
    } catch { return null; }
  }

  function drop(key) {
    try { localStorage.removeItem(PREFIX + key); } catch { /* ignore */ }
  }

  function evict(keep) {
    // the index is in write order, so the front of it is the oldest
    const list = readIndex().filter((k) => k !== keep);
    const half = Math.ceil(list.length / 2);
    list.slice(0, half).forEach(drop);
    writeIndex(list.slice(half).concat(keep));
  }

  function remember(url, data) {
    if (!url || data === undefined) return;
    let text;
    try { text = JSON.stringify({ at: Date.now(), data }); } catch { return; }
    if (text.length > MAX_ONE) return;
    const key = keyOf(url);
    try {
      localStorage.setItem(PREFIX + key, text);
    } catch {
      evict(key);
      try { localStorage.setItem(PREFIX + key, text); } catch { return; }   // quota is quota
    }
    const list = readIndex().filter((k) => k !== key);
    list.push(key);
    let total = 0;
    const kept = [];
    for (let i = list.length - 1; i >= 0; i--) {                 // newest first
      const size = (localStorage.getItem(PREFIX + list[i]) || '').length;
      if (total + size > BUDGET && kept.length) { drop(list[i]); continue; }
      total += size;
      kept.unshift(list[i]);
    }
    writeIndex(kept);
  }

  function recall(url) {
    const rec = read(keyOf(url));
    if (!rec) return null;
    state.at = Math.max(state.at, rec.at);
    state.usedSaved = true;
    paint();
    return rec;
  }

  function forget() {
    try {
      const keys = [];
      for (let i = 0; i < localStorage.length; i++) keys.push(localStorage.key(i));
      keys.filter((k) => k && k.startsWith(PREFIX)).forEach((k) => localStorage.removeItem(k));
      localStorage.removeItem(INDEX);
    } catch { /* private mode */ }
    state.at = 0;
    state.usedSaved = false;
    state.back = false;
    const el = document.getElementById('offlineChip');
    if (el) el.remove();
  }

  /* ---------------- the chip that says so ---------------- */

  const say = (key, vars, fallback) => (typeof t === 'function' ? t(key, vars) : fallback);

  function chip() {
    let el = document.getElementById('offlineChip');
    if (!el) {
      el = document.createElement('div');
      el.id = 'offlineChip';
      el.className = 'offline-chip';
      el.setAttribute('role', 'status');
      el.addEventListener('click', () => location.reload());
      document.body.appendChild(el);
    }
    return el;
  }

  function paint() {
    if (!document.body) return;
    const show = state.on || state.usedSaved || state.back;
    const el = document.getElementById('offlineChip');
    if (!show) { if (el) el.remove(); return; }
    const node = chip();
    const time = state.at ? new Date(state.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
    node.classList.toggle('is-back', !state.on);
    if (state.on) {
      node.textContent = state.at
        ? say('offlineChip', { time }, 'Offline — showing what was saved at ' + time)
        : say('offlineNoData', null, 'Offline — this page needs a connection the first time');
    } else {
      node.textContent = state.back
        ? say('offlineBack', null, 'Back online — tap to refresh')
        : say('offlineStale', { time }, 'Showing saved data from ' + time + ' — tap to refresh');
    }
  }

  function watch() {
    state.on = navigator.onLine === false;
    // ask the browser not to throw our saved copy away when the phone is short of space
    try { navigator.storage?.persist?.().catch(() => {}); } catch { /* older browser */ }
    addEventListener('offline', () => { state.on = true; state.back = false; paint(); });
    addEventListener('online', () => { state.on = false; state.back = true; paint(); });
    paint();
  }

  // pages call this once the session is known, so the first paint can be honest
  function note(at) {
    if (at) state.at = Math.max(state.at, at);
    state.usedSaved = true;
    paint();
    return state;
  }

  return { get on() { return state.on; }, state, remember, recall, forget, watch, note, paint, say };
})();

window.Offline = Offline;
