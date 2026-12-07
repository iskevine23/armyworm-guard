/* The assistant, one tap away on every page.

   There is exactly one chat, and it is this panel: tapping the button opens it on the page you are
   already on, with no navigation and no tab switch. On a wide screen it docks to the right edge and
   the page gives up that strip of width, so it never sits on top of what you are reading; on a
   tablet it floats in the corner; on a phone it is the whole screen.

   The assistant needs an account (it keeps a history and reaches an advisor), so a signed-out visitor gets a
   short explanation and a way in, never a dead end. Nothing is stored: the conversation lives in
   this page load only, and the server keeps no transcript.

   Uses the shared helpers from js/ui.js (API, SESSION, loadSession) and js/i18n.js (t, lang). */
(function () {
  'use strict';

  const history = [];           // [{ role: 'user'|'model', text }]
  const MAX_TURNS = 7;          // same window the dashboard chat sends
  let panel, fab, log, input, send, chips, lockedBox, rowBox;
  let busy = false;
  let opened = false;
  let signedIn = null;          // null = not checked yet
  let back, expand;             // dimmed page behind a full-screen panel, and the size toggle
  let fullPref = false;         // the size the person chose on a big screen (remembered)
  let narrowQuery = null;       // phones always get the whole screen

  try { fullPref = localStorage.getItem('assistFull') === '1'; } catch { /* private mode */ }

  const t2 = (key) => (typeof t === 'function' ? t(key) : key);
  const reduceMotion = () => (typeof Motion !== 'undefined' && Motion.reduce && Motion.reduce());

  /* ---------- markup (inline SVG only: no icon font, no CDN) ---------- */

  const CHAT_ICON =
    '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
    '<path d="M4 5.5A2.5 2.5 0 0 1 6.5 3h11A2.5 2.5 0 0 1 20 5.5v7A2.5 2.5 0 0 1 17.5 15H10l-4.6 4.1A.8.8 0 0 1 4 18.5V5.5Z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/>' +
    '<circle cx="9" cy="9.2" r="1.05" fill="currentColor"/><circle cx="12.5" cy="9.2" r="1.05" fill="currentColor"/><circle cx="16" cy="9.2" r="1.05" fill="currentColor"/>' +
    '</svg>';

  const EXPAND_ICON =
    '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
    '<path d="M9 4H4v5M15 4h5v5M15 20h5v-5M9 20H4v-5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>' +
    '</svg>';
  const SHRINK_ICON =
    '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
    '<path d="M4 9h5V4M20 9h-5V4M20 15h-5v5M4 15h5v5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>' +
    '</svg>';

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function mount() {
    if (document.getElementById('assistFab')) return; // never double up

    fab = document.createElement('button');
    fab.type = 'button';
    fab.id = 'assistFab';
    fab.className = 'assist-fab';
    fab.setAttribute('aria-label', t2('assistantOpen'));
    fab.setAttribute('title', t2('assistantOpen'));
    fab.innerHTML = CHAT_ICON + '<span class="assist-fab-label"></span>';
    fab.addEventListener('click', onFab);

    document.body.appendChild(fab);

    panel = document.createElement('aside');
    panel.id = 'assistPanel';
    panel.className = 'assist-panel';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'false');
    panel.setAttribute('aria-labelledby', 'assistTitle');
    panel.hidden = true;

    const head = el('div', 'assist-head');
    const title = el('strong', null, '');
    title.id = 'assistTitle';
    const headActions = el('div', 'assist-head-actions');

    expand = el('button', 'assist-expand');
    expand.type = 'button';
    expand.id = 'assistExpand';
    expand.setAttribute('aria-pressed', 'false');
    expand.innerHTML = EXPAND_ICON;
    expand.addEventListener('click', toggleFull);

    const close = el('button', 'assist-close', '×');
    close.type = 'button';
    close.id = 'assistClose';
    close.addEventListener('click', () => closePanel(true));

    headActions.append(expand, close);
    head.append(title, headActions);

    const intro = el('p', 'assist-intro');
    intro.id = 'assistIntro';

    log = el('div', 'assist-log');
    log.id = 'assistLog';
    log.setAttribute('aria-live', 'polite');

    chips = el('div', 'assist-chips');
    chips.id = 'assistChips';

    rowBox = el('div', 'assist-row');
    rowBox.id = 'assistRow';
    input = document.createElement('input');
    input.type = 'text';
    input.id = 'assistInput';
    input.maxLength = 400;
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); send2(input.value); }
    });
    send = el('button', null, '');
    send.type = 'button';
    send.id = 'assistSend';
    send.addEventListener('click', () => send2(input.value));
    rowBox.append(input, send);

    lockedBox = el('div', 'assist-locked');
    lockedBox.id = 'assistLocked';
    lockedBox.hidden = true;

    const note = el('p', 'risk-basis assist-note');
    note.id = 'assistNote';

    panel.append(head, intro, log, chips, rowBox, lockedBox, note);

    // a full-screen panel needs something to dim the page and to click away on
    back = el('div', 'assist-back');
    back.id = 'assistBack';
    back.hidden = true;
    back.addEventListener('click', () => closePanel(true));

    document.body.append(back, panel);

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && panel && !panel.hidden) closePanel(true);
    });
    // the language can change under us (the homepage selector), so refresh the labels
    document.addEventListener('change', (e) => {
      if (e.target && e.target.id === 'langSelect') refresh();
    });

    // phones always fill the screen; a big screen follows the choice made with the toggle
    try {
      narrowQuery = window.matchMedia('(max-width: 719px)');
      if (narrowQuery.addEventListener) narrowQuery.addEventListener('change', applySize);
      else if (narrowQuery.addListener) narrowQuery.addListener(applySize);
    } catch { /* no matchMedia: the width check in applySize still works */ }
    window.addEventListener('resize', applySize);

    refresh();
    watchModals();
    applySize();

    // old links (farmer.html#assistant, emails, the palette) still open the same panel
    if (location.hash === '#assistant') openPanel();
    window.addEventListener('hashchange', () => {
      if (location.hash === '#assistant' && panel.hidden) openPanel();
    });
  }

  // A modal is a decision the page wants you to finish: the floating button gets out of its way.
  function watchModals() {
    const sync = () => {
      const open = !!document.querySelector('.modal-back');
      fab.style.display = open ? 'none' : '';
      if (open && panel && !panel.hidden) closePanel(false);
    };
    if (typeof MutationObserver === 'function') {
      new MutationObserver(sync).observe(document.body, { childList: true });
    }
    sync();
  }

  /* ---------- full screen or corner panel, decided by the screen ---------- */

  // Width is the source of truth; matchMedia is only an extra trigger, since its .matches can
  // lag behind a resize in some embedded browsers.
  function isNarrow() {
    return window.innerWidth < 720;
  }

  // Wide enough for a 384 px rail to be worth the space it takes from the page.
  function isWide() {
    return window.innerWidth >= 1024;
  }

  function applySize() {
    if (!panel || !expand) return;
    const open = !panel.hidden;
    const narrow = isNarrow();
    const full = narrow || fullPref;              // a phone has no corner to speak of
    // on a wide screen the panel takes a slice of the page instead of a slice of the content
    const docked = !narrow && isWide() && !fullPref;
    panel.classList.toggle('is-fullscreen', full);
    panel.classList.toggle('is-docked', docked);
    // the toggle is pointless where the panel already fills the screen
    expand.hidden = narrow;
    expand.innerHTML = full ? SHRINK_ICON : EXPAND_ICON;
    expand.setAttribute('aria-pressed', String(full));
    // leaving full screen goes back to the side on a wide screen, to the corner otherwise
    const awayKey = isWide() ? 'assistantDock' : 'assistantShrink';
    expand.setAttribute('aria-label', t2(full ? awayKey : 'assistantExpand'));
    expand.setAttribute('title', t2(full ? awayKey : 'assistantExpand'));
    back.hidden = !(full && open);
    // behind a full-screen panel the page must not scroll, and the button is not needed
    document.body.classList.toggle('assist-locked', full && !!open);
    // a docked panel owns the right-hand strip, so the page makes room for it
    document.body.classList.toggle('assist-docked', docked && !!open);
  }

  function toggleFull() {
    fullPref = !panel.classList.contains('is-fullscreen');
    try { localStorage.setItem('assistFull', fullPref ? '1' : '0'); } catch { /* private mode */ }
    applySize();
    if (signedIn) input.focus({ preventScroll: true });
  }

  /* ---------- text, rebuilt whenever the language changes ---------- */

  function refresh() {
    if (!fab) return;
    fab.setAttribute('aria-label', t2('assistantOpen'));
    fab.setAttribute('title', t2('assistantOpen'));
    const label = fab.querySelector('.assist-fab-label');
    if (label) label.textContent = t2('assistantOpen');

    panel.querySelector('#assistTitle').textContent = t2('assistantTitle');
    panel.querySelector('#assistClose').setAttribute('aria-label', t2('assistantClose'));
    panel.querySelector('#assistIntro').textContent = t2('assistantIntro');
    panel.querySelector('#assistNote').textContent = t2('chatDisclaimer');
    input.placeholder = t2('chatPlaceholder');
    send.textContent = t2('ask');
    renderLocked();
    renderChips();
    applySize();
    // the welcome bubble follows the language too, unless the conversation already started
    if (!history.length && log) {
      log.textContent = '';
      log.appendChild(el('div', 'chat-msg chat-bot', t2('assistantIntro')));
    }
  }

  function renderLocked() {
    if (!lockedBox) return;
    const locked = signedIn === false;
    lockedBox.hidden = !locked;
    rowBox.hidden = locked;
    chips.hidden = locked;
    input.disabled = locked;
    send.disabled = locked || busy;
    if (!locked) return;
    lockedBox.textContent = '';
    lockedBox.append(
      el('strong', null, t2('assistantLockedTitle')),
      el('p', null, t2('assistantLockedText'))
    );
    const actions = el('div', 'actions');
    const signup = el('a', 'btn small', t2('btnRegister'));
    signup.href = 'login.html#register';
    const signin = el('a', 'btn small secondary', t2('btnLogin'));
    signin.href = 'login.html?next=' + encodeURIComponent(location.pathname.replace(/^\//, '') + location.hash);
    actions.append(signup, signin);
    lockedBox.appendChild(actions);
  }

  // Chips are examples, not a menu: they show the kind of question that works.
  function chipSet() {
    const set = [
      { key: 'chip1', qKey: 'chip1Q' },
      { key: 'chip4', qKey: 'chip4Q' },
      { key: 'chip2', qKey: 'chip2Q' },
      { key: 'chip3', qKey: 'chip3Q' },
    ];
    if (scanContext()) set.unshift({ key: 'chip5', qKey: 'chip5Q' });
    return set;
  }

  function renderChips() {
    if (!chips) return;
    chips.textContent = '';
    chipSet().forEach((c) => {
      const b = el('button', 'chip', t2(c.key));
      b.type = 'button';
      b.addEventListener('click', () => send2(t2(c.qKey)));
      chips.appendChild(b);
    });
  }

  /* ---------- the scan the page is showing, if any ---------- */

  function currentScan() {
    try { if (typeof lastScan !== 'undefined' && lastScan) return lastScan; } catch { /* not on this page */ }
    try { if (typeof lastBasic !== 'undefined' && lastBasic) return lastBasic; } catch { /* not on this page */ }
    return null;
  }
  function scanContext() {
    const s = currentScan();
    if (!s) return null;
    return {
      stage: s.stage,
      pest: s.pest,
      affectedArea: s.affectedArea,
      recommendation: s.recommendation,
      riskLevel: s.riskLevel || '',
      nutrient: s.nutrient && s.nutrient.label ? s.nutrient.label : (s.nutrient && s.nutrient.code) || '',
    };
  }
  function cropFor() {
    const s = currentScan();
    if (s && s.crop) return s.crop;
    try { if (typeof currentCrop === 'function') return currentCrop(); } catch { /* ignore */ }
    const pick = document.getElementById('cropSelect');
    return pick && pick.value ? pick.value : undefined;
  }

  /* ---------- opening and closing ---------- */

  function onFab() {
    if (panel.hidden) openPanel(); else closePanel(true);
  }

  async function openPanel() {
    // a scan may have finished since the panel was last built, so refresh the examples first
    refresh();
    panel.hidden = false;
    document.body.classList.remove('assist-locked'); // a stale lock must not survive the reopen
    applySize();
    fab.classList.add('is-open');
    fab.setAttribute('aria-expanded', 'true');
    if (!opened) {
      opened = true;
      if (!reduceMotion() && typeof panel.animate === 'function') {
        panel.animate(
          [{ transform: 'translateY(12px)', opacity: 0 }, { transform: 'translateY(0)', opacity: 1 }],
          { duration: 220, easing: 'cubic-bezier(.2,.7,.3,1)' }
        );
      }
    }
    if (signedIn === null) await checkSession();
    if (signedIn) input.focus({ preventScroll: true });
    else panel.querySelector('#assistClose').focus({ preventScroll: true });
  }

  function closePanel(giveFocusBack) {
    if (!panel || panel.hidden) return;
    panel.hidden = true;
    if (back) back.hidden = true;
    document.body.classList.remove('assist-locked');
    document.body.classList.remove('assist-docked');
    applySize();
    fab.classList.remove('is-open');
    fab.setAttribute('aria-expanded', 'false');
    if (giveFocusBack) fab.focus({ preventScroll: true });
  }

  async function checkSession() {
    try {
      if (typeof SESSION !== 'undefined' && SESSION) signedIn = !!SESSION.user;
      else if (typeof loadSession === 'function') {
        const s = await loadSession();
        signedIn = !!(s && s.user);
      } else signedIn = false;
    } catch { signedIn = false; }
    renderLocked();
    if (signedIn) { renderChips(); }
  }

  /* ---------- the conversation ---------- */

  function addMsg(role, text) {
    const div = el('div', 'chat-msg ' + (role === 'user' ? 'chat-user' : 'chat-bot'), text);
    log.appendChild(div);
    log.scrollTop = log.scrollHeight;
    return div;
  }

  /* The same answers, with no network: js/brain-offline.js is our own knowledge engine,
     generated from lib/brain.js by scripts/build-brain.mjs, so the wording is identical to
     what the server would have said. Loaded lazily — it costs nothing until a send fails. */
  async function answerOnDevice(payload) {
    try {
      if (!window.UmurimaBrain) {
        const mod = await import(new URL('js/brain-offline.js?v=18', document.baseURI).href);
        window.UmurimaBrain = mod;
      }
      const out = await window.UmurimaBrain.chatReply(payload);   // lib/brain.js answers with the text itself
      return typeof out === 'string' && out ? out : null;
    } catch { return null; }
  }

  async function send2(text) {
    text = String(text || '').trim();
    if (!text || busy) return;
    if (signedIn === false) { renderLocked(); return; }
    busy = true;
    send.disabled = true;
    input.value = '';
    addMsg('user', text);
    history.push({ role: 'user', text });
    const pending = addMsg('model', t2('thinking'));
    try {
      const payload = {
        messages: history.slice(-MAX_TURNS),
        context: scanContext(),
        crop: cropFor(),
        lang: typeof lang === 'string' ? lang : 'en',
      };
      let d;
      try {
        d = await API.post('/api/chat', payload);
      } catch (err) {
        if (err && err.status) throw err;              // the server answered (401, 429…): keep its answer
        const onDevice = await answerOnDevice(payload); // nothing left the phone: run our own brain here
        if (!onDevice) throw err;
        d = { reply: onDevice, offline: true };
      }
      pending.textContent = d.reply;
      if (d.offline) {
        const tag = el('span', 'chat-offline-tag', ' · ' + t2('chatOffline'));
        pending.appendChild(tag);
      }
      history.push({ role: 'model', text: d.reply });
    } catch (err) {
      history.pop();
      if (err && err.status === 401) {
        // the session expired while the panel was open
        signedIn = false;
        pending.textContent = t2('assistantLockedText');
        renderLocked();
      } else {
        pending.textContent = t2('chatFail') + (err && err.message ? err.message : '');
      }
    } finally {
      busy = false;
      send.disabled = false;
      log.scrollTop = log.scrollHeight;
    }
  }

  /* ---------- go ---------- */

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount);
  else mount();

  // let other scripts refresh the widget after a scan or a language change
  window.Assistant = {
    refresh: () => { if (fab) refresh(); },
    open: () => { if (panel && panel.hidden) openPanel(); },
    close: () => { if (panel && !panel.hidden) closePanel(true); },
    toggle: () => { if (!panel) return; if (panel.hidden) openPanel(); else closePanel(true); },
  };
})();
