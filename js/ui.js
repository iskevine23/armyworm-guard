/* Shared browser helpers for every page: API calls, session, small DOM builder, formatting,
   toasts, modals and the header account bar. No framework.
   All text is inserted with textContent, so data from users or the AI can never inject HTML. */

/* ---------------- API ---------------- */

async function apiCall(method, url, body, headers) {
  const opts = { method, headers: { ...(headers || {}) }, credentials: 'same-origin' };
  if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  // a locked phone asks the server for nothing until the PIN is in: the farm must not load behind
  // the lock screen and then be handed over by a peek at the DOM
  if (typeof Pin !== 'undefined' && Pin.blocked && Pin.blocked()) await Pin.done();
  const canRecall = method === 'GET' && typeof Offline !== 'undefined';
  let res;
  try { res = await fetch(url, opts); }
  catch {
    // the request never left the phone: answer from the last good copy, or say so plainly
    const saved = canRecall ? Offline.recall(url) : null;
    if (saved) return saved.data;
    const tail = typeof Offline !== 'undefined'
      ? Offline.say('offlineWrite', null, 'No connection. Check your internet and try again.')
      : 'No connection. Check your internet and try again.';
    throw new Error(tail);
  }
  const raw = await res.text();
  let data;
  try { data = raw ? JSON.parse(raw) : {}; }
  catch { throw new Error('Server returned ' + res.status + ': ' + raw.slice(0, 140)); }
  if (!res.ok || data.error) {
    const err = new Error(data.error || ('Request failed (' + res.status + ')'));
    err.status = res.status;
    throw err;                                   // the server answered: never paper over it with a saved copy
  }
  if (method === 'GET' && typeof Offline !== 'undefined') Offline.remember(url, data);
  return data;
}
const API = {
  get: (u) => apiCall('GET', u),
  post: (u, b, h) => apiCall('POST', u, b || {}, h),
  put: (u, b) => apiCall('PUT', u, b || {}),
  del: (u) => apiCall('DELETE', u),
};

/* ---------------- session ---------------- */

let SESSION = null; // { user, profile, unreadNotifications, demo? }
const DEMO = { mode: false, persona: 'farmer' }; // set when the server runs with DEMO_MODE=1
const DEMO_PAGES = { farmer: 'farmer.html', advisor: 'advisor.html', admin: 'admin.html' };

async function loadSession() {
  try { SESSION = await API.get('/api/auth?action=me'); }
  catch { SESSION = { user: null }; }
  // a phone locked with a PIN stays locked until it is opened — before anything is drawn
  if (SESSION && SESSION.user && typeof Pin !== 'undefined'
      && Pin.forUser(SESSION.user.id) && !Pin.unlocked(SESSION.user.id)) {
    const opened = await Pin.ask(SESSION.user);
    if (!opened) SESSION = { user: null };
  }
  if (SESSION && SESSION.demo) {
    DEMO.mode = true;
    DEMO.persona = SESSION.demo.persona || (SESSION.user && SESSION.user.role) || 'farmer';
  }
  return SESSION;
}

function dashboardFor(role) {
  return role === 'admin' ? 'admin.html' : role === 'advisor' ? 'advisor.html' : 'farmer.html';
}

// Sends visitors to the login page and users with the wrong role to their own dashboard
async function requireRole(roles) {
  const s = await loadSession();
  if (!s.user) {
    location.replace('login.html?next=' + encodeURIComponent(location.pathname.replace(/^\//, '') + location.hash));
    return null;
  }
  if (!roles.includes(s.user.role)) {
    location.replace(dashboardFor(s.user.role) + location.hash);
    return null;
  }
  return s;
}

async function logout() {
  try { await API.post('/api/auth?action=logout'); } catch {}
  if (typeof Offline !== 'undefined') Offline.forget();   // nothing about this farmer stays on the phone
  if (typeof Pin !== 'undefined') Pin.lock();             // and the lock is back on for the next person
  location.href = 'index.html';
}

if (typeof Offline !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => Offline.watch());
  else Offline.watch();
}

/* ---------------- language ---------------- */

// Fill every marked element from the dictionary. Used by the staff screens, which (unlike the
// farmer dashboard) have no page-specific applyLang of their own.
function applyI18n(root) {
  const scope = root || document;
  scope.querySelectorAll('[data-i18n]').forEach((el) => { el.textContent = t(el.dataset.i18n); });
  scope.querySelectorAll('[data-i18n-placeholder]').forEach((el) => { el.placeholder = t(el.dataset.i18nPlaceholder); });
  scope.querySelectorAll('[data-i18n-title]').forEach((el) => { el.title = t(el.dataset.i18nTitle); });
  scope.querySelectorAll('[data-i18n-aria]').forEach((el) => { el.setAttribute('aria-label', t(el.dataset.i18nAria)); });
  if (typeof lang === 'string') document.documentElement.lang = lang;
}

const storedLangChoice = () => { try { return localStorage.getItem('lang'); } catch { return null; } };

// The selector in the header, on a page that does not have the farmer's own wiring.
function setupLangSelect(select, onChange) {
  if (!select) return;
  select.value = lang;
  select.addEventListener('change', () => {
    lang = select.value === 'rw' ? 'rw' : 'en';
    try { localStorage.setItem('lang', lang); } catch { /* private mode */ }
    applyI18n();
    if (onChange) onChange(lang);
    API.put('/api/me?action=profile', { preferredLang: lang }).catch(() => {});
  });
}

/* ---------------- DOM ---------------- */

// h('div.card', { onclick, dataset, style, type, ... }, child, 'text', [children])
function h(tag, attrs, ...children) {
  const [name, ...classes] = tag.split('.');
  const el = document.createElement(name || 'div');
  if (classes.length) el.className = classes.join(' ');
  if (attrs && (typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs))) {
    children.unshift(attrs);
    attrs = null;
  }
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k === 'class') el.className += ' ' + v;
    else if (k in el && typeof v !== 'string') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  const add = (c) => {
    if (c === undefined || c === null || c === false) return;
    if (Array.isArray(c)) return c.forEach(add);
    el.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
  };
  children.forEach(add);
  return el;
}
const byId = (id) => document.getElementById(id);
function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); return el; }

/* ---------------- formatting ---------------- */

function fmtTime(iso) {
  if (!iso) return '—';
  try { return new Date(iso).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' }); }
  catch { return String(iso); }
}
function fmtAgo(iso) {
  if (!iso) return '';
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return Math.round(s / 60) + ' min ago';
  if (s < 86400) return Math.round(s / 3600) + ' h ago';
  if (s < 86400 * 14) return Math.round(s / 86400) + ' d ago';
  return fmtTime(iso);
}
const pct = (x) => Math.round((Number(x) || 0) * 100) + '%';
const label = (s) => String(s || '').replace(/_/g, ' ');
function mapsLink(lat, lng) {
  if (typeof lat !== 'number' || typeof lng !== 'number') return null;
  return h('a', { href: 'https://www.google.com/maps?q=' + lat.toFixed(5) + ',' + lng.toFixed(5), target: '_blank', rel: 'noopener' }, lat.toFixed(4) + ', ' + lng.toFixed(4));
}

const STATUS_TONE = {
  open: 'warn', in_progress: 'info', awaiting_farmer: 'muted', resolved: 'ok', closed: 'muted',
  suspected: 'warn', investigating: 'info', confirmed: 'bad', false_alarm: 'muted',
  sent: 'ok', failed: 'bad', pending: 'warn', skipped: 'muted',
  active: 'ok', suspended: 'bad',
  low: 'muted', normal: 'muted', high: 'warn', urgent: 'bad',
};
function pill(value, text) { return h('span.pill-status.' + (STATUS_TONE[value] || 'muted'), text || label(value)); }
function stageBadge(stage) { return h('span.badge.' + (stage || 'none'), typeof tl === 'function' ? tl('stage_', stage || 'none') : stage); }

/* ---------------- feedback ---------------- */

function toast(msg, kind) {
  let box = byId('toasts');
  if (!box) { box = h('div.toasts', { id: 'toasts' }); document.body.appendChild(box); }
  const t = h('div.toast' + (kind ? '.' + kind : ''), { role: 'status' }, msg);
  box.appendChild(t);
  // Longer messages (e.g. "the database is misconfigured") need time to be read, and a tap dismisses them.
  const life = Math.min(16000, 4200 + String(msg).length * 30);
  t.addEventListener('click', () => t.remove());
  setTimeout(() => t.classList.add('gone'), life);
  setTimeout(() => t.remove(), life + 600);
}

function modal(title, body, actions) {
  const back = h('div.modal-back');
  const close = () => back.remove();
  const box = h('div.modal', { role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
    h('div.modal-head', h('h2', title), h('button.icon-btn', { type: 'button', 'aria-label': 'Close', onclick: close }, '×')),
    h('div.modal-body', body),
    actions ? h('div.modal-actions', actions) : null
  );
  back.appendChild(box);
  back.addEventListener('click', (e) => { if (e.target === back) close(); });
  document.addEventListener('keydown', function esc(e) { if (e.key === 'Escape') { close(); document.removeEventListener('keydown', esc); } });
  document.body.appendChild(back);
  const first = box.querySelector('input, textarea, select');
  if (first) setTimeout(() => first.focus(), 30);
  return { close, el: box };
}

function confirmBox(title, text, okLabel) {
  return new Promise((resolve) => {
    let done = false;
    const m = modal(title, h('p', text), [
      h('button.secondary', { type: 'button', onclick: () => { done = true; m.close(); resolve(false); } }, 'Cancel'),
      h('button', { type: 'button', onclick: () => { done = true; m.close(); resolve(true); } }, okLabel || 'OK'),
    ]);
    const obs = new MutationObserver(() => { if (!document.body.contains(m.el) && !done) { resolve(false); obs.disconnect(); } });
    obs.observe(document.body, { childList: true });
  });
}

// runs fn while disabling the button and showing errors as a toast
async function busy(btn, fn) {
  const old = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = '…'; }
  try { return await fn(); }
  catch (err) { toast(err.message, 'bad'); throw err; }
  finally { if (btn) { btn.disabled = false; btn.textContent = old; } }
}

function field(labelText, input, hint) {
  const id = input.id || ('f' + Math.random().toString(36).slice(2, 8));
  input.id = id;
  return h('div.field', h('label', { for: id }, labelText), input, hint ? h('div.hint', hint) : null);
}

/* ---------------- header account bar + notifications ---------------- */

function renderAccountBar(container, opts) {
  opts = opts || {};
  clear(container);
  const s = SESSION;
  if (DEMO.mode) {
    const here = (location.pathname.split('/').pop() || 'index.html') + location.hash;
    const bar = h('span.demo-switch', h('span.demo-tag', 'DEMO'));
    ['farmer', 'advisor', 'admin'].forEach((p, i) => {
      if (i) bar.appendChild(h('span.demo-sep', '·'));
      const href = '/api/demo?action=switch&persona=' + p + '&next=' + encodeURIComponent(
        DEMO_PAGES[p] === (location.pathname.split('/').pop() || '') ? here : DEMO_PAGES[p]);
      bar.appendChild(p === DEMO.persona
        ? h('strong', p[0].toUpperCase() + p.slice(1))
        : h('a', { href }, p[0].toUpperCase() + p.slice(1)));
    });
    container.appendChild(bar);
    if (s && s.user) {
      const bell = h('button.icon-btn.bell', { type: 'button', 'aria-label': 'Notifications', title: 'Notifications', onclick: () => openNotifications(bell) }, '🔔',
        s.unreadNotifications ? h('span.dot', String(Math.min(99, s.unreadNotifications))) : null);
      container.appendChild(bell);
      container.appendChild(h('span.who', { title: 'Demo account' }, s.user.fullName.split(' ')[0]));
    }
    return;
  }
  if (!s || !s.user) {
    container.appendChild(h('a.btn.secondary.small', { href: 'login.html' }, opts.loginLabel || 'Log in'));
    container.appendChild(h('a.btn.small', { href: 'login.html#register' }, opts.registerLabel || 'Create account'));
    return;
  }
  const u = s.user;
  if (opts.showDashboardLink) container.appendChild(h('a.btn.small', { href: dashboardFor(u.role) }, opts.dashboardLabel || 'My dashboard'));
  const bell = h('button.icon-btn.bell', { type: 'button', 'aria-label': 'Notifications', title: 'Notifications', onclick: () => openNotifications(bell) }, '🔔',
    s.unreadNotifications ? h('span.dot', String(Math.min(99, s.unreadNotifications))) : null);
  container.appendChild(bell);
  container.appendChild(h('span.who', { title: u.email }, u.fullName.split(' ')[0], h('span.role', label(u.role))));
  container.appendChild(h('button.btn.secondary.small', { type: 'button', onclick: logout }, opts.logoutLabel || 'Log out'));
}

async function openNotifications(bell) {
  const list = h('div.notif-list', h('p.muted', 'Loading…'));
  const m = modal('Notifications', list, [
    h('button.secondary', { type: 'button', onclick: async () => { await API.post('/api/me?action=read', { all: true }); m.close(); refreshBell(bell); } }, 'Mark all read'),
  ]);
  try {
    const d = await API.get('/api/me?action=notifications');
    clear(list);
    if (!d.notifications.length) list.appendChild(h('p.muted', 'No notifications yet.'));
    d.notifications.forEach((n) => {
      list.appendChild(h('a.notif' + (n.read ? '' : '.unread'), {
        href: n.link || '#',
        onclick: async () => { try { await API.post('/api/me?action=read', { ids: [n.id] }); } catch {} m.close(); },
      }, h('div.notif-title', n.title), n.body ? h('div.notif-body', n.body) : null, h('div.notif-time', fmtAgo(n.createdAt))));
    });
  } catch (err) { clear(list).appendChild(h('p.warn', err.message)); }
}

async function refreshBell(bell) {
  try {
    const d = await API.get('/api/me?action=notifications&unread=1');
    if (SESSION) SESSION.unreadNotifications = d.unread;
    const dot = bell && bell.querySelector('.dot');
    if (dot) dot.remove();
    if (bell && d.unread) bell.appendChild(h('span.dot', String(Math.min(99, d.unread))));
  } catch {}
}

/* ---------------- tabs driven by the URL hash (#tab or #tab-123) ---------------- */

function setupTabs(names, onShow) {
  function show() {
    const raw = (location.hash || '').replace('#', '');
    const m = raw.match(/^([a-z]+)(?:-(\d+))?$/);
    let name = m ? m[1] : '';
    const idArg = m && m[2] ? Number(m[2]) : null;
    // links in emails use #request-12 / #outbreak-3
    const alias = { request: 'requests', outbreak: 'outbreaks', case: 'requests' };
    if (alias[name] && names.includes(alias[name])) name = alias[name];
    if (!names.includes(name)) name = names[0];
    document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === 'view-' + name));
    document.querySelectorAll('.tabs [data-view]').forEach((b) => {
      b.classList.toggle('active', b.dataset.view === name);
      b.setAttribute('aria-current', b.dataset.view === name ? 'page' : 'false');
    });
    onShow(name, idArg);
  }
  document.querySelectorAll('.tabs [data-view]').forEach((b) => b.addEventListener('click', () => {
    if (location.hash === '#' + b.dataset.view) show(); else location.hash = b.dataset.view;
  }));
  window.addEventListener('hashchange', show);
  show();
}

/* ---------------- small map helper (Leaflet + OpenStreetMap) ---------------- */

function makeMap(el) {
  if (typeof L === 'undefined') { el.style.display = 'none'; return null; }
  el.style.display = 'block';
  const map = L.map(el, { scrollWheelZoom: false });
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 18, attribution: '© OpenStreetMap contributors' }).addTo(map);
  map.setView([-1.94, 29.87], 8); // Rwanda
  return map;
}

// Asks for an optional (or required) note in a modal. Resolves to the text, or null if cancelled.
function askNote(title, { required = false, placeholder = '', okLabel = 'Save' } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const ta = h('textarea', { rows: 4, maxlength: 2000, placeholder });
    const err = h('div.form-msg');
    const finish = (v) => { if (!settled) { settled = true; m.close(); resolve(v); } };
    const m = modal(title, [field(required ? 'Note (required)' : 'Note (optional)', ta), err], [
      h('button.secondary', { type: 'button', onclick: () => finish(null) }, 'Cancel'),
      h('button', { type: 'button', onclick: () => {
        if (required && !ta.value.trim()) { err.textContent = 'Please write a short note.'; err.className = 'form-msg bad'; return; }
        finish(ta.value.trim());
      } }, okLabel),
    ]);
    const obs = new MutationObserver(() => { if (!document.body.contains(m.el)) { obs.disconnect(); if (!settled) { settled = true; resolve(null); } } });
    obs.observe(document.body, { childList: true });
  });
}

/* ---------------- the menu that steps aside on a phone ----------------
   Under 861px css/style.css turns the dashboard tabs (and the home-page
   section links) into a drawer parked off the left edge. This is the one
   button that opens it: it keeps the state on <body>, mirrors it in
   aria-expanded, and closes on Escape, on the dimmed background, on picking
   an item, on a hash change and when the screen grows back to desktop.
   The nav element itself is never rebuilt, so the click handlers and the
   aria-current wiring from setupTabs() keep working exactly as before. */

function setupNavDrawer() {
  const nav = document.getElementById('siteMenu');
  const toggle = document.querySelector('.nav-toggle');
  if (!nav || !toggle || nav.dataset.drawer === 'on') return;
  nav.dataset.drawer = 'on';

  // the staff dashboards are English-only and never run applyLang, so translate
  // the drawer only where the nav itself is translated
  const navTranslated = !!nav.querySelector('[data-i18n]');
  const label = (key, fallback) => (navTranslated && typeof t === 'function' ? t(key) : fallback);

  // the drawer carries its own title and close button, so you never have to
  // aim back at the header to get out
  const title = h('span.nav-drawer-title', { 'data-i18n': 'menuLabel' }, label('menuLabel', 'Menu'));
  const closeLabel = h('span.sr-only', { 'data-i18n': 'menuClose' }, label('menuClose', 'Close menu'));
  const closeBtn = h('button.nav-drawer-close', { type: 'button' },
    h('span', { 'aria-hidden': 'true' }, '×'), closeLabel);
  const head = h('div.nav-drawer-head', title, closeBtn);
  nav.insertBefore(head, nav.firstChild);

  // On a wide screen the page-wide search is the chip in the header. On a phone the
  // header keeps four things, so the same action becomes the first row of the sheet:
  // it closes the sheet and presses the chip that js/command.js already wired up.
  const searchRow = h('button.nav-drawer-search', { type: 'button', 'data-i18n': 'cmdTrigger' }, label('cmdTrigger', 'Search the app'));
  searchRow.addEventListener('click', () => {
    closeDrawer(false);
    const chip = document.querySelector('.cmdk-trigger');
    if (chip) chip.click();
  });
  nav.insertBefore(searchRow, head.nextSibling);

  const scrim = h('div.nav-scrim');
  document.body.appendChild(scrim);

  const mq = window.matchMedia ? window.matchMedia('(max-width: 860px)') : { matches: false, addEventListener() {} };
  const isPhone = () => !!mq.matches;
  const rows = () => [...nav.querySelectorAll('button, a[href]')].filter((el) => !el.disabled);

  /* The page is wrapped in .wrap, which is a stacking context of its own
     (position:relative + z-index:1). A drawer painted in there can never rise
     above anything the page puts at body level — including its own scrim,
     which would then sit on top of it and swallow every tap. So on a phone the
     nav is lifted out to <body> (and put back on a wide screen). Moving a node
     keeps its listeners, its id, its classes and its aria wiring intact. */
  const home = { parent: nav.parentNode, next: nav.nextSibling };
  function parkNav() {
    if (isPhone()) {
      if (nav.parentNode !== document.body) document.body.appendChild(nav);
    } else if (nav.parentNode === document.body && home.parent && home.parent.isConnected) {
      home.parent.insertBefore(nav, home.next && home.next.isConnected ? home.next : null);
    }
  }
  parkNav();

  let open = false;
  let restoreTo = null;

  function syncInert() {
    // off-canvas rows should not take keyboard or screen-reader focus
    if (!isPhone() || open) nav.removeAttribute('inert');
    else nav.setAttribute('inert', '');
  }

  function openDrawer() {
    if (!isPhone()) return;
    open = true;
    restoreTo = document.activeElement;
    document.body.classList.add('nav-open');
    toggle.setAttribute('aria-expanded', 'true');
    nav.removeAttribute('inert');
    // land on the first destination: past the title, the close button and the search row
    const first = [...nav.children].find((el) => el.matches('button[data-view], a[href]')) || rows()[0];
    if (first && first.focus) first.focus({ preventScroll: true });
    syncBar();
  }

  function closeDrawer(restore) {
    if (!open) return;
    open = false;
    document.body.classList.remove('nav-open');
    toggle.setAttribute('aria-expanded', 'false');
    syncInert();
    if (restore !== false && restoreTo && restoreTo.focus) restoreTo.focus({ preventScroll: true });
    restoreTo = null;
    syncBar();
  }

  /* ---- the bar at the bottom, where the thumb already is ----
     Three destinations (four when that is all there is) stay at thumb height
     the whole time; everything else lives in the sheet, which still lists every
     tab. Each item is a plain link to the hash the tab itself uses, so the bar
     adds a way in, not a second router — setupTabs() keeps marking the real
     tabs and the bar simply mirrors that mark. */
  const BAR_SLOTS = 3;
  const barItems = [...nav.children].filter((el) => el.matches('button[data-view], a[href]'));
  const primary = barItems.length > BAR_SLOTS + 1 ? barItems.slice(0, BAR_SLOTS) : barItems;
  const bar = h('nav.tabbar', { 'aria-label': 'Sections' });
  const mirror = primary.map((orig) => {
    const href = orig.dataset.view ? '#' + orig.dataset.view : (orig.getAttribute('href') || '#');
    const text = h('span.tabbar-label', orig.textContent.trim());
    if (orig.dataset.i18n) text.dataset.i18n = orig.dataset.i18n;   // applyLang() keeps it translated
    const item = h('a.tabbar-item', { href }, text);
    bar.appendChild(item);
    return { item, orig };
  });
  let moreBtn = null;
  if (barItems.length > primary.length) {
    moreBtn = h('button.tabbar-item.tabbar-more', { type: 'button', 'aria-controls': 'siteMenu', 'aria-expanded': 'false' },
      h('span.tabbar-dots', { 'aria-hidden': 'true' }, h('span'), h('span'), h('span')),
      h('span.tabbar-label', { 'data-i18n': 'menuMore' }, label('menuMore', 'More')));
    moreBtn.addEventListener('click', () => (open ? closeDrawer() : openDrawer()));
    bar.appendChild(moreBtn);
  }
  document.body.appendChild(bar);
  document.body.classList.add('has-tabbar');

  // one source of truth for "where am I": whatever the real tab says, the bar says
  function syncBar() {
    mirror.forEach(({ item, orig }) => {
      const current = orig.getAttribute('aria-current');
      const on = current === 'page' || current === 'true' || orig.classList.contains('active');
      item.classList.toggle('active', on);
      if (on) item.setAttribute('aria-current', 'page');
      else item.removeAttribute('aria-current');
    });
    if (moreBtn) moreBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
  }
  // a pick or a change of language must not need a refresh
  if (typeof MutationObserver === 'function') {
    const watch = new MutationObserver(syncBar);
    primary.forEach((orig) => watch.observe(orig, { attributes: true, attributeFilter: ['class', 'aria-current'] }));
  }
  syncBar();

  toggle.addEventListener('click', () => (open ? closeDrawer() : openDrawer()));
  closeBtn.addEventListener('click', () => closeDrawer());
  scrim.addEventListener('click', () => closeDrawer());
  // choosing a destination: the tab handler sets location.hash and the view swaps
  nav.addEventListener('click', (e) => { if (e.target.closest('button, a')) closeDrawer(false); });
  window.addEventListener('hashchange', () => closeDrawer(false));
  mq.addEventListener('change', () => { closeDrawer(false); parkNav(); syncInert(); });

  document.addEventListener('keydown', (e) => {
    if (!open) return;
    if (e.key === 'Escape') { e.preventDefault(); closeDrawer(); return; }
    if (e.key !== 'Tab') return;
    const items = rows();                                  // keep Tab inside the drawer
    if (!items.length) return;
    const first = items[0];
    const last = items[items.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  });

  syncInert();
  // a rotation or a resize past the breakpoint must never leave the page locked
  window.addEventListener('resize', () => { if (!isPhone()) { closeDrawer(false); parkNav(); syncInert(); } });
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', setupNavDrawer);
else setupNavDrawer();
