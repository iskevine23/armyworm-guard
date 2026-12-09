/* A four-digit screen lock for the copy of the farm this phone keeps.

   Why it exists: js/offline.js now stores the last good answer from the server so a farmer can
   read the farm without a signal. On a shared handset that copy is readable by whoever picks the
   phone up. A PIN puts a screen in front of it.

   What it is, honestly: a screen lock, not encryption. Someone with the phone unlocked and a
   developer console can still read localStorage. What it does stop is the everyday case — a
   neighbour, a child, a phone left on a shop counter — and after five wrong tries the saved copy
   is wiped and the phone is signed out.

   It is off by default, it belongs to one account on one phone, and every code path here is
   skipped when no PIN has been set. */

const Pin = (() => {
  const KEY = 'umurima.pin';        // { userId, salt, hash }
  const OPEN = 'umurima.pin.open';  // sessionStorage: this tab has been opened already
  const TRIES = 'umurima.pin.tries';
  const MAX_TRIES = 5;
  const LENGTH = 4;

  const say = (key, vars, fallback) => (typeof t === 'function' ? t(key, vars) : fallback);

  function read() {
    try { const r = JSON.parse(localStorage.getItem(KEY) || 'null'); return r && r.hash ? r : null; } catch { return null; }
  }
  function write(rec) {
    try { localStorage.setItem(KEY, JSON.stringify(rec)); } catch { /* private mode */ }
  }

  const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

  function salt() {
    const b = new Uint8Array(16);
    try { crypto.getRandomValues(b); } catch { for (let i = 0; i < b.length; i++) b[i] = (Math.random() * 256) | 0; }
    return hex(b);
  }

  async function digest(pin, s) {
    const text = s + ':' + pin;
    try {
      const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
      return hex(new Uint8Array(buf));
    } catch {
      // a browser too old to hash: still a lock, just a weaker one
      let h = 0;
      for (let i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) | 0;
      return 'weak:' + (h >>> 0).toString(16);
    }
  }

  const same = (a, b) => (String(a).length === String(b).length && String(a) === String(b));

  const record = () => read();

  function forUser(id) {
    const r = record();
    return !!r && String(r.userId) === String(id);
  }

  function unlocked(id) {
    try { return sessionStorage.getItem(OPEN) === String(id); } catch { return false; }
  }

  function markOpen(id) {
    try { sessionStorage.setItem(OPEN, String(id)); } catch { /* private mode */ }
  }

  async function set(pin, userId) {
    const s = salt();
    write({ userId: String(userId), salt: s, hash: await digest(pin, s) });
    try { localStorage.removeItem(TRIES); } catch { /* ignore */ }
    markOpen(userId);
    return true;
  }

  function clear() {
    try {
      localStorage.removeItem(KEY);
      localStorage.removeItem(TRIES);
      sessionStorage.removeItem(OPEN);
    } catch { /* ignore */ }
  }

  function lock(id) {
    try { sessionStorage.removeItem(OPEN); } catch { /* ignore */ }
    return id != null ? forUser(id) : !!record();
  }

  function tries() {
    try { return Number(localStorage.getItem(TRIES) || 0); } catch { return 0; }
  }
  function bumpTries() {
    const n = tries() + 1;
    try { localStorage.setItem(TRIES, String(n)); } catch { /* ignore */ }
    return n;
  }
  function resetTries() {
    try { localStorage.removeItem(TRIES); } catch { /* ignore */ }
  }

  const valid = (pin) => new RegExp('^[0-9]{' + LENGTH + '}$').test(String(pin || ''));

  /* ---------------- the screen ---------------- */

  let gate = null;   // the element, while it is up
  let marked = [];   // what we made inert, with what it looked like before

  function build({ title, sub, action, onDone, onCancel }) {
    remove();
    const wrap = document.createElement('div');
    wrap.className = 'pin-gate';
    wrap.id = 'pinGate';
    wrap.setAttribute('role', 'dialog');
    wrap.setAttribute('aria-modal', 'true');
    wrap.setAttribute('aria-labelledby', 'pinTitle');

    const card = document.createElement('div');
    card.className = 'pin-card';

    const mark = document.createElement('span');
    mark.className = 'pin-mark';
    mark.textContent = 'Umurima';

    const h = document.createElement('h2');
    h.id = 'pinTitle';
    h.textContent = title;

    const p = document.createElement('p');
    p.className = 'pin-sub';
    p.textContent = sub || '';

    const input = document.createElement('input');
    input.id = 'pinInput';
    input.type = 'password';
    input.inputMode = 'numeric';
    input.autocomplete = 'off';
    input.maxLength = LENGTH;
    input.setAttribute('pattern', '[0-9]*');
    input.setAttribute('aria-label', title);
    input.addEventListener('input', () => {
      input.value = input.value.replace(/[^0-9]/g, '').slice(0, LENGTH);
      wrap.classList.remove('is-wrong');
      if (input.value.length === LENGTH) submit();
    });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });

    const go = document.createElement('button');
    go.type = 'button';
    go.className = 'pin-go';
    go.textContent = action;
    go.addEventListener('click', submit);

    const msg = document.createElement('p');
    msg.className = 'pin-msg';
    msg.id = 'pinMsg';
    msg.setAttribute('role', 'alert');

    card.append(mark, h, p, input, go, msg);

    if (onCancel) {
      const out = document.createElement('button');
      out.type = 'button';
      out.className = 'pin-out';
      out.id = 'pinOut';
      out.textContent = say('pinForgot', null, 'Forgot it? Sign out');
      out.addEventListener('click', onCancel);
      card.appendChild(out);
    }

    wrap.appendChild(card);
    document.body.appendChild(wrap);
    gate = wrap;

    // nothing behind the screen should be readable by a screen reader, or focusable
    try {
      marked = [...document.body.children]
        .filter((el) => el !== wrap)
        .map((el) => ({ el, inert: el.getAttribute('inert'), hidden: el.getAttribute('aria-hidden') }));
      marked.forEach(({ el }) => { el.setAttribute('inert', ''); el.setAttribute('aria-hidden', 'true'); });
    } catch { marked = []; }

    setTimeout(() => input.focus({ preventScroll: true }), 30);

    function submit() {
      const value = input.value;
      if (value.length !== LENGTH) {
        wrap.classList.add('is-wrong');
        msg.textContent = say('pinShort', { n: LENGTH }, 'The PIN is ' + LENGTH + ' digits.');
        input.focus({ preventScroll: true });
        return;
      }
      go.disabled = true;
      onDone(value, { input, msg, card: wrap, button: go });
    }

    return wrap;
  }

  function remove() {
    if (gate && gate.parentNode) gate.remove();
    gate = null;
    // put back exactly what was there before: the closed drawer keeps its own `inert`
    marked.forEach(({ el, inert, hidden }) => {
      if (inert === null) el.removeAttribute('inert'); else el.setAttribute('inert', inert);
      if (hidden === null) el.removeAttribute('aria-hidden'); else el.setAttribute('aria-hidden', hidden);
    });
    marked = [];
  }

  function message(node, text) {
    const msg = node.querySelector('#pinMsg');
    if (msg) msg.textContent = text;
  }

  function shake(node) {
    node.classList.add('is-wrong');
    setTimeout(() => node.classList.remove('is-wrong'), 400);
  }

  /* While the screen is up, nothing is asked of the server: the farm must not load behind it.
     js/ui.js's apiCall awaits done() before every request, so the whole page holds still. */
  let waiting = null;
  const blocked = () => !!waiting;
  const done = () => waiting || Promise.resolve(true);

  /* ask for the PIN before the dashboard is allowed to draw. Resolves true when it is right,
     false when the person chose to sign out instead. */
  function ask(user) {
    const promise = new Promise((resolve) => {
      const name = (user && (user.fullName || user.email) || '').split(' ')[0];
      const ui = build({
        title: say('pinTitle', null, 'Enter your PIN'),
        sub: name ? say('pinHello', { name }, 'Hello, ' + name + '. This phone is locked.') : '',
        action: say('pinOpen', null, 'Open'),
        onDone: async (value, node) => {
          const r = record();
          if (!r) { remove(); resolve(true); return; }
          if (same(await digest(value, r.salt), r.hash)) {
            resetTries();
            markOpen(user && user.id);
            remove();
            resolve(true);
            return;
          }
          const n = bumpTries();
          node.input.value = '';
          shake(node.card);
          node.button.disabled = false;
          message(node.card, n >= MAX_TRIES
            ? say('pinWiped', null, 'Too many tries. The saved copy is gone and you are signed out.')
            : say('pinWrong', { left: MAX_TRIES - n }, 'Not it. ' + (MAX_TRIES - n) + ' tries left.'));
          if (n >= MAX_TRIES) {
            if (typeof Offline !== 'undefined') Offline.forget();
            clear();
            setTimeout(() => {
              remove();
              if (typeof logout === 'function') logout();
              else location.href = 'login.html';
              resolve(false);
            }, 1600);
            return;
          }
          setTimeout(() => node.input.focus({ preventScroll: true }), 40);
        },
        onCancel: () => {
          if (typeof Offline !== 'undefined') Offline.forget();
          clear();
          remove();
          if (typeof logout === 'function') logout();
          else location.href = 'login.html';
          resolve(false);
        },
      });
      ui.addEventListener('click', (e) => { if (e.target === ui) ui.querySelector('#pinInput').focus(); });
    });
    waiting = promise.then((v) => { waiting = null; return v; });
    return waiting;
  }

  /* choose a PIN (twice). Resolves true when one is set, false when the person backed out. */
  function choose(user) {
    return new Promise((resolve) => {
      let first = null;
      const step = (title, sub, action) => {
        build({
          title, sub, action,
          onDone: async (value, node) => {
            if (!valid(value)) { shake(node.card); node.input.value = ''; node.button.disabled = false; return; }
            if (!first) {
              first = value;
              remove();
              step(say('pinAgain', null, 'Type it again'), say('pinAgainSub', null, 'Just to be sure it is the four you meant.'), say('pinSave', null, 'Save'));
              return;
            }
            if (value !== first) {
              first = null;
              node.input.value = '';
              shake(node.card);
              node.button.disabled = false;
              message(node.card, say('pinMismatch', null, 'Those two do not match. Start again.'));
              setTimeout(() => { remove(); step(say('pinChoose', null, 'Choose a 4-digit PIN'), '', say('pinSave', null, 'Save')); }, 1100);
              return;
            }
            await set(value, user && user.id);
            remove();
            resolve(true);
          },
          onCancel: () => { remove(); resolve(false); },
        });
      };
      step(say('pinChoose', null, 'Choose a 4-digit PIN'), say('pinChooseSub', null, 'You will type it each time this phone opens your farm.'), say('pinSave', null, 'Save'));
    });
  }

  /* the card on the account tab: set, change or turn off */
  function mountCard({ btn, off, status, user }) {
    if (!btn) return;
    const who = () => (typeof user === 'function' ? user() : user);   // the profile often arrives later
    const paint = () => {
      const on = forUser(who() && who().id);
      btn.textContent = on ? say('pinChange', null, 'Change the PIN') : say('pinSet', null, 'Set a PIN');
      btn.disabled = false;
      if (off) off.hidden = !on;
      if (status) {
        status.textContent = on
          ? say('pinOn', null, 'On. This phone asks for the PIN before it shows your farm.')
          : say('pinOff', null, 'Off. Anyone who picks up this phone can open your farm.');
      }
    };
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      const ok = await choose(who());
      if (ok && typeof toast === 'function') toast(say('pinSaved', null, 'PIN set. It is asked for the next time this phone opens.'));
      paint();
    });
    if (off) {
      off.addEventListener('click', () => {
        clear();
        paint();
        if (typeof toast === 'function') toast(say('pinRemoved', null, 'PIN off. The lock is gone from this phone.'));
      });
    }
    document.addEventListener('change', (e) => { if (e.target && e.target.id === 'langSelect') paint(); });
    paint();
    return paint;
  }

  return { has: () => !!record(), forUser, unlocked, set, clear, lock, ask, choose, mountCard, blocked, done, MAX_TRIES };
})();

window.Pin = Pin;
