/* Writes that wait.

   Offline, a farmer can read the farm (js/offline.js) but could not do anything with it: a scan,
   a help request or an alert just failed. This keeps those writes on the phone and sends them,
   in order, as soon as there is a signal — exactly once, because each one carries an
   Idempotency-Key that the server remembers (lib/idempotency.js).

   What it holds: the same JSON the page would have posted — a photo already downscaled to
   1024 px, so about 200 kB. Six of those at most, in localStorage, each under its own key so one
   big photo cannot take the others down with it. Nothing is sent twice and nothing is quietly
   dropped: an item either goes through, is reported as refused by the server, or stays until it
   fits. */

const Outbox = (() => {
  const PREFIX = 'umurima.out.';
  const INDEX = 'umurima.out.index';
  const MAX_ITEMS = 6;
  const MAX_ONE = 700_000;         // characters for a single write (a 1024 px photo and its thumb)
  const MAX_TOTAL = 2_400_000;     // characters for all of them together
  const RETRY_MS = 45_000;

  let busy = false;
  let timer = null;
  const watchers = [];

  const say = (key, vars, fallback) => (typeof t === 'function' ? t(key, vars) : fallback);
  const now = () => Date.now();

  function ids() {
    try { const v = JSON.parse(localStorage.getItem(INDEX) || '[]'); return Array.isArray(v) ? v : []; } catch { return []; }
  }
  function setIds(list) {
    try { localStorage.setItem(INDEX, JSON.stringify(list)); } catch { /* private mode */ }
  }
  function read(id) {
    try { const raw = localStorage.getItem(PREFIX + id); return raw ? JSON.parse(raw) : null; } catch { return null; }
  }
  function write(item) {
    try { localStorage.setItem(PREFIX + item.id, JSON.stringify(item)); return true; } catch { return false; }
  }

  function list() {
    return ids().map(read).filter(Boolean).sort((a, b) => a.at - b.at);
  }
  function count() { return list().length; }

  function notify() {
    const items = list();
    watchers.forEach((fn) => { try { fn(items); } catch { /* a watcher must never break the queue */ } });
    try { window.dispatchEvent(new CustomEvent('outbox:change', { detail: { count: items.length } })); } catch { /* ignore */ }
  }

  function totalBytes() {
    return list().reduce((n, it) => n + JSON.stringify(it).length, 0);
  }

  /* Keep a write for later. Returns the item, or throws with .code = 'full' | 'tooBig' so the
     page can say something true instead of a generic failure. */
  function add({ url, body, kind, title }) {
    const item = {
      id: 'o' + now().toString(36) + Math.random().toString(36).slice(2, 8),
      url, body, kind: kind || 'write', title: title || '',
      at: now(), tries: 0, error: null,
    };
    const size = JSON.stringify(item).length;
    if (size > MAX_ONE) { const e = new Error('tooBig'); e.code = 'tooBig'; throw e; }
    if (count() >= MAX_ITEMS || totalBytes() + size > MAX_TOTAL) { const e = new Error('full'); e.code = 'full'; throw e; }
    if (!write(item)) { const e = new Error('full'); e.code = 'full'; throw e; }
    setIds(ids().concat(item.id));
    notify();
    return item;
  }

  function remove(id) {
    try { localStorage.removeItem(PREFIX + id); } catch { /* ignore */ }
    setIds(ids().filter((k) => k !== id));
    notify();
  }

  function update(id, patch) {
    const it = read(id);
    if (!it) return;
    write({ ...it, ...patch });
    notify();
  }

  const RETRY_LATER = new Set([401, 408, 429, 500, 502, 503, 504]);

  /* Send what is waiting, oldest first. Stops at the first "no signal", keeps anything the server
     asked us to try later, and sets aside what the server has refused outright. */
  async function flush() {
    if (busy || navigator.onLine === false) return { sent: 0, refused: 0, left: count() };
    if (typeof Pin !== 'undefined' && Pin.blocked && Pin.blocked()) return { sent: 0, refused: 0, left: count() };
    busy = true;
    let sent = 0, refused = 0;
    try {
      for (const item of list()) {
        try {
          await API.post(item.url, item.body, { 'Idempotency-Key': item.id });
          remove(item.id);
          sent++;
        } catch (err) {
          const status = err && err.status;
          if (!status) break;                                    // still no signal: leave everything for later
          if (RETRY_LATER.has(status)) break;                     // the server is busy or the session ended: keep it
          update(item.id, { error: err.message || 'refused', tries: item.tries + 1 });
          refused++;
        }
      }
    } finally {
      busy = false;
      if (sent || refused) tell(sent, refused);
      arm();
    }
    return { sent, refused, left: count() };
  }

  function tell(sent, refused) {
    if (typeof toast !== 'function') return;
    if (sent && !refused) toast(say('outSent', { n: sent }, 'Sent. ' + sent + ' waiting thing(s) went through.'), 'ok');
    if (refused) toast(say('outRefused', { n: refused }, 'The office refused ' + refused + ' saved thing(s).'), 'bad');
    try { window.dispatchEvent(new CustomEvent('outbox:sent', { detail: { sent, refused } })); } catch { /* ignore */ }
  }

  /* Try now, then every so often while something is waiting, and the moment the signal returns. */
  function arm() {
    if (timer) { clearInterval(timer); timer = null; }
    if (!count()) return;
    timer = setInterval(() => { if (navigator.onLine !== false) flush(); }, RETRY_MS);
  }

  function watch() {
    window.addEventListener('online', () => flush());
    // a page that opens with something waiting sends it before the farmer even looks
    setTimeout(() => flush(), 1500);
    const boot = document.readyState === 'loading' ? 'DOMContentLoaded' : null;
    if (boot) document.addEventListener(boot, () => setTimeout(() => flush(), 1500));
    arm();
    notify();
    return count();
  }

  return { add, remove, list, count, flush, watch, onChange: (fn) => { watchers.push(fn); fn(list()); }, MAX_ITEMS };
})();

window.Outbox = Outbox;
