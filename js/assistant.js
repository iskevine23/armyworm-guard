/* The assistant, one tap away on every page.

   Two shapes, because the pages are not the same:
   - on the farmer dashboard the chat already exists as the "Assistant" tab, so the floating
     button takes you there instead of opening a second chat with its own history;
   - everywhere else it opens a small panel with the same behaviour as that tab.

   The assistant needs an account (it spends the Gemini quota), so a signed-out visitor gets a
   short explanation and a way in, never a dead end. Nothing is stored: the conversation lives in
   this page load only, and the server keeps no transcript.

   Uses the shared helpers from js/ui.js (API, SESSION, loadSession) and js/i18n.js (t, lang). */
(function () {
  'use strict';

  const onDashboard = !!document.getElementById('view-assistant');
  const history = [];           // [{ role: 'user'|'model', text }]
  const MAX_TURNS = 7;          // same window the dashboard chat sends
  let panel, fab, log, input, send, chips, lockedBox, rowBox;
  let busy = false;
  let opened = false;
  let signedIn = null;          // null = not checked yet

  const t2 = (key) => (typeof t === 'function' ? t(key) : key);
  const reduceMotion = () => (typeof Motion !== 'undefined' && Motion.reduce && Motion.reduce());

  /* ---------- markup (inline SVG only: no icon font, no CDN) ---------- */

  const CHAT_ICON =
    '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
    '<path d="M4 5.5A2.5 2.5 0 0 1 6.5 3h11A2.5 2.5 0 0 1 20 5.5v7A2.5 2.5 0 0 1 17.5 15H10l-4.6 4.1A.8.8 0 0 1 4 18.5V5.5Z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/>' +
    '<circle cx="9" cy="9.2" r="1.05" fill="currentColor"/><circle cx="12.5" cy="9.2" r="1.05" fill="currentColor"/><circle cx="16" cy="9.2" r="1.05" fill="currentColor"/>' +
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

    if (onDashboard) {
      // the chat already lives on this page: the button is a shortcut, not a second chat
      fab.classList.add('assist-fab-link');
      refresh();
      return;
    }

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
    const close = el('button', 'assist-close', '×');
    close.type = 'button';
    close.id = 'assistClose';
    close.addEventListener('click', () => closePanel(true));
    head.append(title, close);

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
    document.body.appendChild(panel);

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && panel && !panel.hidden) closePanel(true);
    });
    // the language can change under us (the homepage selector), so refresh the labels
    document.addEventListener('change', (e) => {
      if (e.target && e.target.id === 'langSelect') refresh();
    });

    refresh();
    watchModals();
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

  /* ---------- text, rebuilt whenever the language changes ---------- */

  function refresh() {
    if (!fab) return;
    fab.setAttribute('aria-label', t2('assistantOpen'));
    fab.setAttribute('title', t2('assistantOpen'));
    const label = fab.querySelector('.assist-fab-label');
    if (label) label.textContent = t2('assistantOpen');
    if (onDashboard) return;

    panel.querySelector('#assistTitle').textContent = t2('assistantTitle');
    panel.querySelector('#assistClose').setAttribute('aria-label', t2('assistantClose'));
    panel.querySelector('#assistIntro').textContent = t2('assistantIntro');
    panel.querySelector('#assistNote').textContent = t2('chatDisclaimer');
    input.placeholder = t2('chatPlaceholder');
    send.textContent = t2('ask');
    renderLocked();
    renderChips();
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
    if (onDashboard) {
      location.hash = 'assistant';
      const box = document.getElementById('chatInput');
      if (box) setTimeout(() => box.focus({ preventScroll: true }), 60);
      return;
    }
    if (panel.hidden) openPanel(); else closePanel(true);
  }

  async function openPanel() {
    // a scan may have finished since the panel was last built, so refresh the examples first
    refresh();
    panel.hidden = false;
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
      const d = await API.post('/api/chat', payload);
      pending.textContent = d.reply;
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
  window.Assistant = { refresh: () => { if (fab) refresh(); }, open: () => { if (panel && panel.hidden) openPanel(); } };
})();
