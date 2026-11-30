/* The command palette: one keystroke to anywhere in the app.
   Ctrl/⌘ K (or the search chip in the header) opens a list of pages and actions,
   filtered as you type. Arrow keys move, Enter opens, Escape closes.

   It talks to nothing: no API calls, no storage. Every entry is a link the user
   could reach by hand, so the palette only saves time — it never hides a feature.
   Loaded after js/i18n.js and js/ui.js on every page. */

(() => {
  const $q = (sel, root) => (root || document).querySelector(sel);
  const here = () => (location.pathname.split('/').pop() || 'index.html');

  let back = null, panel = null, input = null, list = null, empty = null;
  let rows = [];       // { el, run }
  let active = 0;
  let lastFocus = null;

  /* ---------------- what the palette can do ---------------- */

  function go(url) {
    const [path, hash] = String(url).split('#');
    const target = path || here();
    if (target === here() || (target === 'index.html' && (here() === '' || here() === '/'))) {
      if (hash) {
        const el = document.getElementById(hash);
        if (el) {
          el.scrollIntoView({ behavior: Motion && Motion.reduce && Motion.reduce() ? 'auto' : 'smooth', block: 'start' });
          return;
        }
      }
      location.hash = hash || '';
      return;
    }
    location.href = url;
  }

  function entries() {
    const user = (typeof SESSION !== 'undefined' && SESSION && SESSION.user) || null;
    const onHome = here() === 'index.html' || here() === '';
    const pages = [];
    pages.push({ id: 'home', label: t('cmdHome'), hint: 'index.html', icon: '⌂', run: () => (onHome ? window.scrollTo({ top: 0, behavior: 'smooth' }) : go('index.html')) });
    pages.push({ id: 'scan', label: t('cmdScan'), hint: 'index.html#scout', icon: '◉', run: () => go('index.html#scout') });
    pages.push({ id: 'conditions', label: t('cmdConditions'), hint: 'index.html#conditions', icon: '☁', run: () => go('index.html#conditions') });
    pages.push({ id: 'how', label: t('cmdHow'), hint: 'index.html#how', icon: '⋯', run: () => go('index.html#how') });
    pages.push({ id: 'faq', label: t('cmdFaq'), hint: 'index.html#faq', icon: '?', run: () => go('index.html#faq') });
    if (user) {
      pages.push({ id: 'dash', label: t('cmdDashboard'), hint: dashboardFor(user.role), icon: '▤', run: () => go(dashboardFor(user.role)) });
      if (user.role === 'farmer') {
        pages.push({ id: 'history', label: t('cmdHistory'), hint: 'farmer.html#history', icon: '↺', run: () => go('farmer.html#history') });
        pages.push({ id: 'requests', label: t('cmdRequests'), hint: 'farmer.html#requests', icon: '✎', run: () => go('farmer.html#requests') });
        pages.push({ id: 'nearby', label: t('cmdNearby'), hint: 'farmer.html#nearby', icon: '◎', run: () => go('farmer.html#nearby') });
      }
    } else {
      pages.push({ id: 'login', label: t('cmdLogin'), hint: 'login.html', icon: '→', run: () => go('login.html') });
    }

    const actions = [];
    actions.push({
      id: 'assistant', label: t('cmdAssistant'), hint: t('assistantTitle'), icon: '✦',
      run: () => {
        if (window.Assistant && typeof window.Assistant.open === 'function') window.Assistant.open();
        else if (typeof user !== 'undefined' && user && user.role === 'farmer') go('farmer.html#assistant');
        else if (user) go(dashboardFor(user.role));
        else go('login.html');
      },
    });
    if (user && user.role === 'farmer') {
      actions.push({
        id: 'scanNow', label: t('ctaScan'), hint: 'farmer.html#scan', icon: '＋',
        run: () => go('farmer.html#scan'),
      });
    }
    return { pages, actions };
  }

  /* ---------------- building ---------------- */

  function icon(name) {
    return '<span class="ci-ic" aria-hidden="true">' + name + '</span>';
  }

  function rowFor(item) {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'cmdk-item';
    el.setAttribute('role', 'option');
    el.setAttribute('aria-selected', 'false');
    el.dataset.text = (item.label + ' ' + item.hint).toLowerCase();
    el.innerHTML = icon(item.icon) + '<span class="ci-t">' + item.label + '<small>' + item.hint + '</small></span>';
    el.addEventListener('click', () => pick(item));
    el.addEventListener('pointermove', () => setActive(rows.findIndex((r) => r.el === el)));
    return { el, run: item.run };
  }

  function section(title) {
    const d = document.createElement('div');
    d.className = 'cmdk-group';
    d.textContent = title;
    return d;
  }

  function fill() {
    list.textContent = '';
    rows = [];
    const { pages, actions } = entries();
    const groups = [[t('cmdPages'), pages], [t('cmdActions'), actions]];
    groups.forEach(([title, items]) => {
      if (!items.length) return;
      list.appendChild(section(title));
      items.forEach((item) => {
        const r = rowFor(item);
        rows.push(r);
        list.appendChild(r.el);
      });
    });
    active = 0;
    setActive(0);
    filter(input ? input.value : '');
  }

  function setActive(i) {
    if (!rows.length) { active = -1; return; }
    active = (i + rows.length) % rows.length;
    rows.forEach((r, n) => r.el.setAttribute('aria-selected', String(n === active)));
    const el = rows[active] && rows[active].el;
    if (el && el.scrollIntoView) el.scrollIntoView({ block: 'nearest' });
    if (input) input.setAttribute('aria-activedescendant', el ? (el.id = el.id || 'cmdk-opt-' + active) : '');
  }

  function filter(q) {
    const needle = q.trim().toLowerCase();
    let shown = 0;
    const groups = list.querySelectorAll('.cmdk-group');
    groups.forEach((g) => { g.hidden = true; });
    rows.forEach((r) => {
      const hit = !needle || r.el.dataset.text.includes(needle);
      r.el.hidden = !hit;
      if (hit) {
        shown++;
        const prev = r.el.previousElementSibling;
        if (prev && prev.classList.contains('cmdk-group')) prev.hidden = false;
      }
    });
    empty.hidden = shown > 0;
    const first = rows.findIndex((r) => !r.el.hidden);
    setActive(first < 0 ? 0 : first);
    // a group heading with every item hidden should go too
    groups.forEach((g) => {
      let n = g.nextElementSibling, any = false;
      while (n && !n.classList.contains('cmdk-group')) { if (!n.hidden) any = true; n = n.nextElementSibling; }
      if (!any) g.hidden = true;
    });
  }

  function pick(item) {
    close();
    if (item && typeof item.run === 'function') {
      // let the overlay finish closing before a scroll or a navigation
      setTimeout(item.run, 40);
    }
  }

  /* ---------------- open / close ---------------- */

  function build() {
    back = document.createElement('div');
    back.className = 'cmdk-back';
    back.id = 'cmdkBack';
    back.hidden = true;
    back.innerHTML =
      '<div class="cmdk" role="dialog" aria-modal="true" aria-label="' + t('cmdTrigger') + '">' +
        '<div class="cmdk-search">' +
          '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" aria-hidden="true">' +
            '<circle cx="11" cy="11" r="6.5"></circle><path d="M16 16l4.5 4.5" stroke-linecap="round"></path></svg>' +
          '<input id="cmdkInput" type="text" autocomplete="off" spellcheck="false" role="combobox" ' +
            'aria-expanded="true" aria-controls="cmdkList" aria-autocomplete="list" placeholder="' + t('cmdPlaceholder') + '" />' +
          '<kbd aria-hidden="true">esc</kbd>' +
        '</div>' +
        '<div class="cmdk-list" id="cmdkList" role="listbox" aria-label="' + t('cmdTrigger') + '"></div>' +
        '<div class="cmdk-empty" hidden>' + t('cmdEmpty') + '</div>' +
        '<div class="cmdk-foot"><span>' + t('cmdHint') + '</span><span>Umurima</span></div>' +
      '</div>';
    document.body.appendChild(back);
    panel = $q('.cmdk', back);
    input = $q('#cmdkInput', back);
    list = $q('#cmdkList', back);
    empty = $q('.cmdk-empty', back);

    back.addEventListener('pointerdown', (e) => { if (e.target === back) close(); });
    input.addEventListener('input', () => filter(input.value));
    input.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') { e.preventDefault(); setActive(active + 1); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); setActive(active - 1); }
      else if (e.key === 'Enter') {
        e.preventDefault();
        const row = rows[active];
        if (row) pick({ run: row.run });
      } else if (e.key === 'Tab') {
        e.preventDefault();  // the palette is one field: keep the focus in it
      }
    });
  }

  function open() {
    if (!back) build();
    lastFocus = document.activeElement;
    input.value = '';
    back.hidden = false;
    document.body.classList.add('cmdk-open');
    fill();
    // wait a frame so the entrance animation is not cut off by the focus jump
    requestAnimationFrame(() => input.focus({ preventScroll: true }));
    document.addEventListener('keydown', onKey, true);
  }

  function close() {
    if (!back || back.hidden) return;
    back.hidden = true;
    document.body.classList.remove('cmdk-open');
    document.removeEventListener('keydown', onKey, true);
    if (lastFocus && lastFocus.focus) lastFocus.focus({ preventScroll: true });
  }

  function onKey(e) {
    if (e.key === 'Escape') { e.preventDefault(); close(); }
  }

  /* ---------------- the header chip ---------------- */

  let chip = null;

  function trigger() {
    const host = $q('.site-header .header-right');
    if (!host || chip) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'cmdk-trigger';
    btn.setAttribute('aria-keyshortcuts', 'Control+K Meta+K');
    const mac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '');
    btn.innerHTML =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" aria-hidden="true">' +
        '<circle cx="11" cy="11" r="6.5"></circle><path d="M16 16l4.5 4.5" stroke-linecap="round"></path></svg>' +
      '<span class="cmdk-trigger-t"></span>' +
      '<kbd>' + (mac ? '⌘K' : 'Ctrl K') + '</kbd>';
    btn.addEventListener('click', open);
    host.insertBefore(btn, host.firstChild);
    chip = btn;
    refresh();
  }

  // the page can change language at any time: follow <html lang> so the chip and the
  // palette never keep the old words
  function refresh() {
    if (chip) {
      chip.setAttribute('aria-label', t('cmdTrigger'));
      const label = $q('.cmdk-trigger-t', chip);
      if (label) label.textContent = t('cmdTrigger');
    }
    if (!input) return;
    input.setAttribute('placeholder', t('cmdPlaceholder'));
    const dialog = $q('.cmdk', back);
    if (dialog) dialog.setAttribute('aria-label', t('cmdTrigger'));
    const hint = $q('.cmdk-foot span', back);
    if (hint) hint.textContent = t('cmdHint');
    if (!back) return;
    if (empty) empty.textContent = t('cmdEmpty');
    if (!back.hidden) fill();
  }

  function watchLanguage() {
    const html = document.documentElement;
    if (!('MutationObserver' in window)) return;
    new MutationObserver(refresh).observe(html, { attributes: true, attributeFilter: ['lang'] });
  }

  function shortcut(e) {
    if ((e.ctrlKey || e.metaKey) && String(e.key).toLowerCase() === 'k') {
      e.preventDefault();
      if (back && !back.hidden) close(); else open();
    }
  }

  function init() {
    trigger();
    watchLanguage();
    document.addEventListener('keydown', shortcut);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  window.Command = { open, close };
})();
