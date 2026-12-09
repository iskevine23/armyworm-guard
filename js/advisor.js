/* Agricultural advisor dashboard. Every list is filtered on the server by the advisor's coverage.
   The screen speaks the language chosen in the header; the server sends the words that belong to
   the farmers, which are theirs. */
let PROFILE = null;

function applyAdvisorLang() {
  applyI18n();
  byId('hello').textContent = t('st_hello') + (ME ? ', ' + ME.fullName.split(' ')[0] : '');
  document.title = t('st_docAdvisor');
  if (currentTab) onTab(currentTab, currentId);
}
let currentTab = null, currentId = null;

async function renderOverview() {
  byId('hello').textContent = t('st_hello') + ', ' + ME.fullName.split(' ')[0];
  const cov = (PROFILE.advisor && PROFILE.advisor.coverageDistricts) || [];
  const note = byId('coverageNote');
  note.style.display = 'block';
  note.textContent = cov.length ? t('st_coverageYou', { list: cov.join(', ') }) : t('st_coverageAll');
  const [mine, unassigned, alerts] = await Promise.all([
    API.get('/api/requests?action=list&status=active&mine=1'),
    API.get('/api/requests?action=list&status=active&unassigned=1'),
    API.get('/api/outbreaks?action=list&status=active'),
  ]);
  clear(byId('advStats')).append(
    statTile(mine.requests.length, t('st_myOpenCases'), '#requests'),
    statTile(unassigned.requests.length, t('st_unassignedCases'), '#requests'),
    statTile(alerts.alerts.filter((a) => a.status === 'suspected').length, t('st_suspected'), '#outbreaks'),
    statTile(alerts.alerts.filter((a) => a.status === 'confirmed').length, t('st_confirmed'), '#outbreaks'));
  const al = clear(byId('ovAlerts'));
  if (!alerts.alerts.length) al.appendChild(h('p.muted', t('st_noOpenAlerts')));
  alerts.alerts.slice(0, 5).forEach((a) => al.appendChild(h('a.row-card', { href: '#outbreaks-' + a.id },
    h('div.row-top', h('span.row-title', '#' + a.id + ' ' + ([a.sector, a.district].filter(Boolean).join(', ') || t('st_area'))), pill(a.status, obText(a.status))),
    h('div.row-meta', h('span', t('st_farmers', { n: a.farmerCount })), h('span', t('st_lastReport', { ago: fmtAgo(a.lastReportAt) }))))));
  const cs = clear(byId('ovCases'));
  const waiting = [...mine.requests, ...unassigned.requests];
  if (!waiting.length) cs.appendChild(h('p.muted', t('st_noOpenCases')));
  waiting.slice(0, 8).forEach((r) => cs.appendChild(requestRowEl(r, '#requests-' + r.id, true)));
}

/* Satellites see heat, not caterpillars. This card says which, every time. */
async function renderSatellite() {
  const box = byId('satelliteBox');
  if (!box) return;
  box.textContent = '';
  let d;
  try { d = await API.get('/api/outbreaks?action=hotspots&days=2'); }
  catch (err) {
    box.appendChild(h('div.callout', h('strong', t('st_sat')), h('div.muted', t('st_satUnavailable', { msg: err.message }))));
    return;
  }
  if (!d.configured) {
    box.appendChild(h('div.callout', h('strong', t('st_satOff')), h('div.muted', d.message)));
    return;
  }
  const head = h('div.row-top',
    h('span.row-title', t('st_hotspots', { n: d.count, days: d.days })),
    h('span.row-meta', d.fetchedAt ? t('st_lookedAgo', { ago: fmtAgo(d.fetchedAt) }) : t('st_notLooked')));
  const card = h('div.card.sat-card', h('h2.sub', t('st_fromSpace')), head, h('p.muted', d.note));
  if (d.warning) card.appendChild(h('p.muted', t('st_satStale', { msg: d.warning })));
  if (d.count) {
    const list = h('div.list');
    d.hotspots.slice(0, 8).forEach((x) => list.appendChild(h('div.row-card',
      h('div.row-top',
        h('span.row-title', x.distanceKm != null ? t('st_kmAway', { n: x.distanceKm }) : t('st_pass', { sat: x.satellite || t('st_sat') })),
        h('span.row-meta', [fmtAgo(x.at), x.confidence && x.confidence !== 'low' ? t('st_conf' + x.confidence) : null, typeof x.frp === 'number' ? Math.round(x.frp) + ' MW' : null].filter(Boolean).join(' · '))),
      h('div.row-meta', h('span', x.lat.toFixed(3) + ', ' + x.lng.toFixed(3))))));
    card.appendChild(list);
    card.appendChild(h('p.muted', t('st_openMap', { coords: d.hotspots.slice(0, 3).map((x) => x.lat.toFixed(3) + ',' + x.lng.toFixed(3)).join(' · ') })));
  } else {
    card.appendChild(h('p.muted', t('st_nothingBurning')));
  }
  card.appendChild(h('p.muted.risk-basis', d.attribution));
  box.appendChild(card);
}

function renderProfile() {
  const a = PROFILE.advisor || {};
  byId('pName').value = ME.fullName || '';
  byId('pPhone').value = ME.phone || '';
  byId('pOrg').value = a.organization || '';
  byId('pTitle').value = a.title || '';
  byId('pDistrict').value = ME.district || '';
  byId('pSector').value = ME.sector || '';
  byId('pCoverage').value = (a.coverageDistricts || []).join(', ');
  byId('pEmails').checked = ME.emailNotifications !== false;
}
byId('profForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  PROFILE = await busy(byId('pSave'), () => API.put('/api/me?action=profile', {
    fullName: byId('pName').value, phone: byId('pPhone').value, district: byId('pDistrict').value, sector: byId('pSector').value,
    emailNotifications: byId('pEmails').checked,
    advisor: { organization: byId('pOrg').value, title: byId('pTitle').value, coverageDistricts: byId('pCoverage').value },
  }));
  ME = PROFILE.user;
  toast(t('st_profileSaved'), 'ok');
});
byId('pwForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  await busy(byId('pwBtn'), () => API.post('/api/auth?action=change-password', { currentPassword: byId('pwCur').value, newPassword: byId('pwNew').value }));
  byId('pwCur').value = byId('pwNew').value = '';
  toast(t('st_passwordChanged'), 'ok');
});

async function onTab(name, id) {
  currentTab = name; currentId = id;
  try {
    if (name === 'overview') await renderOverview();
    else if (name === 'requests') await renderCases(byId('casesBox'), id, 'advisor');
    else if (name === 'outbreaks') {
      byId('outbreaksHead').style.display = id ? 'none' : 'block';
      renderSatellite().catch(() => {});
      await renderOutbreaks(byId('outbreaksBox'), id, 'advisor');
    } else if (name === 'scans') {
      const cov = (PROFILE.advisor && PROFILE.advisor.coverageDistricts) || [];
      await renderScanReports(byId('scansBox'), { exportHref: '/api/scans?action=export', scopeNote: cov.length ? t('st_scanScope') : t('st_scanScopeAll') });
    } else if (name === 'profile') renderProfile();
  } catch (err) { toast(err.message, 'bad'); }
}

(async function start() {
  const s = await requireRole(['advisor']);
  if (!s) return;
  PROFILE = await API.get('/api/me?action=profile');
  ME = PROFILE.user;
  if (ME.preferredLang && !storedLangChoice() && ME.preferredLang !== lang) lang = ME.preferredLang;
  setupLangSelect(byId('langSelect'), applyAdvisorLang);
  applyAdvisorLang();
  renderAccountBar(byId('accountBar'));
  fillDistricts();
  setupTabs(['overview', 'requests', 'outbreaks', 'scans', 'profile'], onTab);
  setInterval(() => refreshBell(document.querySelector('.bell')), 60000);
})();
