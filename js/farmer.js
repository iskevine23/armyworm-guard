/* Farmer dashboard: overview, scanning, history, help requests, nearby help, farm profile.
   The assistant is the floating panel from js/assistant.js, on every page. */

let ME = null;
let scannerHandle = null;
let historyOffset = 0;
const PAGE = 30;

function applyLang() {
  document.documentElement.lang = lang;
  document.querySelectorAll('[data-i18n]').forEach((el) => { el.textContent = t(el.dataset.i18n); });
  document.querySelectorAll('[data-i18n-placeholder]').forEach((el) => { el.placeholder = t(el.dataset.i18nPlaceholder); });
  document.querySelectorAll('[data-q-key]').forEach((el) => { el.dataset.q = t(el.dataset.qKey); });
  refreshResultLabels();
  if (scannerHandle) scannerHandle.renderCropOptions();
  if (ME) renderAccountBar($('accountBar'), { logoutLabel: t('logout') });
}
$('langSelect').value = lang;
$('langSelect').addEventListener('change', () => {
  lang = $('langSelect').value;
  try { localStorage.setItem('lang', lang); } catch {}
  applyLang();
  API.put('/api/me?action=profile', { preferredLang: lang }).catch(() => {});
  if (currentTab) onTab(currentTab, currentId);
});

/* ---------------- data caches used by nearby.js ---------------- */

function toLegacyScan(s) {
  return { id: s.id, ts: s.createdAt, stage: s.stage, confidence: s.confidence, affectedArea: s.affectedArea, recommendation: s.recommendation,
    nutrient: s.nutrient || null, issueType: s.issueType || null,
    riskLevel: s.riskLevel, riskScore: s.riskScore, lat: s.lat, lng: s.lng, locSource: s.locSource, thumb: s.thumb };
}
async function loadProfile() {
  const p = await API.get('/api/me?action=profile');
  ME = p.user;
  const f = p.farm || {};
  FARM_CACHE = { farmName: f.farmName, farmerName: ME.fullName, phone: ME.phone, district: ME.district, sector: ME.sector, lat: f.lat, lng: f.lng, village: f.village, farmSizeHa: f.farmSizeHa, primaryCrops: f.primaryCrops || ['maize'] };
  // the crop list often arrives before the profile does, so redraw anything that needs both
  if (typeof CROP_CHOICES !== 'undefined' && CROP_CHOICES.length > 1) {
    renderFarmCrops();
    renderHistoryChips();
  }
  return p;
}
async function refreshScansCache() {
  try {
    const d = await API.get('/api/scans?action=list&limit=40');
    SCANS_CACHE = d.scans.map(toLegacyScan);
    return d;
  } catch { return { scans: [], total: 0 }; }
}

/* ---------------- overview ---------------- */

async function renderOverview() {
  $('hello').textContent = (lang === 'rw' ? 'Muraho, ' : 'Hello, ') + ME.fullName.split(' ')[0];
  $('farmMissing').style.display = typeof FARM_CACHE.lat === 'number' ? 'none' : 'flex';
  const [scans, reqs, near] = await Promise.all([
    API.get('/api/scans?action=list&limit=14'),
    API.get('/api/requests?action=list&limit=5'),
    API.get('/api/outbreaks?action=nearby').catch(() => ({ alerts: [] })),
  ]);
  const warn = clear($('warnings'));
  near.alerts.forEach((a) => warn.appendChild(h('div.callout.bad',
    h('strong', 'Confirmed fall armyworm outbreak near you'),
    h('div', [a.sector, a.district].filter(Boolean).join(', ') || 'your area', a.distanceKm != null ? ' · about ' + a.distanceKm + ' km from your farm' : '', ' · confirmed ' + fmtAgo(a.confirmedAt)),
    a.notes ? h('div.muted', 'Advisor: ' + a.notes) : null,
    h('div', 'Scout your maize every 2–3 days and ask for help early.'))));

  const pest = await API.get('/api/scans?action=list&pest=1&limit=1');
  const open = reqs.requests.filter((r) => ['open', 'in_progress', 'awaiting_farmer'].includes(r.status)).length;
  clear($('farmerStats')).append(
    statTile(scans.total, t('st_scans')),
    statTile(pest.total, t('st_damage')),
    statTile(open, t('st_openReq')));

  const ov = clear($('ovScans'));
  if (!scans.scans.length) ov.appendChild(h('p.muted', t('historyEmpty')));
  scans.scans.slice(0, 3).forEach((s) => ov.appendChild(scanCardEl(s)));
  renderTrend(scans.scans);
  renderClimate();
  const or = clear($('ovRequests'));
  if (!reqs.requests.length) or.appendChild(h('p.muted', t('noRequests')));
  reqs.requests.slice(0, 3).forEach((r) => or.appendChild(requestRowEl(r, '#requests-' + r.id)));
}
function statTile(n, text) { return h('div.stat', h('div.n', String(n ?? '—')), h('div.l', text)); }

/* ---------------- field conditions (NASA POWER) ---------------- */

const ADVISORY = {}; // code -> translation vars, filled per render

async function renderClimate() {
  const box = $('climateCard');
  if (!box) return;
  if (typeof FARM_CACHE.lat !== 'number') {
    clear(box).appendChild(h('p.muted', t('climateNoFarm')));
    $('climateSrc').textContent = '';
    return;
  }
  clear(box).appendChild(h('p.muted', t('climateLoading')));
  try {
    const d = await API.get('/api/climate?action=field');
    renderClimateData(d);
  } catch (err) {
    clear(box).appendChild(h('p.muted', t('climateFail') + ' ' + err.message));
    $('climateSrc').textContent = '';
  }
}

function renderClimateData(d) {
  const box = clear($('climateCard'));
  const cropName = lang === 'rw' ? d.crop.rw : d.crop.label;
  box.appendChild(h('div.climate-head', h('strong', cropName)));
  box.appendChild(h('div.stats.climate-stats',
    statTile(d.rain.last30mm + ' mm', t('rain30')),
    statTile(d.rain.anomalyPct == null ? '—' : (d.rain.anomalyPct > 0 ? '+' : '') + d.rain.anomalyPct + '%', t('rainNormal')),
    statTile(d.soil.rootZone == null ? '—' : Math.round(d.soil.rootZone * 100) + '%', t('soilMoisture')),
    statTile(String(d.drySpellDays), t('drySpell'))));
  d.advisory.forEach((a) => {
    const cls = a.level === 'high' ? 'callout bad' : 'callout warn';
    box.appendChild(h('div.' + cls.split(' ').join('.'),
      h('strong', t('flag_' + a.code)),
      h('div', t('adv_' + a.code, { crop: cropName, mm: a.mm || d.heavyRain3dMm, days: a.days || d.heat.days7, threshold: a.threshold || d.heat.thresholdC, disease: a.disease || d.crop.label, need: a.need30 || d.waterNeed30mm }))));
  });
  if (!d.advisory.length) box.appendChild(h('p.muted', t('climateOk')));
  $('climateSrc').textContent = d.attribution + (d.cached ? ' · ' + t('climateCached') : '');
}

/* ---------------- scan ---------------- */

scannerHandle = initScanner({
  fileInput: $('fileInput'), dropzone: $('dropzone'), preview: $('preview'),
  scanBtn: $('scanBtn'), clearBtn: $('clearBtn'), loading: $('loading'), cropSelect: $('cropSelect'),
  onClear: resetResult,
  onScan: async (photo) => {
    resetResult();
    const body = { ...photo, lang };
    try {
      const loc = await getLocation();
      Object.assign(body, { lat: loc.lat, lng: loc.lng, locSource: loc.source });
      const d = await API.post('/api/scans', body);
      renderFull(d.scan, d.spread, d.outbreak);
      refreshScansCache();
    } catch (err) {
      // no signal at all: keep the photo on the phone and send it when there is one
      if (!err.status && typeof Outbox !== 'undefined' && queueScan(body, err)) return;
      // 503 means this installation has no photo service configured: fall back to the self-check
      showResultError(err.status === 503 ? t('scanUnavailable') : err.message);
    }
  },
});

/* ---------------- writes that wait (js/outbox.js) ---------------- */

// a photo scanned with no signal: held on the phone, sent by itself later, counted once because
// the server remembers the key it was given
function queueScan(body, err) {
  try {
    Outbox.add({ url: '/api/scans', body, kind: 'scan', title: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) });
    showResultError(t('scanQueued'));
    toast(t('scanQueuedShort'), 'ok');
    renderQueueNote();
    return true;
  } catch (e) {
    showResultError(e.code === 'tooBig' || e.code === 'full' ? t('queueFull') : (err.message || t('offlineWrite')));
    return false;
  }
}

// the honest little card on the overview: how many things are waiting, and nothing else
function renderQueueNote() {
  const box = document.getElementById('queueNote');
  if (!box || typeof Outbox === 'undefined') return;
  const items = Outbox.list();
  box.textContent = '';
  box.hidden = !items.length;
  if (!items.length) return;
  const refused = items.filter((i) => i.error).length;
  box.appendChild(h('strong', items.length === 1 ? t('queueOne') : t('queueMany', { n: items.length })));
  box.appendChild(h('div.muted', items.map((i) => (i.kind === 'scan' ? t('queueScan') : t('queueRequest')) + ' · ' + i.title).join(' · ')));
  if (refused) box.appendChild(h('div.muted', t('queueRefused', { n: refused })));
  box.appendChild(h('div.muted', t('queueWhen')));
}

async function claimPending() {
  const p = pendingScanGet();
  if (!p) return;
  $('loading').style.display = 'block';
  try {
    const loc = await getLocation();
    const d = await API.post('/api/scans?action=claim', { scanId: p.scanId, claimToken: p.claimToken, lat: loc.lat, lng: loc.lng, locSource: loc.source });
    pendingScanClear();
    renderFull(d.scan, d.spread, d.outbreak);
    toast(t('claimDone'), 'ok');
    refreshScansCache();
  } catch (err) {
    pendingScanClear();
    if (err.status !== 401) toast(err.message, 'bad');
  } finally { $('loading').style.display = 'none'; }
}

$('scanHelpBtn').addEventListener('click', () => { if (lastScan) openNewRequest(lastScan.id); });
// open the assistant over this page: no tab switch, no reload, nothing to come back from
$('askAiBtn').addEventListener('click', () => {
  if (window.Assistant && typeof window.Assistant.open === 'function') window.Assistant.open();
  else location.hash = 'assistant';   // an older cached assistant.js without a panel
});
$('emailMeBtn').addEventListener('click', async () => {
  if (!lastScan) return;
  const d = await busy($('emailMeBtn'), () => API.post('/api/alert', { channel: 'email', scanId: lastScan.id, lang }));
  toast(t('sentEmail') + ' (' + d.to + ')', 'ok');
});
$('tgBtn').addEventListener('click', async () => {
  if (!lastScan) return;
  const to = $('tgInput').value.trim();
  if (!to) return toast(t('enterChat'), 'bad');
  await busy($('tgBtn'), () => API.post('/api/alert', { channel: 'telegram', to, scanId: lastScan.id, lang }));
  lsSet('tgChat', to);
  toast(t('sentTelegram'), 'ok');
});
$('tgInput').value = lsGet('tgChat', '') || '';

/* ---------------- history ---------------- */

let historyFilter = 'all';

function renderHistoryChips() {
  const box = $('historyChips');
  if (!box) return;
  clear(box);
  const all = h('button', { type: 'button', 'aria-pressed': String(historyFilter === 'all'), onclick: () => setHistoryFilter('all') }, h('span.dot'), t('allCrops'));
  all.dataset.crop = 'all';
  box.appendChild(all);
  (typeof CROP_CHOICES !== 'undefined' ? CROP_CHOICES : []).forEach((c) => {
    const b = h('button', { type: 'button', 'aria-pressed': String(historyFilter === c.id), onclick: () => setHistoryFilter(c.id) },
      h('span.dot'), lang === 'rw' ? c.rw : c.en);
    b.dataset.crop = c.id;
    box.appendChild(b);
  });
}

function applyHistoryFilter() {
  document.querySelectorAll('#historyChips button').forEach((b) => {
    b.setAttribute('aria-pressed', String(b.dataset.crop === historyFilter));
  });
  document.querySelectorAll('#historyList .scan-item').forEach((card) => {
    card.style.display = historyFilter === 'all' || card.dataset.crop === historyFilter ? '' : 'none';
  });
}

function setHistoryFilter(id) {
  historyFilter = id;
  applyHistoryFilter();
}

async function renderHistory(reset) {
  if (reset) { historyOffset = 0; clear($('historyList')); }
  renderHistoryChips();
  const d = await API.get(`/api/scans?action=list&limit=${PAGE}&offset=${historyOffset}`);
  if (reset && !d.scans.length) $('historyList').appendChild(h('p.muted', t('historyEmpty')));
  d.scans.forEach((s) => {
    const help = h('button.btn.secondary', { type: 'button', onclick: () => openNewRequest(s.id) }, t('requestHelp'));
    const share = h('button.btn.secondary', { type: 'button', onclick: () => { selectedReportId = s.id; location.hash = 'nearby'; } }, t('h_share'));
    const del = h('button.btn.secondary', { type: 'button' }, t('h_delete'));
    del.onclick = async () => {
      if (!(await confirmBox(t('h_delete'), t('confirmDelete'), t('h_delete')))) return;
      await busy(del, () => API.del('/api/scans?id=' + s.id));
      toast(t('deleted'), 'ok');
      renderHistory(true);
      refreshScansCache();
    };
    const card = scanCardEl(s, { actions: [help, share, s.alertId ? null : del] });
    card.dataset.crop = s.crop || '';
    card.dataset.stage = s.stage || '';
    $('historyList').appendChild(card);
  });
  applyHistoryFilter();
  historyOffset += d.scans.length;
  $('historyMore').style.display = historyOffset < d.total ? 'inline-block' : 'none';
}
$('historyMore').addEventListener('click', () => renderHistory(false));

/* ---------------- risk trend (gauge + sparkline) ---------------- */

function renderTrend(list) {
  const host = $('trendGauge');
  const spark = $('trendSpark');
  const stage = $('trendStage');
  if (!host || !spark) return;
  const recent = (list || []).slice().reverse(); // oldest first
  const values = recent.map((s) => Number(s.riskScore) || 0);
  const last = recent[recent.length - 1];
  if (stage) {
    stage.textContent = last ? tl('stage_', last.stage || 'none') : '—';
    stage.className = 'pill-status ' + (last && last.stage === 'severe' ? 'bad' : last && last.stage === 'moderate' ? 'warn' : 'ok');
  }
  if (values.length < 2) {
    host.innerHTML = '';
    spark.innerHTML = '';
    host.appendChild(h('div.risk-basis', t('trendNeed')));
    return;
  }
  if (typeof Motion !== 'undefined') {
    Motion.gauge(host, values[values.length - 1], t('riskScore').toUpperCase());
    Motion.spark(spark, values, { width: 100, height: 34 });
  }
}

/* ---------------- requests ---------------- */

async function renderRequests(id) {
  if (id) {
    $('reqListPane').style.display = 'none';
    $('reqDetailPane').style.display = 'block';
    return renderRequestDetail($('reqDetailPane'), id, { role: 'farmer', me: ME, onBack: () => { location.hash = 'requests'; } });
  }
  $('reqDetailPane').style.display = 'none';
  $('reqListPane').style.display = 'block';
  const list = clear($('reqList'));
  const d = await API.get('/api/requests?action=list');
  if (!d.requests.length) list.appendChild(h('p.muted', t('noRequests')));
  d.requests.forEach((r) => list.appendChild(requestRowEl(r, '#requests-' + r.id)));
}

async function openNewRequest(scanId) {
  const recent = await API.get('/api/scans?action=list&limit=15').catch(() => ({ scans: [] }));
  const subject = h('input', { type: 'text', maxlength: 150, placeholder: t('reqSubjectPh') });
  const message = h('textarea', { rows: 5, maxlength: 3000, placeholder: t('reqMessagePh') });
  const scanSel = h('select', h('option', { value: '' }, t('reqNoScan')),
    ...recent.scans.map((s) => h('option', { value: s.id, selected: Number(scanId) === s.id }, fmtTime(s.createdAt) + ' — ' + tl('stage_', s.stage))));
  const prio = h('select', ...['normal', 'high', 'urgent', 'low'].map((p) => h('option', { value: p }, t('prio_' + p))));
  const scan = recent.scans.find((s) => s.id === Number(scanId));
  if (scan && scan.pestDetected) subject.value = t('reqDefaultSubject', { stage: tl('stage_', scan.stage) });
  const err = h('div.form-msg');
  const send = h('button', { type: 'button' }, t('sendRequest'));
  const m = modal(t('newRequest'), [
    h('p.muted', typeof FARM_CACHE.lat === 'number' ? t('reqWhere') : t('reqNoFarm')),
    field(t('reqSubject'), subject), field(t('reqMessage'), message), field(t('reqScan'), scanSel), field(t('reqPriority'), prio), err,
  ], [h('button.secondary', { type: 'button', onclick: () => m.close() }, t('cancel')), send]);
  send.onclick = async () => {
    err.textContent = '';
    try {
      const d = await busy(send, () => API.post('/api/requests?action=create', {
        subject: subject.value, message: message.value, scanId: scanSel.value || undefined, priority: prio.value,
      }));
      m.close();
      toast(t('reqSent'), 'ok');
      location.hash = 'requests-' + d.request.id;
    } catch (e) {
      if (!e.status && typeof Outbox !== 'undefined') {
        try {
          Outbox.add({
            url: '/api/requests?action=create',
            body: { subject: subject.value, message: message.value, scanId: scanSel.value || undefined, priority: prio.value },
            kind: 'request', title: subject.value.slice(0, 60),
          });
          m.close();
          toast(t('reqQueued'), 'ok');
          renderQueueNote();
          return;
        } catch (q) { /* no room on the phone: fall through and say what the server said */ }
      }
      err.textContent = e.message; err.className = 'form-msg bad';
    }
  };
}
$('newReqBtn').addEventListener('click', () => openNewRequest());
$('ovNewReq').addEventListener('click', () => openNewRequest());

/* ---------------- farm profile ---------------- */

function renderFarm() {
  const f = FARM_CACHE;
  $('farmerName').value = ME.fullName || '';
  $('farmPhone').value = ME.phone || '';
  $('farmName').value = f.farmName || '';
  $('farmDistrict').value = ME.district || '';
  $('farmSector').value = ME.sector || '';
  $('farmVillage').value = f.village || '';
  $('farmSize').value = f.farmSizeHa ?? '';
  $('farmLat').value = typeof f.lat === 'number' ? f.lat : '';
  $('farmLng').value = typeof f.lng === 'number' ? f.lng : '';
  $('farmEmails').checked = ME.emailNotifications !== false;
  renderFarmCrops();
  $('farmStatus').textContent = '';
}
function onCropChoicesLoaded() {
  renderFarmCrops();
  renderHistoryChips();
  // a farmer who has never picked a crop starts on the first crop they grow
  const select = $('cropSelect');
  if (select && FARM_CACHE && FARM_CACHE.primaryCrops && FARM_CACHE.primaryCrops.length) {
    let saved = null;
    try { saved = localStorage.getItem('crop'); } catch {}
    if (!saved) select.value = FARM_CACHE.primaryCrops[0];
  }
}

function renderFarmCrops() {
  const box = $('farmCrops');
  if (!box) return;
  const chosen = new Set((FARM_CACHE && FARM_CACHE.primaryCrops) || ['maize']);
  clear(box);
  CROP_CHOICES.forEach((c) => {
    const id = 'crop_' + c.id;
    const label = h('label.check', null);
    const input = h('input');
    input.type = 'checkbox';
    input.id = id;
    input.value = c.id;
    input.checked = chosen.has(c.id);
    label.appendChild(input);
    label.appendChild(h('span', ' ' + (lang === 'rw' ? c.rw : c.en)));
    box.appendChild(label);
  });
}
function selectedCrops() {
  return [...document.querySelectorAll('#farmCrops input:checked')].map((el) => el.value);
}

$('farmUseLoc').addEventListener('click', async () => {
  $('farmStatus').textContent = t('f_locating');
  const g = await getGps(10000, 0);
  if (!g) { $('farmStatus').textContent = t('f_noGps'); return; }
  $('farmLat').value = g.lat.toFixed(5);
  $('farmLng').value = g.lng.toFixed(5);
  $('farmStatus').textContent = t('f_located');
});
$('farmForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const lat = parseCoord($('farmLat').value);
  const lng = parseCoord($('farmLng').value);
  const bothEmpty = lat === null && lng === null;
  const valid = !bothEmpty && Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
  if (!bothEmpty && !valid) { $('farmStatus').textContent = t('f_badCoords'); return; }
  try {
    await busy($('farmSave'), () => API.put('/api/me?action=profile', {
      fullName: $('farmerName').value, phone: $('farmPhone').value, district: $('farmDistrict').value, sector: $('farmSector').value,
      emailNotifications: $('farmEmails').checked, preferredLang: lang,
      farm: { farmName: $('farmName').value, village: $('farmVillage').value, farmSizeHa: $('farmSize').value, lat: valid ? lat : null, lng: valid ? lng : null, primaryCrops: selectedCrops() },
    }));
    await loadProfile();
    gpsCache = null;
    $('farmStatus').textContent = t('f_saved_db');
    toast(t('f_saved_db'), 'ok');
  } catch (err) { $('farmStatus').textContent = err.message; }
});
// the lock card on this tab: off unless a PIN was set on this phone (js/pin.js)
if (typeof Pin !== 'undefined') {
  Pin.mountCard({ btn: $('pinBtn'), off: $('pinOff'), status: $('pinStatus'), user: () => ME && ME.id ? ME : null });
}
$('pwForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  await busy($('pwBtn'), () => API.post('/api/auth?action=change-password', { currentPassword: $('pwCur').value, newPassword: $('pwNew').value }));
  $('pwCur').value = $('pwNew').value = '';
  toast(t('pwChanged'), 'ok');
});

function storedLang() { try { return localStorage.getItem('lang'); } catch { return null; } }

/* ---------------- tabs ---------------- */

let currentTab = null, currentId = null;
async function onTab(name, id) {
  currentTab = name; currentId = id;
  try {
    if (name === 'overview') await renderOverview();
    else if (name === 'history') await renderHistory(true);
    else if (name === 'requests') await renderRequests(id);
    else if (name === 'nearby') await renderNearby(false);
    else if (name === 'farm') renderFarm();
  } catch (err) { toast(err.message, 'bad'); }
  window.scrollTo(0, 0);
}

(async function start() {
  const s = await requireRole(['farmer']);
  if (!s) return;
  await loadProfile();
  if (ME.preferredLang && !storedLang() && ME.preferredLang !== lang) { lang = ME.preferredLang; $('langSelect').value = lang; }
  applyLang();
  fillDistricts();
  initNearby();
  await refreshScansCache();
  if (pendingScanGet()) location.hash = 'scan';
  setupTabs(['overview', 'scan', 'history', 'requests', 'nearby', 'farm'], onTab);
  claimPending();
  const q = new URLSearchParams(location.search);
  if (q.get('scan')) { history.replaceState(null, '', 'farmer.html' + location.hash); openNewRequest(Number(q.get('scan'))); }
  setInterval(() => refreshBell(document.querySelector('.bell')), 60000);
  if (typeof Outbox !== 'undefined') {
    Outbox.watch();
    Outbox.onChange(renderQueueNote);
    window.addEventListener('outbox:sent', () => {
      refreshScansCache();
      if (currentTab === 'history') renderHistory(true).catch(() => {});
      else if (currentTab === 'overview') renderOverview().catch(() => {});
    });
    renderQueueNote();
  }
})();

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => { navigator.serviceWorker.register('sw.js').catch(() => {}); });
}
