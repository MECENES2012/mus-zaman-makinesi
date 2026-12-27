// MUŞ ZAMAN MAKİNESİ — arayüz denetleyicisi (app.js).
// Harita kontrolleri, yapay zekâ araştırma merkezi, veri yönetimi ve
// çevrimdışı paketler; tüm ağ çağrıları api.js, harita mapview.js,
// grafikler charts.js ve rapor markdown.js üzerinden yapılır.

import {
  loadCatalog, loadBoundary, getHealth, startAnalysis, getJob, getJobResult, getReport,
  samplePoint, getUserFiles, scanUserFiles, uploadUserFile, rawFileUrl,
  getOfflinePlan, listPackages, savePackage, removePackage, packageId,
  loadPrefs, savePrefs, loadUiState, saveUiState, storageEstimate,
  supportsOfflineCache, isSecureContextOk, CACHE_TILES,
} from './api.js';
import { MapView } from './mapview.js';
import { renderChart, disposeCharts } from './charts.js';
import { renderMarkdown } from './markdown.js';
import { hydrateIcons, icon } from './icons.js';

// ---------- küçük yardımcılar ----------

const $ = (id) => document.getElementById(id);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtTR = (v, d = 2) => (Number.isFinite(Number(v)) ? Number(v).toLocaleString('tr-TR', { minimumFractionDigits: d, maximumFractionDigits: d }).replace(/^-/, '−') : '—');
const fmtAny = (v) => {
  if (v === null || v === undefined || v === '') return '—';
  if (typeof v === 'number') return Number.isFinite(v) ? fmtTR(v, Math.abs(v) < 1 && v !== 0 ? 2 : 2) : '—';
  return String(v);
};
const fmtBytes = (b) => {
  if (!Number.isFinite(b)) return '—';
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1).replace('.', ',')} KB`;
  return `${(b / (1024 * 1024)).toFixed(1).replace('.', ',')} MB`;
};
const debounce = (fn, ms) => { let t = null; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
function compactYears(years) {
  if (!years || !years.length) return '';
  const parts = [];
  let a = years[0]; let b = years[0];
  for (let i = 1; i <= years.length; i++) {
    if (years[i] === b + 1) b = years[i];
    else { parts.push(a === b ? `${a}` : b === a + 1 ? `${a}, ${b}` : `${a}–${b}`); a = years[i]; b = years[i]; }
  }
  return parts.join(', ');
}
function toast(msg, type = 'ok') {
  const box = $('toasts');
  if (!box) return;
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.innerHTML = `${icon(type === 'bad' ? 'alert' : type === 'warn' ? 'alert' : 'check')}<span></span>`;
  el.querySelector('span').textContent = msg;
  box.appendChild(el);
  requestAnimationFrame(() => el.classList.add('out'));
  setTimeout(() => { el.classList.remove('out'); setTimeout(() => el.remove(), 350); }, 4200);
}

// ---------- durum ----------

const state = {
  catalog: null,
  boundary: null,
  offlineFallback: false,
  typeId: 'sicaklik',
  start: 1985,
  end: 2025,
  yearA: 2025,
  yearB: 1985,
  sourceA: null,
  sourceB: null,
  baseStyle: 'data',
  compare: false,
  jobId: null,
  jobKey: null, // typeId_start_end (sonuç anahtarı)
  result: null,
  report: null,
  reportLoading: false,
  pollTimer: null,
  view: 'map',
  userFiles: null,
  dataLoaded: false,
  offlineLoaded: false,
  offlinePlan: null,
  offlineAbort: false,
  overlayOnMap: false,
  currentOverlay: null,
  overlayMap: null,
  overlayLayer: null,
  overlayVariant: 0,
  chartsRenderedFor: null,
  tileNoticeTimer: null,
};
let mapview = null;

const savePrefsDeb = debounce(() => {
  savePrefs({
    typeId: state.typeId, start: state.start, end: state.end,
    yearA: state.yearA, yearB: state.yearB, sourceA: state.sourceA, sourceB: state.sourceB,
    baseStyle: state.baseStyle,
    compare: state.compare,
  });
}, 250);
const saveUiDeb = debounce(() => saveUiState({ jobId: state.jobId, view: state.view }), 250);

function persist() { savePrefsDeb(); saveUiDeb(); }

// ---------- katalog yardımcıları ----------

function minYear() { return state.catalog ? state.catalog.app.years.min : 1984; }
function maxYear() { return state.catalog ? state.catalog.app.years.max : 2026; }
function typeOf(id) { return state.catalog.types.find((t) => t.id === id) || state.catalog.types[0]; }
function currentType() { return typeOf(state.typeId); }
function yearInfo(type, year) { return type.map[String(year)] || { default: null, status: 'none', available: [], times: {} }; }
function sourceOf(type, key) { return key ? type.sources[key] : null; }

function chosenSource(pane, type, year) {
  const info = yearInfo(type, year);
  if (!info.available.length) return null;
  const wanted = pane === 'A' ? state.sourceA : state.sourceB;
  if (wanted && info.available.includes(wanted)) return wanted;
  return info.default && info.available.includes(info.default) ? info.default : info.available[0];
}

function yearsInRange(type, s, e) {
  const data = []; const statik = []; const missing = [];
  for (let y = s; y <= e; y++) {
    const st = yearInfo(type, y).status;
    if (st === 'data') data.push(y);
    else if (st === 'static') statik.push(y);
    else missing.push(y);
  }
  return { data, statik, missing };
}

function firstUsableYear(type, s, e) {
  const r = yearsInRange(type, s, e);
  return r.data[0] ?? r.statik[0] ?? s;
}
function lastUsableYear(type, s, e) {
  const r = yearsInRange(type, s, e);
  if (r.data.length) return r.data[r.data.length - 1];
  if (r.statik.length) return r.statik[r.statik.length - 1];
  return e;
}
function nearestDataYear(type, year) {
  const dy = type.years.data;
  if (!dy.length) return null;
  let best = dy[0]; let bd = Infinity;
  for (const y of dy) { const d = Math.abs(y - year); if (d < bd) { bd = d; best = y; } }
  // statik yılları da aday say (veri yoksa en azından referans gösterilebilsin)
  return best;
}

// ---------- lejant ----------

function legendHtmlForSource(source) {
  if (!source || !source.legend) return '';
  const lg = source.legend;
  const head = `<div class="legend-head"><b>${esc(lg.title || source.shortLabel)}</b>${lg.unit ? `<span>${esc(lg.unit)}</span>` : ''}</div>`;
  let body = '';
  if (lg.type === 'gradient' && Array.isArray(lg.stops) && lg.stops.length) {
    const grad = lg.stops.map((s) => (typeof s === 'string' ? s : s.hex)).filter(Boolean).join(', ');
    const dec = lg.decimals ?? 1;
    body = `<div class="legend-grad" style="background:linear-gradient(to right, ${grad})"></div>
      <div class="legend-ticks"><span>${esc(fmtTR(lg.min, dec))}</span><span>${esc(fmtTR(lg.max, dec))}</span></div>`;
  } else if (lg.type === 'classes' && Array.isArray(lg.items) && lg.items.length) {
    body = `<div class="legend-items">${lg.items.map((it) => `<span class="legend-item"><span class="legend-sw" style="background:${esc(it.hex || it.color || '#64748b')}"></span>${esc(it.label || it.cls || it.name || '')}</span>`).join('')}</div>`;
  } else if (lg.type === 'rgb') {
    body = `<div class="legend-items"><span class="legend-item">${esc(lg.note || 'Doğal renk bileşimi (kırmızı, yeşil, mavi bantlar) için ayrı bir sayısal ölçek kullanılmaz.')}</span></div>`;
  }
  const note = lg.note ? `<div class="legend-note">${esc(lg.note)}</div>` : '';
  return `<div class="legend">${head}${body}${note}</div>`;
}

function divergingLegendHtml(lg) {
  if (!lg) return '';
  const bar = `linear-gradient(to right, ${esc(lg.negColor || '#3b82f6')}, #f8fafc 50%, ${esc(lg.posColor || '#ef4444')})`;
  return `<div class="legend">
    <div class="legend-head"><b>Değişim ölçeği</b><span>${esc(lg.unit || '')}</span></div>
    <div class="legend-diverge"><div class="ld-bar" style="background:${bar}"></div>
    <div class="ld-lab"><span>${esc(lg.negLabel || '')}</span><span>${esc(lg.posLabel || '')}</span></div>
    ${lg.unit ? `<div class="ld-unit">${esc(lg.unit)}</div>` : ''}</div></div>`;
}
function overlayLegendHtml(ov) {
  if (!ov || !ov.legend) return '';
  const lg = ov.legend;
  if (lg.type === 'diverging') return divergingLegendHtml(lg);
  if (lg.type === 'classes' && Array.isArray(lg.items)) {
    return `<div class="legend"><div class="legend-head"><b>Sınıf değişimi</b></div><div class="legend-items">${lg.items.map((it) => `<span class="legend-item"><span class="legend-sw" style="background:${esc(it.color || it.hex || '#64748b')}"></span>${esc(it.label || it.name || '')}${it.value !== undefined ? ` <span class="muted">(${esc(fmtAny(it.value))} km²)</span>` : ''}</span>`).join('')}</div></div>`;
  }
  return '';
}

/** Zaman çubuğunun altındaki normal harita türü seçim kutusunu doldurur. */
function fillMapTypeSelect() {
  const sel = $('timeScrubTypeSelect');
  if (!sel || !state.catalog) return;
  sel.innerHTML = state.catalog.types.map((t) => `<option value="${esc(t.id)}"${t.id === state.typeId ? ' selected' : ''}>${esc(t.name)}</option>`).join('');
  sel.value = state.typeId;
}

// ---------- görünüm (sekmeler) ----------

function switchView(view) {
  state.view = view;
  saveUiDeb();
  $$('.nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  $$('[data-view-panel]').forEach((p) => p.classList.toggle('active', p.dataset.viewPanel === view));
  if (view === 'research') {
    $('navResearchDot').hidden = true;
    updateEmptySelection();
    if (state.result) updateStaleNote();
  }
  if (view === 'map') {
    requestAnimationFrame(() => mapview && mapview.invalidate());
  }
  if (view === 'data' && !state.dataLoaded) loadUserFiles();
  if (view === 'offline') renderOfflineStatus();
  window.scrollTo({ top: 0 });
}

// ---------- harita paneli ----------

function fillYearSelect(sel, type, s, e, selected) {
  const cur = Number.isFinite(selected) ? selected : s;
  let html = '';
  for (let y = s; y <= e; y++) {
    const st = yearInfo(type, y).status;
    const suffix = st === 'data' ? '' : st === 'static' ? ' · statik referans' : ' · veri yok';
    html += `<option value="${y}"${y === cur ? ' selected' : ''}>${y}${suffix}</option>`;
  }
  sel.innerHTML = html;
  sel.value = String(cur);
}

function statusPill(pane) {
  const pill = $(pane === 'A' ? 'yearAStatus' : 'yearBStatus');
  const type = currentType();
  const year = pane === 'A' ? state.yearA : state.yearB;
  const info = yearInfo(type, year);
  pill.className = `status-pill ${info.status}`;
  pill.textContent = info.status === 'data' ? 'Veri mevcut' : info.status === 'static' ? 'Statik referans' : 'Veri yok';
}

/** Harita altı sürüklenebilir zaman çubuğunu A yılı/durumuyla eşitler. */
function syncTimeScrubber(type, year, info) {
  const el = $('timeScrub');
  if (!el) return;
  el.min = String(state.start);
  el.max = String(state.end);
  if (document.activeElement !== el) el.value = String(year);
  const pct = state.end > state.start ? ((year - state.start) / (state.end - state.start)) * 100 : 100;
  el.style.setProperty('--p', `${pct}%`);
  $('timeScrubYear').textContent = String(year);
  $('timeScrubStart').textContent = String(state.start);
  $('timeScrubEnd').textContent = String(state.end);
  $('timeScrubMid').textContent = state.end > state.start ? String(Math.round((state.start + state.end) / 2)) : '';
  const st = $('timeScrubStatus');
  const status = info && info.status ? info.status : 'none';
  st.className = `ts-status ${status}`;
  st.textContent = status === 'data' ? 'Veri mevcut' : status === 'static' ? 'Statik referans' : 'Veri yok';
  // Zaman çubuğunun altında o anki harita türü (veri türü + uydu kaynağı)
  const srcKey = chosenSource('A', type, year);
  const src = sourceOf(type, srcKey);
  const dot = $('timeScrubTypeDot');
  if (dot) dot.style.background = type.color || '#38bdf8';
  const typeVal = $('timeScrubTypeValue');
  if (typeVal) {
    typeVal.innerHTML = src
      ? `<span class="ts-type-src">— ${esc(src.shortLabel)} · ${esc(src.periodLabel || '')}${status === 'static' ? ' · statik referans' : ''}</span>`
      : `<span class="ts-type-src">— ${year} için veri yok</span>`;
  }
  const typeSel = $('timeScrubTypeSelect');
  if (typeSel && document.activeElement !== typeSel && typeSel.value !== type.id) typeSel.value = type.id;
  $('btnYearPrev').disabled = year <= state.start;
  $('btnYearNext').disabled = year >= state.end;
}

function yearNoteText(pane) {
  const type = currentType();
  const year = pane === 'A' ? state.yearA : state.yearB;
  const srcKey = chosenSource(pane, type, year);
  const src = sourceOf(type, srcKey);
  const info = yearInfo(type, year);
  const el = $(pane === 'A' ? 'yearANote' : 'yearBNote');
  if (!src) {
    const near = nearestDataYear(type, year);
    el.className = 'year-note bad';
    el.innerHTML = `<span>${esc(year)} yılı için bu veri türünde kullanılabilir kaynak yok.</span>` +
      (near ? ` <button type="button" class="link-btn" data-goto-pane="${pane}" data-goto-year="${near}">En yakın veri yılı: ${near}</button>` : '');
    return;
  }
  if (info.status === 'static') {
    el.className = 'year-note warn';
    el.innerHTML = `<span>Statik referans: ${esc(src.label)} · ${esc(src.periodLabel)}. Bu katman yıla özgü değildir; yıllar arası değişim için araştırma merkezini kullanın.</span>`;
  } else {
    el.className = 'year-note';
    el.innerHTML = `<span>${esc(src.label)} · ${esc(src.periodLabel)} · ${esc(src.resolution || '')}</span>`;
  }
}

function sourceChips(pane, type, year) {
  const host = $(pane === 'A' ? 'sourceChipsA' : 'sourceChipsB');
  const info = yearInfo(type, year);
  const chosen = chosenSource(pane, type, year);
  if (!info.available.length) {
    host.innerHTML = '<span class="empty-note">Kullanılabilir kaynak yok</span>';
    return;
  }
  host.innerHTML = info.available.map((k) => {
    const s = sourceOf(type, k);
    const active = k === chosen;
    return `<button type="button" class="chip${s.static ? ' static-chip' : ''}${active ? ' active' : ''}" data-pane="${pane}" data-source="${esc(k)}" aria-pressed="${active}"><span class="chip-dot"></span>${esc(s.shortLabel)}${s.static ? ' (statik)' : ''}</button>`;
  }).join('');
}

function paneLabel(pane, type, year) {
  const el = $(pane === 'A' ? 'labelA' : 'labelB');
  const srcKey = chosenSource(pane, type, year);
  const src = sourceOf(type, srcKey);
  const info = yearInfo(type, year);
  const ref = info.status === 'static' ? '<span class="pl-ref">Statik referans</span>' : '';
  el.innerHTML = `<span class="pl-year">${year}</span><span class="pl-src">${esc(src ? src.shortLabel : 'Veri yok')}</span>${ref}`;
}

function showMapEmpty(pane, type, year) {
  const el = $(pane === 'A' ? 'emptyA' : 'emptyB');
  const near = nearestDataYear(type, year);
  const r = yearsInRange(type, state.start, state.end);
  el.innerHTML = `<div class="map-empty-card">
    <div class="me-ico">${icon('satellite', '', 26)}</div>
    <h3>${year} için veri yok</h3>
    <p><strong>${esc(type.name)}</strong> türünde ${state.start}–${state.end} aralığında ${r.data.length} veri yılı${r.statik.length ? `, ${r.statik.length} statik referans yılı` : ''} bulunuyor; ${year} bunların dışında.</p>
    <p class="muted small">Mevcut veri yılları: ${r.data.length ? esc(compactYears(r.data)) : 'yok'}${r.statik.length ? ` · Statik: ${esc(compactYears(r.statik))}` : ''}</p>
    <div class="me-actions">
      ${near ? `<button type="button" class="btn small primary" data-goto-pane="${pane}" data-goto-year="${near}">${near} yılına git</button>` : ''}
      <button type="button" class="btn small ghost" data-open-research="1">Araştırma merkezine git</button>
    </div></div>`;
  el.hidden = false;
}
function hideMapEmpty(pane) { $(pane === 'A' ? 'emptyA' : 'emptyB').hidden = true; }

function applyPane(pane) {
  const type = currentType();
  const year = pane === 'A' ? state.yearA : state.yearB;
  const srcKey = chosenSource(pane, type, year);
  const src = sourceOf(type, srcKey);
  const info = yearInfo(type, year);
  // seçimi sabitle
  if (pane === 'A') state.sourceA = srcKey; else state.sourceB = srcKey;

  // kontroller
  const sel = $(pane === 'A' ? 'yearASelect' : 'yearBSelect');
  const slider = $(pane === 'A' ? 'yearASlider' : 'yearBSlider');
  if (document.activeElement !== sel) fillYearSelect(sel, type, state.start, state.end, year);
  slider.min = String(state.start); slider.max = String(state.end);
  if (document.activeElement !== slider) slider.value = String(year);
  statusPill(pane);
  yearNoteText(pane);
  sourceChips(pane, type, year);
  paneLabel(pane, type, year);
  if (pane === 'A') syncTimeScrubber(type, year, info);

  if (!src || !srcKey) {
    mapview.setTiles(pane, null);
    showMapEmpty(pane, type, year);
  } else {
    hideMapEmpty(pane);
    const time = (info.times && info.times[srcKey]) || 'default';
    mapview.setTiles(pane, {
      sourceKey: srcKey,
      time,
      maxNativeZoom: src.zMax || 8,
      attribution: `Uydu görüntüsü: ${src.label} · NASA EOSDIS GIBS`,
    });
  }
  renderLegend();
  renderSourceDetail();
  renderToolbarSummary();
  updateAnalyzeHint();
  persist();
}

function renderLegend() {
  const bar = $('legendBar');
  const type = currentType();
  const srcA = sourceOf(type, chosenSource('A', type, state.yearA));
  let html = legendHtmlForSource(srcA);
  if (state.compare) {
    const srcB = sourceOf(type, chosenSource('B', type, state.yearB));
    if (srcB && srcB.key !== (srcA && srcA.key)) html += legendHtmlForSource(srcB);
  }
  bar.innerHTML = html;
  bar.hidden = !html.trim();
}

function renderSourceDetail() {
  const el = $('sourceDetail');
  const type = currentType();
  const src = sourceOf(type, chosenSource('A', type, state.yearA));
  if (!src) { el.innerHTML = '<p class="muted small">Seçili yıl için kaynak yok.</p>'; return; }
  const row = (k, v) => (v ? `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>` : '');
  el.innerHTML = `<dl class="sd-list">
    ${row('Uydu / sağlayıcı', src.satellite)}
    ${row('Sensör', src.sensor)}
    ${row('Ürün', src.product)}
    ${row('Çözünürlük', src.resolution)}
    ${row('Bantlar', src.bands)}
    ${row('Dönem', src.periodLabel)}
    ${row('Lisans', src.license)}
  </dl>${src.note ? `<p class="sd-note">${esc(src.note)}</p>` : ''}<p class="sd-note">Katman: <code>${esc(src.layer)}</code></p>`;
}

function renderToolbarSummary() {
  const type = currentType();
  const srcA = sourceOf(type, chosenSource('A', type, state.yearA));
  const parts = [`${esc(type.name)} · ${state.start}–${state.end}`, `A: ${state.yearA}${srcA ? ` (${esc(srcA.shortLabel)})` : ''}`];
  if (state.compare) {
    const srcB = sourceOf(type, chosenSource('B', type, state.yearB));
    parts.push(`B: ${state.yearB}${srcB ? ` (${esc(srcB.shortLabel)})` : ''}`);
  }
  $('mapSelSummary').innerHTML = parts.join('<span class="tb-sub"> · </span>');
}

function selectionKey() { return `${state.typeId}_${state.start}_${state.end}`; }

function updateAnalyzeHint() {
  const type = currentType();
  const r = yearsInRange(type, state.start, state.end);
  const hint = $('analyzeHint');
  if (!r.data.length && !r.statik.length) {
    hint.textContent = 'Bu aralıkta kullanılabilir veri yok. Araştırma, en yakın veri yılını tek yıl olarak inceler ve bunu raporda belirtir.';
  } else if (!r.data.length) {
    hint.textContent = 'Yıla özgü veri yok; yalnızca statik referans yılları var. Analiz en yakın veri yılına dayanır.';
  } else if (r.data.length === 1) {
    hint.textContent = `Bu aralıkta 1 veri yılı var (${r.data[0]}). Araştırma bu yılı tek yıl olarak inceler.`;
  } else {
    hint.textContent = `Araştırma ${r.data.length} veri yılını kapsar (${r.data[0]}–${r.data[r.data.length - 1]}).${r.missing.length ? ` ${r.missing.length} yılda veri yok; eksik yıllar enterpole edilmez.` : ''}`;
  }
  updateStaleNote();
  updateEmptySelection();
}

function renderRangeInfo() {
  const type = currentType();
  const r = yearsInRange(type, state.start, state.end);
  const pills = [];
  for (let y = state.start; y <= state.end; y++) {
    const st = yearInfo(type, y).status;
    const cls = st === 'data' ? 'ok' : st === 'static' ? 'ref' : 'miss';
    const title = st === 'data' ? 'Veri mevcut' : st === 'static' ? 'Statik referans' : 'Veri yok';
    pills.push(`<span class="ri-pill ${cls}" title="${y}: ${title}">${y}</span>`);
  }
  let html = `<strong>${r.data.length} veri yılı</strong> · ${r.statik.length} statik referans yılı · ${r.missing.length} veri yok yılı (${state.start}–${state.end})<div class="ri-row">${pills.join('')}</div>`;
  if (r.missing.length) html += `<div class="ri-missing">Veri olmayan yıllar: ${esc(compactYears(r.missing))}</div>`;
  $('rangeInfo').innerHTML = html;
}

function renderTypeGrid() {
  const host = $('typeGrid');
  host.innerHTML = state.catalog.types.map((t) => {
    const r = yearsInRange(t, state.start, state.end);
    const count = r.data.length;
    const active = t.id === state.typeId;
    return `<button type="button" class="type-card" data-type="${esc(t.id)}" aria-pressed="${active}" style="--c:${esc(t.color)}">
      <span class="tc-ico">${icon(t.icon, '', 17)}</span>
      <span class="tc-body"><span class="tc-name">${esc(t.name)}</span><span class="tc-tag">${esc(t.tagline)}</span></span>
      <span class="tc-badge${count ? '' : ' zero'}" title="Aralıktaki veri yılı sayısı">${count}</span>
    </button>`;
  }).join('');
}

function syncRangeSelects() {
  const sEl = $('startYear'); const eEl = $('endYear');
  const build = (sel, val) => {
    let html = '';
    for (let y = minYear(); y <= maxYear(); y++) html += `<option value="${y}"${y === val ? ' selected' : ''}>${y}</option>`;
    sel.innerHTML = html; sel.value = String(val);
  };
  build(sEl, state.start); build(eEl, state.end);
  $$('#presetRow .chip').forEach((c) => {
    const active = Number(c.dataset.start) === state.start && Number(c.dataset.end) === state.end;
    c.classList.toggle('active', active);
    c.setAttribute('aria-pressed', String(active));
  });
}

function refreshSelection({ resetYears = false } = {}) {
  const type = currentType();
  if (resetYears || state.yearA < state.start || state.yearA > state.end) {
    state.yearA = firstUsableYear(type, state.start, state.end);
  }
  state.yearA = Math.min(state.end, Math.max(state.start, state.yearA));
  if (resetYears || state.yearB < state.start || state.yearB > state.end) {
    state.yearB = lastUsableYear(type, state.start, state.end);
  }
  state.yearB = Math.min(state.end, Math.max(state.start, state.yearB));
  if (state.compare && state.yearB === state.yearA) {
    const alt = lastUsableYear(type, state.start, state.end);
    if (alt !== state.yearA) state.yearB = alt;
  }
  renderRangeInfo();
  renderTypeGrid();
  syncRangeSelects();
  applyPane('A');
  if (state.compare) applyPane('B');
  updateStaleNote();
  persist();
}

// karşılaştırma aç/kapat
function setCompare(on) {
  state.compare = !!on;
  $('btnCompare').setAttribute('aria-pressed', String(state.compare));
  $('compareControls').hidden = !state.compare;
  $('paneB').hidden = !state.compare;
  $('sourceBlockB').hidden = !state.compare;
  $('mapStage').classList.toggle('compare', state.compare);
  if (state.compare) {
    mapview.ensurePaneB();
    const type = currentType();
    if (state.yearB === state.yearA) state.yearB = lastUsableYear(type, state.start, state.end);
    applyPane('B');
    requestAnimationFrame(() => mapview.invalidate());
  } else {
    mapview.setTiles('B', null);
    renderLegend(); renderToolbarSummary();
  }
  persist();
}

// ---------- nokta okuma ----------

function onPointClick(pane, latlng) {
  // Kullanıcı isteği: haritaya basınca değer okunmasın (tıklama görmezden gelinir).
  return;
  const type = currentType();
  const year = pane === 'A' ? state.yearA : state.yearB;
  const srcKey = chosenSource(pane, type, year);
  const src = sourceOf(type, srcKey);
  if (!src) {
    mapview.openPopup(pane, latlng, `<div class="popup-head"><b>Veri yok</b></div><div class="popup-note">${year} yılı için bu veri türünde kaynak yok.</div>`);
    return;
  }
  const popup = mapview.openPopup(pane, latlng, `<div class="popup-loading"><span class="spinner small"></span><span>Değer okunuyor…</span></div>`);
  samplePoint({ typeId: state.typeId, year, source: srcKey, lat: latlng.lat, lon: latlng.lng })
    .then((r) => {
      const swatch = r.color ? `<span class="popup-swatch" style="background:${esc(r.color)}"></span>` : '';
      let extra = '';
      if (r.extra) {
        extra = `<div class="popup-extra">Parlaklık: ${esc(fmtTR(r.extra.luminance, 1))} · ExG: ${esc(fmtTR(r.extra.exg, 1))}${r.extra.cloudProxy ? ' · Bulut olma ihtimali yüksek' : ''}</div>`;
      }
      const html = `<div class="popup-head">${swatch}<b>${esc(r.label || src.shortLabel)}</b></div>
        <div class="popup-val">${esc(r.display)}</div>
        <div class="popup-meta">${esc(src.label)} · ${esc(r.periodLabel || '')}<br>${esc(r.time || '')} · Piksel ≈ ${esc(fmtTR(r.pixel && r.pixel.sizeKm, 2))} km</div>
        <div class="popup-meta">Konum: ${esc(fmtTR(r.lat, 5))}° K, ${esc(fmtTR(r.lon, 5))}° D</div>${extra}`;
      if (!mapview.updatePopup(pane, popup, html)) { /* kullanıcı kapattı */ }
    })
    .catch((e) => {
      const html = `<div class="popup-head"><b>Değer okunamadı</b></div><div class="popup-note">${esc(e.message || 'Bilinmeyen hata')}</div><div class="popup-meta">${esc(src.label)} · ${year}</div>`;
      mapview.updatePopup(pane, popup, html);
    });
}

// ---------- araştırma merkezi ----------

function setProgress(pct, msg) {
  const p = Math.max(0, Math.min(100, Math.round(pct * 100)));
  const fill = $('miniProgressFill'); const fill2 = $('resProgressFill');
  if (fill) fill.style.width = `${p}%`;
  if (fill2) fill2.style.width = `${p}%`;
  $('miniProgressPct').textContent = `%${p}`;
  $('resProgressPct').textContent = `%${p}`;
  if (msg) { $('miniProgressMsg').textContent = msg; $('resProgressMsg').textContent = msg; }
}

function showResearchProgress(show, msg) {
  $('researchProgress').hidden = !show;
  $('miniProgress').hidden = !show;
  $('btnAnalyze').classList.toggle('busy', show);
  $('btnAnalyzeLabel').textContent = show ? 'Araştırma sürüyor…' : 'Araştırmayı Başlat';
  if (msg) setProgress(state._lastPct || 0, msg);
}

function updateEmptySelection() {
  const el = $('emptySelection');
  if (!el || !state.catalog) return;
  const type = currentType();
  const r = yearsInRange(type, state.start, state.end);
  el.innerHTML = `<span class="es-chip"><i style="--c:${esc(type.color)}"></i>${esc(type.name)}</span>
    <span class="es-chip">${state.start}–${state.end}</span>
    <span class="es-chip">${r.data.length} veri yılı${r.missing.length ? ` · ${r.missing.length} eksik yıl` : ''}</span>`;
}

function updateStaleNote() {
  const note = $('resStaleNote');
  if (!note) return;
  const stale = state.result && state.jobKey && state.jobKey !== selectionKey();
  note.hidden = !stale;
  if (stale) {
    note.innerHTML = `<span>Harita seçimi (veri türü veya yıl aralığı) sonuçtan farklı. Gösterilen sonuç önceki seçime ait.</span><button type="button" class="btn small primary" id="btnStaleRun">Bu seçimle yeniden başlat</button>`;
    const b = $('btnStaleRun');
    if (b) b.addEventListener('click', () => startResearch(false));
  }
}

function stopPoll() { if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; } }

function pollJob() {
  stopPoll();
  const tick = async () => {
    if (!state.jobId) return;
    try {
      const job = await getJob(state.jobId);
      state._lastPct = job.progress || 0;
      setProgress(job.progress || 0, job.message || 'Analiz sürüyor…');
      if (job.status === 'done') {
        stopPoll();
        showResearchProgress(false);
        const result = await getJobResult(state.jobId);
        state.result = result;
        state.jobKey = `${result.typeId}_${result.requested.start}_${result.requested.end}`;
        state.report = null;
        state.chartsRenderedFor = null;
        renderResearch();
        if (state.view === 'research' || state.view === 'map') {
          // Kullanıcı başka sekmeye geçtiyse zorla taşıma; noktayı göster.
          if (state.view === 'research') switchView('research');
          else $('navResearchDot').hidden = false;
        }
        toast('Araştırma tamamlandı.', 'ok');
      } else if (job.status === 'error') {
        stopPoll();
        showResearchProgress(false);
        $('researchError').hidden = false;
        $('researchError').innerHTML = `<h3>Araştırma tamamlanamadı</h3><p>${esc(job.error || 'Bilinmeyen hata')}</p><button type="button" class="btn primary small" id="btnRetryAnalyze">Tekrar dene</button>`;
        const b = $('btnRetryAnalyze');
        if (b) b.addEventListener('click', () => startResearch(true));
        switchView('research');
        toast('Araştırma sırasında hata oluştu.', 'bad');
      }
    } catch (e) {
      // Geçici ağ hatası: yoklamaya devam et (sunucu yeniden başlayabilir)
      setProgress(state._lastPct || 0, 'Sunucuya yeniden bağlanılıyor…');
    }
  };
  tick();
  state.pollTimer = setInterval(tick, 1800);
}

async function startResearch(fresh) {
  stopPoll();
  $('researchError').hidden = true;
  showResearchProgress(true, 'Araştırma başlatılıyor…');
  setProgress(0.01, 'Araştırma başlatılıyor…');
  try {
    const out = await startAnalysis({ typeId: state.typeId, start: state.start, end: state.end, fresh: !!fresh });
    state.jobId = out.jobId || (out.job && out.job.id);
    state.jobKey = selectionKey();
    state.report = null;
    persist();
    switchView('research');
    $('researchEmpty').hidden = true;
    $('researchPanel').hidden = false;
    $('researchContent').hidden = true;
    prepareResearchHead();
    pollJob();
  } catch (e) {
    showResearchProgress(false);
    toast(`Araştırma başlatılamadı: ${e.message}`, 'bad');
    switchView('research');
    $('researchError').hidden = false;
    $('researchError').innerHTML = `<h3>Araştırma başlatılamadı</h3><p>${esc(e.message)}</p>`;
  }
}

function prepareResearchHead() {
  const type = currentType();
  $('resTitle').textContent = type.analysis ? type.analysis.title : type.name;
  $('resSubtitle').textContent = `${state.start}–${state.end} · ${type.name}`;
  $('resBadges').innerHTML = `<span class="badge info">${esc(type.name)}</span><span class="badge">${state.start}–${state.end}</span>`;
}

const STAT_TR = {
  meanDiff: 'Ortalama fark', warmingPct: 'Isınma gösteren alan (%)', coolingPct: 'Serinleme gösteren alan (%)',
  validPixels: 'Geçerli piksel', validPct: 'Geçerli piksel oranı (%)', warmerKm2: 'Isınan alan (km²)', coolerKm2: 'Serinleyen alan (km²)',
  increasedPct: 'NDVI artan alan (%)', decreasedPct: 'NDVI azalan alan (%)', changedAreaKm2: 'Sınıfı değişen alan (km²)',
  changedPct: 'Değişen alan (%)', unchangedPct: 'Değişmeyen alan (%)', changedKm2: 'Sınıfı değişen alan (km²)',
  brighterPct: 'Belirgin aydınlanan alan (%)', dimmerPct: 'Belirgin kararan alan (%)',
  litNewKm2: 'Yeni aydınlanan alan (km²)', litLostKm2: 'Kararan alan (km²)', strongNewKm2: 'Yeni güçlü ışık alanı (km²)',
  gainedKm2: 'Yeni su yüzeyi (km²)', lostKm2: 'Kaybolan su yüzeyi (km²)', netKm2: 'Net değişim (km²)',
  stableWaterKm2: 'Her iki yılda da su (km²)', comparedKm2: 'Karşılaştırılan alan (km²)', comparedPct: 'Karşılaştırılan alan (%)',
  morePct: 'Kar örtüsü artan alan (%)', lessPct: 'Kar örtüsü azalan alan (%)',
  greenedPct: 'Belirgin yeşillenen alan (%)', brownedPct: 'Belirgin kahverengileşen alan (%)',
  clearPixels: 'Bulutsuz karşılaştırılan piksel', cloudExcludedPct: 'Bulutla dışlanan alan (%)',
};

function statsTableHtml(stats) {
  if (!stats || typeof stats !== 'object') return '';
  const rows = Object.entries(stats).filter(([, v]) => v !== null && v !== undefined)
    .map(([k, v]) => `<tr><td>${esc(STAT_TR[k] || k)}</td><td>${esc(typeof v === 'number' ? fmtTR(v, (k.includes('Pct') || k.includes('Km2')) ? 1 : 2) : String(v))}</td></tr>`);
  if (!rows.length) return '';
  return `<table class="op-table">${rows.join('')}</table>`;
}

function renderResearch() {
  const r = state.result;
  if (!r) return;
  $('researchEmpty').hidden = true;
  $('researchPanel').hidden = false;
  $('researchContent').hidden = false;
  $('researchError').hidden = true;

  const type = typeOf(r.typeId || state.typeId);
  $('resTitle').textContent = r.title || (type.analysis && type.analysis.title) || type.name;
  $('resSubtitle').textContent = `${r.typeName || type.name} · ${r.range ? `${r.range.start}–${r.range.end}` : ''} · ${r.generatedAt ? new Date(r.generatedAt).toLocaleString('tr-TR') : ''}`;
  const badges = [];
  badges.push(`<span class="badge info">${esc(r.typeName || type.name)}</span>`);
  if (r.range) {
    if (r.range.fallback) badges.push('<span class="badge warn">Aralıkta veri yok — en yakın yıl</span>');
    else badges.push(`<span class="badge">${esc(r.range.start)}–${esc(r.range.end)} · ${esc((r.range.analyzedYears || []).length)} yıl</span>`);
    if (r.range.missingYears && r.range.missingYears.length) badges.push(`<span class="badge bad">${r.range.missingYears.length} eksik yıl</span>`);
    if (r.range.staticReferenceYears && r.range.staticReferenceYears.length) badges.push(`<span class="badge warn">${r.range.staticReferenceYears.length} statik yıl</span>`);
  }
  if (r.fromCache) badges.push('<span class="badge violet">Önbellek sonucu</span>');
  $('resBadges').innerHTML = badges.join('');

  // özet kartları
  $('resSummary').innerHTML = (r.summary || []).map((s) => `
    <div class="summary-card" style="--tone:${esc(r.color || type.color)}">
      <div class="sc-label">${esc(s.label)}</div>
      <div class="sc-value-row"><span class="sc-value">${esc(s.value)}</span>${s.unit ? `<span class="sc-unit">${esc(s.unit)}</span>` : ''}${s.delta ? `<span class="sc-delta ${esc(s.delta.tone || 'neutral')}">${esc(s.delta.text)}</span>` : ''}</div>
      ${s.sub ? `<div class="sc-sub">${esc(s.sub)}</div>` : ''}
    </div>`).join('');

  // aralık bandı
  const range = r.range || {};
  let rangeHtml = '';
  if (range.fallback) {
    rangeHtml = `<div class="range-banner"><span class="rb-bad">${icon('alert', '', 16)}</span><div><strong>İstenen aralıkta yıla özgü veri yok.</strong> Araştırma en yakın veri yılını (${esc(range.start)}) tek yıl olarak inceledi. Harita katmanında statik referanslar da gösterilebilir.</div></div>`;
  } else if ((range.missingYears || []).length) {
    rangeHtml = `<div class="range-banner"><span class="rb-warn">${icon('info', '', 16)}</span><div><strong>${range.missingYears.length} yılda veri yok</strong> (${esc(compactYears(range.missingYears))}). Bu yıllar enterpole edilmez; analiz mevcut ${(range.analyzedYears || []).length} yıla dayanır.</div></div>`;
  }
  $('resRangeBanner').innerHTML = rangeHtml;

  // --- Özet sekmesi ---
  const p = r.primary || {};
  const primaryCards = `
    <div class="card">
      <h3>${esc(p.title || r.title || 'Birincil gösterge')}</h3>
      ${p.description ? `<p class="muted small">${esc(p.description)}</p>` : ''}
      ${p.method ? `<p class="small">${esc(p.method)}</p>` : ''}
      ${p.start && p.end ? `<div class="ms-row">
        <span class="ms-item">Başlangıç <b>${esc(p.start.year)}</b> ${esc(p.unit || '')}: <b>${esc(fmtAny(p.start.value))}</b></span>
        <span class="ms-item">Bitiş <b>${esc(p.end.year)}</b>: <b>${esc(fmtAny(p.end.value))}</b></span>
        ${p.delta !== undefined && p.delta !== null ? `<span class="ms-item">Değişim <b>${esc(fmtAny(p.delta))}</b> ${esc(p.unit || '')}</span>` : ''}
      </div>` : ''}
    </div>`;
  const findingsHtml = (r.findings || []).length
    ? `<div class="card"><h3>Bulgular</h3><ul class="finding-list">${r.findings.map((f) => `<li class="finding ${esc(f.tone || 'neutral')}"><span class="f-dot"></span><span>${esc(f.text)}</span></li>`).join('')}</ul></div>`
    : '';
  const caveatsHtml = (r.caveats || []).length
    ? `<div class="card"><h3>Sınırlamalar ve uyarılar</h3><ul class="caveat-list">${r.caveats.map((c) => `<li>${esc(c)}</li>`).join('')}</ul></div>`
    : '';
  const sourcesHtml = (r.sources || []).length
    ? `<div class="card"><h3>Kaynaklar ve yöntem</h3><div class="source-list">${r.sources.map((s) => `
      <div class="source-item"><b>${esc(s.label || s.key)}</b>
      <span>${esc([s.provider, s.sensor, s.product].filter(Boolean).join(' · '))}</span>
      <span>${esc([s.resolution ? `Çözünürlük: ${s.resolution}` : '', s.bands ? `Bantlar: ${s.bands}` : '', s.periodLabel || ''].filter(Boolean).join(' · '))}</span>
      ${s.usedFor ? `<span><strong>Kullanım:</strong> ${esc(s.usedFor)}</span>` : ''}
      ${s.note ? `<span>${esc(s.note)}</span>` : ''}
      </div>`).join('')}</div></div>`
    : '';
  $('tab-ozet').innerHTML = primaryCards + findingsHtml + caveatsHtml + sourcesHtml;

  // --- Grafikler sekmesi (tembel çizilir) ---
  $('tab-grafikler').innerHTML = `<div class="charts-grid" id="chartsGrid"></div>`;
  state.chartsRenderedFor = null;

  // --- Tablolar sekmesi ---
  $('tab-tablolar').innerHTML = (r.tables || []).map((t) => `
    <div class="table-card card">
      <h3>${esc(t.title)}</h3>
      <div class="table-scroll"><table class="tbl data-table">
        <thead><tr>${(t.columns || []).map((c) => `<th${c.align === 'right' ? ' style="text-align:right"' : ''}>${esc(c.label)}</th>`).join('')}</tr></thead>
        <tbody>${(t.rows || []).map((row) => `<tr>${row.map((cell, i) => {
          const col = (t.columns || [])[i] || {};
          return `<td${col.align === 'right' ? ' style="text-align:right"' : ''}>${esc(cell)}</td>`;
        }).join('')}</tr>`).join('')}</tbody>
      </table></div>
      ${t.note ? `<p class="tbl-note">${esc(t.note)}</p>` : ''}
    </div>`).join('') || '<div class="card"><p class="muted">Tablo verisi yok.</p></div>';

  // --- Değişim haritası sekmesi ---
  renderOverlayTab(r);

  // --- Rapor sekmesi (tembel yüklenir) ---
  $('tab-rapor').innerHTML = `<div class="card"><p class="muted">Bilimsel rapor, sekme açıldığında üretilir.</p></div>`;
  state.report = null;

  updateStaleNote();
  updateOverlayControls();

  // Kullanıcı o sekmede ise içeriği şimdi çiz/yükle.
  const activeTab = document.querySelector('#researchTabs .tab-btn.active');
  const activeName = activeTab && activeTab.dataset.tab;
  if (activeName === 'grafikler') renderChartsTab();
  if (activeName === 'harita') { initOverlayMap(); bindOverlayTabActions(); }
  if (activeName === 'rapor') loadReportTab();
}

function overlayVariants(r) {
  const out = [];
  if (r && r.overlay && r.overlay.dataUrl) {
    const main = { ...r.overlay };
    out.push(main);
    const changes = Array.isArray(r.overlay.changes) ? r.overlay.changes : [];
    for (const c of changes) if (c && c.dataUrl) out.push(c);
  }
  return out;
}

function renderOverlayTab(r) {
  const host = $('tab-harita');
  const variants = overlayVariants(r);
  if (!variants.length) {
    host.innerHTML = `<div class="overlay-empty"><div class="empty-icon">${icon('map', '', 26)}</div><h3>Değişim haritası yok</h3><p class="muted">Bu sonuç için piksel bazlı değişim haritası üretilmedi (tek yıl seçilmiş olabilir). İki veya daha fazla veri yılını içeren bir aralıkla yeniden çalıştırın.</p></div>`;
    state.currentOverlay = null;
    return;
  }
  if (state.overlayVariant >= variants.length) state.overlayVariant = 0;
  const ov = variants[state.overlayVariant];
  state.currentOverlay = ov;
  const changesHtml = variants.length > 1
    ? `<div class="overlay-changes">${variants.map((v, i) => `<button type="button" class="chip${i === state.overlayVariant ? ' active' : ''}" data-overlay-variant="${i}" aria-pressed="${i === state.overlayVariant}">${esc(v.title || `Değişim ${i + 1}`)}</button>`).join('')}</div>`
    : '';
  host.innerHTML = `${changesHtml}
  <div class="overlay-wrap">
    <div class="overlay-card">
      <div class="overlay-map" id="overlayMapHost"></div>
      <div class="overlay-info">
        <h3>${esc(ov.title || 'Değişim haritası')}</h3>
        ${ov.description ? `<p class="overlay-desc">${esc(ov.description)}</p>` : ''}
        ${overlayLegendHtml(ov)}
        ${statsTableHtml(ov.stats)}
        ${ov.note ? `<div class="overlay-note">${esc(ov.note)}</div>` : ''}
        <div class="overlay-actions">
          <button type="button" class="btn small primary" id="btnOverlaySendMap">${icon('map', '', 15)}<span>Ana haritada göster</span></button>
          <button type="button" class="btn small ghost" id="btnOverlayDownload">${icon('download', '', 15)}<span>PNG indir</span></button>
        </div>
        <p class="hint">Değişim katmanı, ana haritada A katmanının üzerinde gösterilir. Saydamlığı harita araç çubuğundan ayarlayabilirsiniz.</p>
      </div>
    </div>
  </div>`;
  // sekme gizliyken harita oluşturma; sekme açılınca initOverlayMap çağrılır
}

function initOverlayMap() {
  const r = state.result;
  const variants = overlayVariants(r);
  if (!variants.length) return;
  const ov = variants[state.overlayVariant] || variants[0];
  state.currentOverlay = ov;
  const host = $('overlayMapHost');
  if (!host) return;
  if (!state.overlayMap) {
    state.overlayMap = L.map(host, {
      center: [39.0106, 41.9085], zoom: 8, minZoom: 6, maxZoom: 12,
      zoomControl: true, attributionControl: true, maxBoundsViscosity: 0.6,
    });
    state.overlayMap.attributionControl.setPrefix(false);
    if (state.boundary) {
      L.geoJSON(state.boundary, { interactive: false, style: { color: '#f8fafc', weight: 2, opacity: 0.9, fill: false } }).addTo(state.overlayMap);
    }
  }
  if (state.overlayLayer) { try { state.overlayMap.removeLayer(state.overlayLayer); } catch (e) {} state.overlayLayer = null; }
  if (ov.dataUrl && ov.bounds) {
    state.overlayLayer = L.imageOverlay(ov.dataUrl, ov.bounds, { opacity: 0.92, interactive: false });
    state.overlayLayer.addTo(state.overlayMap);
    try { state.overlayMap.fitBounds(ov.bounds, { padding: [10, 10], animate: false }); } catch (e) {}
  }
  setTimeout(() => { try { state.overlayMap.invalidateSize({ pan: false }); } catch (e) {} }, 60);
}

function updateOverlayControls() {
  const has = !!(state.result && overlayVariants(state.result).length);
  $('overlayControls').hidden = !has;
  if (!has) {
    state.overlayOnMap = false;
    if (mapview) mapview.setAnalysisOverlay('A', null);
  }
}

function sendOverlayToMap() {
  const variants = overlayVariants(state.result);
  const ov = variants[state.overlayVariant] || variants[0];
  if (!ov || !ov.dataUrl || !ov.bounds) return;
  state.currentOverlay = ov;
  state.overlayOnMap = true;
  $('chkOverlay').checked = true;
  mapview.setAnalysisOverlay('A', { dataUrl: ov.dataUrl, bounds: ov.bounds, title: ov.title, opacity: Number($('overlayOpacity').value) || 0.9 });
  switchView('map');
  toast('Değişim katmanı ana haritaya eklendi.', 'ok');
}

function renderChartsTab() {
  const r = state.result;
  if (!r || state.chartsRenderedFor === state.jobKey) return;
  const grid = $('chartsGrid');
  if (!grid) return;
  disposeCharts(grid);
  grid.innerHTML = (r.charts || []).map((c, i) => `
    <div class="chart-card card">
      <div class="chart-head"><h3>${esc(c.title || `Grafik ${i + 1}`)}</h3>${c.subtitle ? `<p class="chart-sub">${esc(c.subtitle)}</p>` : ''}</div>
      <div class="chart-host" data-chart-index="${i}"></div>
    </div>`).join('') || '<p class="muted">Grafik verisi yok.</p>';
  $$('.chart-host', grid).forEach((host) => {
    const idx = Number(host.dataset.chartIndex);
    renderChart(host, r.charts[idx]);
  });
  state.chartsRenderedFor = state.jobKey;
}

async function loadReportTab() {
  const host = $('tab-rapor');
  if (!host || !state.result) return;
  if (state.report && state.report.markdown) { renderReportHtml(); return; }
  if (state.reportLoading) return;
  state.reportLoading = true;
  host.innerHTML = `<div class="card"><div class="popup-loading"><span class="spinner small"></span><span>Bilimsel rapor üretiliyor…</span></div><p class="hint">Sayısal bölüm her zaman deterministik motordan gelir. Sunucuda dil modeli anahtarı tanımlıysa değerlendirme bölümü isteğe bağlı olarak eklenir ve raporda belirtilir.</p></div>`;
  try {
    const rep = await getReport(state.jobId);
    state.report = rep;
    renderReportHtml();
  } catch (e) {
    host.innerHTML = `<div class="error-card"><h3>Rapor üretilemedi</h3><p>${esc(e.message)}</p><button type="button" class="btn small primary" id="btnReportRetry">Tekrar dene</button></div>`;
    const b = $('btnReportRetry');
    if (b) b.addEventListener('click', () => { state.reportLoading = false; loadReportTab(); });
  } finally {
    state.reportLoading = false;
  }
}

function renderReportHtml() {
  const host = $('tab-rapor');
  const rep = state.report;
  if (!host || !rep) return;
  const engineBadge = rep.badge || (rep.engine === 'llm+deterministik' ? `LLM + deterministik (${rep.model || ''})` : 'Deterministik motor');
  host.innerHTML = `
    <div class="report-toolbar">
      <div class="rt-left"><span class="badge ${rep.llmConfigured ? 'violet' : 'info'}">${esc(engineBadge)}</span><span class="muted small">${rep.generatedAt ? esc(new Date(rep.generatedAt).toLocaleString('tr-TR')) : ''}</span></div>
      <div class="rt-right">
        <button type="button" class="btn small ghost" id="btnReportCopy">${icon('copy', '', 15)}<span>Kopyala</span></button>
        <button type="button" class="btn small ghost" id="btnReportDownload">${icon('download', '', 15)}<span>.md indir</span></button>
      </div>
    </div>
    <div class="report-body md">${renderMarkdown(rep.markdown || '')}</div>`;
  const copyBtn = $('btnReportCopy');
  if (copyBtn) copyBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(rep.markdown || '');
      toast('Rapor panoya kopyalandı.', 'ok');
    } catch (e) {
      const ta = document.createElement('textarea');
      ta.value = rep.markdown || '';
      document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); toast('Rapor panoya kopyalandı.', 'ok'); }
      catch (err) { toast('Kopyalama başarısız. İndir düğmesini kullanın.', 'bad'); }
      ta.remove();
    }
  });
  const dlBtn = $('btnReportDownload');
  if (dlBtn) dlBtn.addEventListener('click', () => {
    const r = state.result || {};
    const name = `mus-rapor-${r.typeId || state.typeId}-${r.requested ? r.requested.start : state.start}-${r.requested ? r.requested.end : state.end}.md`;
    const blob = new Blob([rep.markdown || ''], { type: 'text/markdown;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  });
}

// ---------- veri yönetimi ----------

function renderUserSummary(idx) {
  const s = (idx && idx.summary) || { total: 0, imagery: 0, viewable: 0, matched: 0 };
  const byTypeText = Object.entries(s.byType || {}).filter(([k]) => k !== 'eslesmeyen')
    .map(([k, v]) => {
      const t = state.catalog ? typeOf(k) : null;
      return `${t ? t.short : k}: ${v}`;
    }).join(' · ');
  $('userSummary').innerHTML = `
    <span class="ms-item">Toplam dosya <b>${s.total}</b></span>
    <span class="ms-item">Görüntü <b>${s.imagery}</b></span>
    <span class="ms-item">Haritada gösterilebilir <b>${s.viewable}</b></span>
    <span class="ms-item">Türle eşleşen <b>${s.matched}</b></span>
    ${byTypeText ? `<span class="ms-item">${esc(byTypeText)}</span>` : ''}
    ${idx && idx.scannedAt ? `<span class="ms-item">Tarama: <b>${esc(new Date(idx.scannedAt).toLocaleString('tr-TR'))}</b></span>` : ''}`;
}

function fileMatchesFilters(f) {
  const q = ($('userSearch').value || '').trim().toLocaleLowerCase('tr-TR');
  const tf = $('userTypeFilter').value;
  const rf = $('userRoleFilter').value;
  if (tf === '__none__' && f.typeId) return false;
  if (tf !== 'all' && tf !== '__none__' && f.typeId !== tf) return false;
  if (rf === 'imagery' && f.role !== 'imagery') return false;
  if (rf === 'viewable' && !f.viewable) return false;
  if (rf === 'sidecar' && f.role !== 'sidecar') return false;
  if (rf === 'other' && !(f.role === 'other')) return false;
  if (q) {
    const hay = [f.name, f.relPath, f.typeName, (f.satellites || []).join(' '), (f.bands || []).join(' '), f.kind].join(' ').toLocaleLowerCase('tr-TR');
    if (!hay.includes(q)) return false;
  }
  return true;
}

function boundsText(f) {
  if (!f.bounds) return '—';
  const b = f.bounds;
  return `${fmtTR(b.west, 2)}–${fmtTR(b.east, 2)} D · ${fmtTR(b.south, 2)}–${fmtTR(b.north, 2)} K`;
}

function renderUserTable() {
  const idx = state.userFiles;
  const files = (idx && idx.files) || [];
  const filtered = files.filter(fileMatchesFilters);
  $('userEmpty').hidden = files.length !== 0;
  $('userTableWrap').hidden = files.length === 0;
  $('userFootNote').textContent = files.length
    ? `${filtered.length} / ${files.length} dosya gösteriliyor. Kataloglama yalnızca okuma yapar; özgün dosyalar değiştirilmez. GeoTIFF dosyaları başlık bilgileriyle listelenir, bu sürümde tarayıcıda katman olarak çizilmez.`
    : '';
  const typeColor = (id) => { const t = state.catalog && id ? typeOf(id) : null; return t ? t.color : '#94a3b8'; };
  $('userTableBody').innerHTML = filtered.map((f) => `
    <tr>
      <td><div class="file-name"><b>${esc(f.name)}</b><small>${esc(f.relPath)} · ${esc(fmtBytes(f.size))}</small></div></td>
      <td><span class="tag" style="--c:${esc(typeColor(f.typeId))}"><i style="background:${esc(typeColor(f.typeId))}"></i>${esc(f.typeName || 'Eşleşmedi')}</span>
        ${f.matchedBy && f.matchedBy.length ? `<div class="cell-sub">${esc(f.matchedBy.join(', '))}${f.confidence ? ` · güven: ${esc(f.confidence)}` : ''}</div>` : ''}</td>
      <td>${f.primaryDate ? esc(f.primaryDate) : (f.primaryYear ? String(f.primaryYear) : '—')}${f.years && f.years.length > 1 ? `<div class="cell-sub">${esc(f.years.join(', '))}</div>` : ''}</td>
      <td>${(f.satellites || []).length ? esc(f.satellites.join(', ')) : '—'}</td>
      <td>${(f.bands || []).length ? esc(f.bands.join(', ')) : (f.samples ? `${f.samples} bant` : '—')}</td>
      <td>${f.dimensions ? `${f.dimensions.width}×${f.dimensions.height}px` : '—'}<div class="cell-sub">${esc(fmtBytes(f.size))}${f.crs ? ` · ${esc(f.crs)}` : ''}</div></td>
      <td>${esc(boundsText(f))}${f.boundsSource ? `<div class="cell-sub">${esc(f.boundsSource)}</div>` : ''}</td>
      <td><div class="cell-actions">
        ${f.viewable ? `<button type="button" class="btn small primary" data-action="view-user" data-id="${esc(f.id)}">Haritada göster</button>` : `<span class="muted small">${esc(f.viewReason || '')}</span>`}
        <a class="btn small ghost" href="${esc(rawFileUrl(f.id))}" target="_blank" rel="noopener">${icon('external', '', 13)}<span>Aç</span></a>
      </div></td>
    </tr>`).join('');
}

async function loadUserFiles() {
  try {
    const idx = await getUserFiles();
    state.userFiles = idx;
    state.dataLoaded = true;
    renderUserSummary(idx);
    renderUserTable();
  } catch (e) {
    toast(`Dosya dizini alınamadı: ${e.message}`, 'bad');
  }
}

async function rescanUserFiles() {
  const btn = $('btnRescanFiles');
  btn.disabled = true;
  try {
    const idx = await scanUserFiles();
    state.userFiles = idx;
    state.dataLoaded = true;
    renderUserSummary(idx);
    renderUserTable();
    toast(`Tarama tamamlandı: ${idx.count} dosya.`, 'ok');
  } catch (e) {
    toast(`Tarama başarısız: ${e.message}`, 'bad');
  } finally {
    btn.disabled = false;
  }
}

async function uploadFiles(fileList) {
  const files = [...fileList];
  if (!files.length) return;
  const queue = $('uploadQueue');
  queue.hidden = false;
  for (const file of files) {
    const item = document.createElement('div');
    item.className = 'uq-item';
    item.innerHTML = `<div class="uq-top"><span class="uq-name">${esc(file.name)}</span><span class="uq-status">Yükleniyor…</span></div><div class="uq-bar"><div class="uq-fill"></div></div>`;
    queue.appendChild(item);
    const fill = item.querySelector('.uq-fill');
    const status = item.querySelector('.uq-status');
    try {
      await uploadUserFile(file, { onProgress: (p) => { fill.style.width = `${Math.round((p || 0) * 100)}%`; } });
      fill.style.width = '100%';
      fill.classList.add('ok');
      status.textContent = 'Tamamlandı';
      item.classList.add('ok');
    } catch (e) {
      fill.classList.add('bad');
      status.textContent = `Hata: ${e.message}`;
      item.classList.add('bad');
    }
  }
  await rescanUserFiles();
  setTimeout(() => { queue.innerHTML = ''; queue.hidden = true; }, 6000);
}

// ---------- çevrimdışı ----------

async function renderOfflineStatus() {
  const grid = $('offlineStatusGrid');
  if (!grid) return;
  const online = navigator.onLine;
  const secure = isSecureContextOk();
  const swOk = secure && 'serviceWorker' in navigator;
  const cacheOk = supportsOfflineCache();
  let storageText = 'Bilinmiyor';
  try {
    const est = await storageEstimate();
    if (est && est.quota) storageText = `${fmtBytes(est.usage)} / ${fmtBytes(est.quota)}`;
  } catch (e) {}
  const card = (cls, ic, title, value, sub) => `<div class="os-card ${cls}"><div class="os-ico">${icon(ic, '', 20)}</div><div><b>${esc(title)}</b><span>${esc(value)}</span>${sub ? `<small>${esc(sub)}</small>` : ''}</div></div>`;
  grid.innerHTML = [
    card(online ? 'ok' : 'bad', online ? 'wifi' : 'wifiOff', 'Bağlantı', online ? 'Çevrimiçi' : 'Çevrimdışı', ''),
    card(swOk ? 'ok' : 'warn', 'refresh', 'Servis çalışanı (SW)', swOk ? 'Destekleniyor' : 'Kullanılamıyor', secure ? '' : 'Yalnızca localhost veya HTTPS güvenli bağlamında çalışır.'),
    card(cacheOk ? 'ok' : 'warn', 'database', 'Karo önbelleği', cacheOk ? 'Destekleniyor' : 'Desteklenmiyor', 'mus-tiles-v1 deposu'),
    card('', 'server', 'Depolama kullanımı', storageText, ''),
  ].join('');
  renderPackages();
}

function fillOfflineSelects() {
  if (!state.catalog) return;
  $('offType').innerHTML = state.catalog.types.map((t) => `<option value="${esc(t.id)}"${t.id === state.typeId ? ' selected' : ''}>${esc(t.name)}</option>`).join('');
  const build = (id, val) => {
    let html = '';
    for (let y = minYear(); y <= maxYear(); y++) html += `<option value="${y}"${y === val ? ' selected' : ''}>${y}</option>`;
    $(id).innerHTML = html; $(id).value = String(val);
  };
  build('offStart', state.start); build('offEnd', state.end);
}

function renderOfflinePlan(plan) {
  const box = $('offlinePlanBox');
  if (!plan) return;
  const rows = Object.entries(plan.bySource || {}).map(([k, v]) => {
    const type = currentType();
    const src = state.catalog ? (type.sources[k] || null) : null;
    const label = src ? src.label : k;
    return `<tr><td>${esc(label)}</td><td>${v} karo</td></tr>`;
  }).join('');
  box.innerHTML = `<table class="op-table">
    <tr><td>Veri türü</td><td>${esc(plan.typeName)}</td></tr>
    <tr><td>Dönem</td><td>${plan.start}–${plan.end}</td></tr>
    <tr><td>Yakınlaştırma</td><td>${plan.z ? `z${plan.z}` : 'analiz düzeyi'}</td></tr>
    ${rows}
  </table>
  <div class="op-total"><span>Toplam karo</span><b>${plan.count}</b></div>
  <p class="hint">Paket, her yıl için kullanılabilir tüm kaynakların karolarını içerir (varsayılan + statik referanslar). Tamamlanan paket tersine çevrimde bu yakınlaştırma düzeyine kadar önbellekten gösterilir.</p>`;
}

function renderPackages() {
  const host = $('offlinePackages');
  if (!host) return;
  const list = listPackages();
  if (!list.length) {
    host.innerHTML = '<p class="muted small pkg-empty">Henüz indirilen çevrimdışı paket yok.</p>';
    return;
  }
  host.innerHTML = `<div class="offline-packages">${list.map((p) => `
    <div class="pkg-item">
      <div class="pkg-top"><b>${esc(p.typeName || p.typeId)}</b><span class="muted small">${esc(p.start)}–${esc(p.end)}${p.z ? ` · z${p.z}` : ''}</span></div>
      <div class="pkg-meta">${p.count} karo${p.failed ? ` · ${p.failed} başarısız` : ''} · ${p.createdAt ? esc(new Date(p.createdAt).toLocaleString('tr-TR')) : ''}</div>
      <div class="pkg-actions"><button type="button" class="btn small ghost danger" data-action="delete-package" data-id="${esc(p.id)}">Sil</button></div>
    </div>`).join('')}</div>`;
}

async function downloadOfflinePlan() {
  const plan = state.offlinePlan;
  if (!plan || !plan.tiles || !plan.tiles.length) return;
  state.offlineAbort = false;
  $('btnOfflineDownload').disabled = true;
  $('btnOfflineCancel').hidden = false;
  $('offlineProgress').hidden = false;
  let cache = null;
  try { cache = await caches.open(CACHE_TILES); }
  catch (e) {
    toast('Tarayıcı önbelleği açılamadı (güvenli bağlam gerekli olabilir).', 'bad');
    $('btnOfflineDownload').disabled = false;
    $('btnOfflineCancel').hidden = true;
    return;
  }
  const total = plan.tiles.length;
  let done = 0; let failed = 0;
  const sourceTimes = {};
  let cursor = 0;
  const worker = async () => {
    while (cursor < total && !state.offlineAbort) {
      const tile = plan.tiles[cursor++];
      const key = `${tile.source}|${tile.time}`;
      sourceTimes[key] = Math.max(sourceTimes[key] || 0, tile.z);
      try {
        const res = await fetch(tile.url, { cache: 'default' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        await cache.put(tile.url, res.clone());
        done++;
      } catch (e) { failed++; }
      const pct = Math.round((done + failed) / total * 100);
      $('offProgressMsg').textContent = `İndiriliyor: ${done + failed}/${total}`;
      $('offProgressPct').textContent = `%${pct}`;
      const fill = $('offlineProgress').querySelector('.progress-fill');
      if (fill) fill.style.width = `${pct}%`;
      $('offProgressDetail').textContent = `${done} başarılı${failed ? ` · ${failed} başarısız` : ''}${state.offlineAbort ? ' · İptal ediliyor…' : ''}`;
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  $('btnOfflineCancel').hidden = true;
  $('btnOfflineDownload').disabled = false;
  if (!state.offlineAbort && done > 0) {
    const pkg = {
      id: packageId({ typeId: plan.typeId, start: plan.start, end: plan.end, z: plan.z }),
      typeId: plan.typeId, typeName: plan.typeName, start: plan.start, end: plan.end, z: plan.z || null,
      count: done + failed, downloaded: done, failed, sourceTimes, createdAt: new Date().toISOString(),
    };
    savePackage(pkg);
    renderPackages();
    renderOfflineStatus();
    toast(`Çevrimdışı paket tamamlandı: ${done} karo${failed ? `, ${failed} başarısız` : ''}.`, failed ? 'warn' : 'ok');
  } else if (state.offlineAbort) {
    toast('İndirme iptal edildi. Kısmi karolar önbellekte tutuluyor; paket kaydedilmedi.', 'warn');
  }
  $('offlineProgress').hidden = true;
}

// ---------- ağ rozeti / yardım / mobil panel ----------

function updateNetBadge(serverOff) {
  const badge = $('netBadge');
  const online = navigator.onLine;
  badge.classList.remove('online', 'offline', 'server-off');
  if (serverOff) { badge.classList.add('server-off'); badge.querySelector('.net-text').textContent = 'Sunucu kapalı (son katalog)'; }
  else if (!online) { badge.classList.add('offline'); badge.querySelector('.net-text').textContent = 'Çevrimdışı'; }
  else { badge.classList.add('online'); badge.querySelector('.net-text').textContent = 'Çevrimiçi'; }
}

function openMobilePanel() {
  $('controlPanel').classList.add('open');
  $('controlsBackdrop').hidden = false;
  document.body.classList.add('no-scroll');
}
function closeMobilePanel() {
  $('controlPanel').classList.remove('open');
  $('controlsBackdrop').hidden = true;
  document.body.classList.remove('no-scroll');
}

function openHelp() { $('helpModal').hidden = false; document.body.classList.add('no-scroll'); }
function closeHelp() { $('helpModal').hidden = true; document.body.classList.remove('no-scroll'); }

// ---------- olay bağlama ----------

function bindEvents() {
  // sekmeler
  $$('.nav-btn').forEach((b) => b.addEventListener('click', () => switchView(b.dataset.view)));

  // yardım
  $('btnHelp').addEventListener('click', openHelp);
  $$('[data-close-help]').forEach((el) => el.addEventListener('click', closeHelp));
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closeHelp(); closeMobilePanel(); } });

  // mobil panel
  $('btnOpenControls').addEventListener('click', openMobilePanel);
  $('btnCloseControls').addEventListener('click', closeMobilePanel);
  $('controlsBackdrop').addEventListener('click', closeMobilePanel);

  // yıl aralığı
  $('startYear').addEventListener('change', (e) => {
    state.start = Number(e.target.value);
    if (state.start > state.end) state.end = state.start;
    refreshSelection();
    fillOfflineSelects();
  });
  $('endYear').addEventListener('change', (e) => {
    state.end = Number(e.target.value);
    if (state.end < state.start) state.start = state.end;
    refreshSelection();
    fillOfflineSelects();
  });
  $$('#presetRow .chip').forEach((c) => c.addEventListener('click', () => {
    state.start = Number(c.dataset.start); state.end = Number(c.dataset.end);
    refreshSelection({ resetYears: true });
    fillOfflineSelects();
  }));

  // veri türleri (olay delegasyonu)
  $('typeGrid').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-type]');
    if (!btn) return;
    state.typeId = btn.dataset.type;
    state.sourceA = null; state.sourceB = null;
    refreshSelection({ resetYears: true });
  });

  // yıl seçimi A/B
  const yearChanged = (pane, value) => {
    const y = Number(value);
    if (pane === 'A') { state.yearA = y; state.sourceA = null; } else { state.yearB = y; state.sourceB = null; }
    applyPane(pane);
  };
  $('yearASelect').addEventListener('change', (e) => yearChanged('A', e.target.value));
  $('yearBSelect').addEventListener('change', (e) => yearChanged('B', e.target.value));
  $('yearASlider').addEventListener('input', (e) => yearChanged('A', e.target.value));
  $('yearBSlider').addEventListener('input', (e) => yearChanged('B', e.target.value));

  // Zaman çubuğu: sürükleyerek A yılını değiştir (seçili kaynak korunur)
  $('timeScrub').addEventListener('input', (e) => {
    const y = Number(e.target.value);
    if (Number.isInteger(y) && y !== state.yearA) {
      state.yearA = y;
      applyPane('A');
    }
  });
  $('btnYearPrev').addEventListener('click', () => {
    if (state.yearA > state.start) { state.yearA -= 1; applyPane('A'); }
  });
  $('btnYearNext').addEventListener('click', () => {
    if (state.yearA < state.end) { state.yearA += 1; applyPane('A'); }
  });

  // Harita türü seçim kutusu (zaman çubuğunun altı): türü değiştirir, yılı korur
  const typeSel = $('timeScrubTypeSelect');
  if (typeSel) typeSel.addEventListener('change', (e) => {
    if (!typeOf(e.target.value) || e.target.value === state.typeId) return;
    state.typeId = e.target.value;
    state.sourceA = null;
    state.sourceB = null;
    refreshSelection();
  });

  // karşılaştırma
  $('btnCompare').addEventListener('click', () => setCompare(!state.compare));

  // kaynak çipleri + yıl notu düğmeleri + boş harita düğmeleri (delegasyon)
  document.addEventListener('click', (e) => {
    const chip = e.target.closest('[data-source]');
    if (chip) {
      const pane = chip.dataset.pane;
      if (pane === 'A') state.sourceA = chip.dataset.source; else state.sourceB = chip.dataset.source;
      applyPane(pane);
      return;
    }
    const gotoBtn = e.target.closest('[data-goto-year]');
    if (gotoBtn) {
      const pane = gotoBtn.dataset.gotoPane || 'A';
      const y = Number(gotoBtn.dataset.gotoYear);
      if (pane === 'A') { state.yearA = y; state.sourceA = null; } else { state.yearB = y; state.sourceB = null; }
      applyPane(pane);
      return;
    }
    if (e.target.closest('[data-open-research]')) { switchView('research'); return; }
    const ovBtn = e.target.closest('[data-overlay-variant]');
    if (ovBtn) {
      state.overlayVariant = Number(ovBtn.dataset.overlayVariant);
      renderOverlayTab(state.result);
      initOverlayMap();
      bindOverlayTabActions();
      return;
    }
    const viewUser = e.target.closest('[data-action="view-user"]');
    if (viewUser) { showUserFileOnMap(viewUser.dataset.id); return; }
    const delPkg = e.target.closest('[data-action="delete-package"]');
    if (delPkg) {
      removePackage(delPkg.dataset.id);
      renderPackages();
      toast('Paket kaydı silindi. (Önbellekteki karolar “Önbelleği temizle” ile kaldırılır.)', 'ok');
      return;
    }
  });

  // araştırma başlat
  $('btnAnalyze').addEventListener('click', () => startResearch(false));
  $('btnAnalyzeEmpty').addEventListener('click', () => startResearch(false));
  $('btnRerun').addEventListener('click', () => startResearch(true));
  $('btnBackToMap').addEventListener('click', () => switchView('map'));

  // araştırma sekmeleri
  $('researchTabs').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-tab]');
    if (!btn) return;
    $$('#researchTabs .tab-btn').forEach((b) => {
      const on = b === btn;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', String(on));
    });
    ['ozet', 'grafikler', 'tablolar', 'harita', 'rapor'].forEach((t) => {
      $('tab-' + t).hidden = t !== btn.dataset.tab;
    });
    if (btn.dataset.tab === 'grafikler') renderChartsTab();
    if (btn.dataset.tab === 'harita') { initOverlayMap(); bindOverlayTabActions(); }
    if (btn.dataset.tab === 'rapor') loadReportTab();
  });

  // değişim katmanı araçları
  $('chkOverlay').addEventListener('change', (e) => {
    state.overlayOnMap = e.target.checked;
    if (!state.overlayOnMap) mapview.setAnalysisOverlay('A', null);
    else sendOverlayToMap();
  });
  $('overlayOpacity').addEventListener('input', (e) => mapview.setAnalysisOpacity('A', Number(e.target.value)));

  // taban harita türü (uydu verisi / normal / arazi)
  $('baseMapSelect').addEventListener('change', (e) => {
    state.baseStyle = e.target.value;
    if (mapview) mapview.setBaseStyle(state.baseStyle);
    persist();
  });

  // sığdır
  $('btnFit').addEventListener('click', () => mapview.fitAll());

  // veri yönetimi
  $('btnRescanFiles').addEventListener('click', rescanUserFiles);
  $('userSearch').addEventListener('input', debounce(renderUserTable, 180));
  $('userTypeFilter').addEventListener('change', renderUserTable);
  $('userRoleFilter').addEventListener('change', renderUserTable);

  const dz = $('dropzone');
  const fi = $('fileInput');
  dz.addEventListener('click', () => fi.click());
  dz.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fi.click(); } });
  fi.addEventListener('change', () => { uploadFiles(fi.files); fi.value = ''; });
  ['dragenter', 'dragover'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add('dragover'); }));
  ['dragleave', 'drop'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove('dragover'); }));
  dz.addEventListener('drop', (e) => { if (e.dataTransfer && e.dataTransfer.files.length) uploadFiles(e.dataTransfer.files); });

  // çevrimdışı
  $('btnOfflinePlan').addEventListener('click', async () => {
    const typeId = $('offType').value;
    const start = Number($('offStart').value);
    const end = Number($('offEnd').value);
    const zRaw = $('offZoom').value;
    const z = zRaw ? Number(zRaw) : null;
    $('btnOfflinePlan').disabled = true;
    try {
      const plan = await getOfflinePlan({ typeId, start, end, z });
      state.offlinePlan = plan;
      renderOfflinePlan(plan);
      $('btnOfflineDownload').disabled = !plan.tiles || !plan.tiles.length;
      toast(`Plan hazır: ${plan.count} karo.`, 'ok');
    } catch (e) {
      toast(`Plan hesaplanamadı: ${e.message}`, 'bad');
    } finally {
      $('btnOfflinePlan').disabled = false;
    }
  });
  $('btnOfflineDownload').addEventListener('click', downloadOfflinePlan);
  $('btnOfflineCancel').addEventListener('click', () => { state.offlineAbort = true; });
  $('btnClearTiles').addEventListener('click', async () => {
    try {
      await caches.delete(CACHE_TILES);
      for (const p of listPackages()) removePackage(p.id);
      renderPackages(); renderOfflineStatus();
      toast('Karo önbelleği ve paket kayıtları temizlendi.', 'ok');
    } catch (e) {
      toast(`Temizleme başarısız: ${e.message}`, 'bad');
    }
  });

  // ağ durumu
  window.addEventListener('online', () => { updateNetBadge(false); renderOfflineStatus(); });
  window.addEventListener('offline', () => { updateNetBadge(false); renderOfflineStatus(); });
}

function bindOverlayTabActions() {
  const send = $('btnOverlaySendMap');
  if (send && !send._bound) { send._bound = true; send.addEventListener('click', sendOverlayToMap); }
  const dl = $('btnOverlayDownload');
  if (dl && !dl._bound) {
    dl._bound = true;
    dl.addEventListener('click', () => {
      const ov = state.currentOverlay;
      if (!ov || !ov.dataUrl) return;
      const a = document.createElement('a');
      a.href = ov.dataUrl;
      a.download = 'mus-degisim-haritasi.png';
      document.body.appendChild(a); a.click(); a.remove();
    });
  }
}

function showUserFileOnMap(id) {
  const idx = state.userFiles;
  const f = idx && idx.files.find((x) => x.id === id);
  if (!f || !f.viewable || !f.bounds) { toast('Bu dosya haritada gösterilemiyor.', 'warn'); return; }
  mapview.setUserOverlay('A', {
    url: rawFileUrl(f.id),
    bounds: f.bounds,
    name: f.name,
    meta: `${f.typeName || ''}${f.primaryDate ? ` · ${f.primaryDate}` : ''}${f.boundsSource ? ` · ${f.boundsSource}` : ''}`,
  });
  switchView('map');
  try {
    mapview.maps.A.fitBounds([[f.bounds.south, f.bounds.west], [f.bounds.north, f.bounds.east]], { animate: false, padding: [12, 12] });
  } catch (e) {}
  toast(`“${f.name}” haritada gösteriliyor (yerel dosya; özgün hâli değiştirilmedi).`, 'ok');
}

// ---------- başlatma ----------

function initMap() {
  mapview = new MapView({
    mapAEl: $('mapA'), mapBEl: $('mapB'),
    onPointClick,
    onTileActivity: ({ loading, error }) => {
      $('mapLoading').hidden = !loading;
      if (error) {
        const notice = $('mapNotice');
        notice.hidden = false;
        notice.className = 'map-notice bad';
        notice.textContent = 'Bazı uydu karoları yüklenemedi (bağlantı veya veri aralığı). Yakınlaştırmayı azaltmayı deneyin.';
        clearTimeout(state.tileNoticeTimer);
        state.tileNoticeTimer = setTimeout(() => { notice.hidden = true; }, 5000);
      }
    },
  });
  mapview.init();
  if (state.boundary) mapview.setBoundary(state.boundary);
  mapview.setBaseStyle(state.baseStyle);
}

async function restoreResultJob() {
  const ui = loadUiState() || {};
  if (!ui.jobId) return;
  state.jobId = ui.jobId;
  try {
    const job = await getJob(state.jobId);
    if (job.status === 'done' && job.hasResult) {
      const result = await getJobResult(state.jobId);
      state.result = result;
      state.jobKey = `${result.typeId}_${result.requested.start}_${result.requested.end}`;
      renderResearch();
      return;
    }
    if (job.status === 'queued' || job.status === 'running') {
      showResearchProgress(true, job.message || 'Analiz sürüyor…');
      $('researchEmpty').hidden = true;
      $('researchPanel').hidden = false;
      $('researchContent').hidden = true;
      switchView('research');
      pollJob();
      return;
    }
    if (job.status === 'error') {
      state.jobId = null;
    }
  } catch (e) {
    state.jobId = null;
  }
}

async function boot(retry = false) {
  const bootEl = $('boot');
  bootEl.hidden = false;
  bootEl.style.display = '';
  $('bootRetry').hidden = true;
  $('bootMsg').textContent = retry ? 'Yeniden bağlanılıyor…' : 'Veri kataloğu ve uydu gözlem tarihleri yükleniyor…';
  try {
    const { cat, offlineFallback } = await loadCatalog();
    state.catalog = cat;
    state.offlineFallback = offlineFallback;
    updateNetBadge(offlineFallback);

    // tercihler (varsa)
    const prefs = loadPrefs() || {};
    if (prefs.typeId && typeOf(prefs.typeId)) state.typeId = prefs.typeId;
    if (Number.isInteger(prefs.start)) state.start = Math.min(maxYear(), Math.max(minYear(), prefs.start));
    if (Number.isInteger(prefs.end)) state.end = Math.min(maxYear(), Math.max(minYear(), prefs.end));
    if (state.start > state.end) { const t = state.start; state.start = state.end; state.end = t; }
    if (Number.isInteger(prefs.yearA)) state.yearA = prefs.yearA;
    if (Number.isInteger(prefs.yearB)) state.yearB = prefs.yearB;
    if (prefs.sourceA) state.sourceA = prefs.sourceA;
    if (prefs.sourceB) state.sourceB = prefs.sourceB;
    if (['data', 'osm', 'topo'].includes(prefs.baseStyle)) state.baseStyle = prefs.baseStyle;
    const baseSel = $('baseMapSelect');
    if (baseSel) baseSel.value = state.baseStyle;
    const wantCompare = !!prefs.compare;

    try { state.boundary = await loadBoundary(); } catch (e) { state.boundary = null; }

    // veri türü filtresi seçenekleri
    $('userTypeFilter').innerHTML = `<option value="all">Tüm veri türleri</option>` +
      cat.types.map((t) => `<option value="${esc(t.id)}">${esc(t.name)}</option>`).join('') +
      `<option value="__none__">Eşleşmeyenler</option>`;
    fillMapTypeSelect();

    fillOfflineSelects();
    syncRangeSelects();

    initMap();
    const ui = loadUiState() || {};

    refreshSelection({ resetYears: false });
    if (wantCompare) setCompare(true);

    bootEl.hidden = true;
    bootEl.style.display = 'none';

    if (offlineFallback) toast('Sunucuya ulaşılamadı; son kaydedilen katalog kullanılıyor. Karolar yalnızca önceden indirilmişse görüntülenir.', 'warn');

    // kayıtlı analiz sonucunu/işini geri yükle
    await restoreResultJob();
    if (ui.view && ui.view !== 'map' && ['research', 'data', 'offline'].includes(ui.view)) {
      switchView(ui.view);
    } else if (state.result) {
      // sonuç var ama görünüm haritada kaldı — araştırma sekmesinde badge ile işaretle
      $('navResearchDot').hidden = false;
    }
    renderOfflineStatus();
  } catch (e) {
    $('bootMsg').textContent = `Sunucuya ulaşılamadı: ${e.message} Sunucunun çalıştığından emin olun (npm start), sonra tekrar deneyin.`;
    $('bootRetry').hidden = false;
    updateNetBadge(true);
  }
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  if (!isSecureContextOk()) return;
  navigator.serviceWorker.register('/sw.js').catch((e) => {
    console.warn('[mus] Servis çalışanı kaydedilemedi:', e && e.message);
  });
}

async function init() {
  hydrateIcons(document);
  bindEvents();
  $('bootRetry').addEventListener('click', () => boot(true));
  registerServiceWorker();
  // sağlık kontrolü (ağ rozeti)
  getHealth().then(() => updateNetBadge(false)).catch(() => updateNetBadge(true));
  await boot(false);
}

init().catch((e) => {
  console.error('[mus] Başlatma hatası:', e);
  const msg = $('bootMsg');
  if (msg) msg.textContent = 'Uygulama başlatılamadı: ' + (e && e.message ? e.message : String(e));
  const retry = $('bootRetry');
  if (retry) retry.hidden = false;
});
