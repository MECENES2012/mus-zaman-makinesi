'use strict';
/**
 * Analiz motorlarının ortak yardımcıları: kaynak çözümleme, yıl aralığı seçimi,
 * karo örnekleme sarmalayıcıları, değişim haritası (PNG) üretimi, biçimlendirme.
 */
const { PNG } = require('pngjs');
const { TYPES_BY_ID, SOURCES, PROVINCE, YEARS } = require('../config');
const { getGrid } = require('../raster');
const { timeForSource, prefetch } = require('../gibs');
const { getColormap } = require('../colormaps');
const { loadGridTiles, extractContinuous, extractClasses, extractRgbPixels } = require('../sample');
const { fmtTr, signedTr } = require('../util');

function typeOf(typeId) {
  const t = TYPES_BY_ID[typeId];
  if (!t) throw new Error(`Bilinmeyen veri türü: ${typeId}`);
  return t;
}

/** Yıl için varsayılan kaynak anahtarı (yoksa null) */
function resolveSourceKey(typeId, year) {
  const t = typeOf(typeId);
  const k = t.resolver(year);
  return k && SOURCES[k] ? k : null;
}

/** Yıla özgü (statik olmayan) veri içeren yıllar */
function dataYears(typeId) {
  const t = typeOf(typeId);
  const out = [];
  for (let y = YEARS.min; y <= YEARS.max; y++) {
    const k = t.resolver(y);
    if (k && SOURCES[k] && !SOURCES[k].static) out.push(y);
  }
  return out;
}

/** Haritada gösterilebilen tüm yıllar (statik referanslar dahil) */
function mapYears(typeId) {
  const t = typeOf(typeId);
  const out = [];
  for (let y = YEARS.min; y <= YEARS.max; y++) {
    const k = t.resolver(y);
    if (k && SOURCES[k]) out.push(y);
  }
  return out;
}

/** 'data' | 'static' | 'none' */
function yearStatus(typeId, year) {
  const k = resolveSourceKey(typeId, year);
  if (!k) return 'none';
  return SOURCES[k].static ? 'static' : 'data';
}

/**
 * İstenen [start, end] aralığında yıla özgü veri bulunan yılları seçer.
 * Aralıkta hiç veri yoksa en yakın veri yılına düşer ve bunu işaretler.
 */
function pickDataYears(typeId, start, end) {
  const dy = dataYears(typeId);
  const inRange = dy.filter((y) => y >= start && y <= end);
  if (inRange.length) {
    return { effStart: inRange[0], effEnd: inRange[inRange.length - 1], years: inRange, fallback: false };
  }
  if (!dy.length) return { effStart: null, effEnd: null, years: [], fallback: true };
  const mid = (start + end) / 2;
  let best = dy[0];
  let bd = Infinity;
  for (const y of dy) {
    const d = Math.abs(y - mid);
    if (d < bd) {
      bd = d;
      best = y;
    }
  }
  return { effStart: best, effEnd: best, years: [best], fallback: true };
}

/** Sonuç ve rapor için aralık/eksik yıl özeti */
function rangeInfo(typeId, requested, pick) {
  const { start, end } = requested;
  const missing = [];
  const staticRef = [];
  const dataInRange = [];
  for (let y = start; y <= end; y++) {
    const st = yearStatus(typeId, y);
    if (st === 'none') missing.push(y);
    else if (st === 'static') staticRef.push(y);
    else dataInRange.push(y);
  }
  return {
    requested: { start, end },
    start: pick.effStart,
    end: pick.effEnd,
    fallback: pick.fallback,
    dataYearsInRange: dataInRange,
    staticReferenceYears: staticRef,
    missingYears: missing,
    analyzedYears: pick.years.slice(),
  };
}

/** [1986, 1987, 1991, ...] -> "1986, 1987, 1991–1997" */
function compactYears(years) {
  if (!years || !years.length) return '';
  const parts = [];
  let a = years[0];
  let b = years[0];
  for (let i = 1; i <= years.length; i++) {
    if (years[i] === b + 1) {
      b = years[i];
    } else {
      parts.push(a === b ? `${a}` : b === a + 1 ? `${a}, ${b}` : `${a}–${b}`);
      a = years[i];
      b = years[i];
    }
  }
  return parts.join(', ');
}

// ---------- Örnekleme sarmalayıcıları ----------

async function continuousValues(sourceKey, year, z, opts = {}) {
  const src = SOURCES[sourceKey];
  const lut = getColormap(src.colormap);
  const time = timeForSource(sourceKey, year);
  const grid = getGrid(z);
  const images = await loadGridTiles(grid, sourceKey, time);
  const ex = extractContinuous(grid, grid.tiles, images, lut, {
    tolerance: src.jpegTolerance || 0,
    alphaZeroValue: opts.alphaZeroValue,
  });
  return { grid, time, lut, ...ex };
}

async function classValues(sourceKey, year, z, opts = {}) {
  const src = SOURCES[sourceKey];
  const lut = getColormap(src.colormap);
  const time = timeForSource(sourceKey, year);
  const grid = getGrid(z);
  const images = await loadGridTiles(grid, sourceKey, time);
  const ex = extractClasses(grid, grid.tiles, images, lut, { tolerance: src.jpegTolerance || 0 });
  return { grid, time, lut, ...ex };
}

async function rgbValues(sourceKey, year, z) {
  const time = timeForSource(sourceKey, year);
  const grid = getGrid(z);
  const images = await loadGridTiles(grid, sourceKey, time);
  return { grid, time, ...extractRgbPixels(grid, grid.tiles, images) };
}

/** Yıllar × karolar için toplu ön indirme listesi üretir */
function tileRequestsForYears(typeId, years, zOverride) {
  const reqs = [];
  for (const year of years) {
    const key = resolveSourceKey(typeId, year);
    if (!key) continue;
    resolveSourceKey;
    const src = SOURCES[key];
    const z = zOverride || src.zAnalysis;
    const grid = getGrid(z);
    const time = timeForSource(key, year);
    for (const t of grid.tiles) reqs.push({ key, time, z, x: t.tx, y: t.ty });
  }
  return reqs;
}

/** İlerleme bildirimli ön indirme: ağırlıklı olarak 0..1 arası oran döndürür */
async function prefetchWithProgress(requests, { concurrency = 6, onProgress, from = 0, to = 0.7 } = {}) {
  let lastEmit = 0;
  return prefetch(requests, {
    concurrency,
    onProgress: (done, total) => {
      const now = Date.now();
      if (!onProgress) return;
      if (done !== total && now - lastEmit < 250) return;
      lastEmit = now;
      onProgress(from + ((to - from) * done) / Math.max(1, total));
    },
  });
}

// ---------- Değişim haritası ----------

/**
 * Grid üzerinde piksel başına renk üreten fonksiyonla PNG kaplama resmi oluşturur.
 * colorAt(i) → [r,g,b,a] veya null (saydam).
 */
function renderOverlay(grid, colorAt) {
  const png = new PNG({ width: grid.width, height: grid.height });
  png.data.fill(0);
  const rx = grid.rect.tx0;
  const ry = grid.rect.ty0;
  let painted = 0;
  for (let i = 0; i < grid.count; i++) {
    const c = colorAt(i);
    if (!c) continue;
    const px = ((grid.gx[i] >> 8) - rx) * 256 + (grid.gx[i] & 255);
    const py = ((grid.gy[i] >> 8) - ry) * 256 + (grid.gy[i] & 255);
    const p = (py * grid.width + px) * 4;
    png.data[p] = c[0];
    png.data[p + 1] = c[1];
    png.data[p + 2] = c[2];
    png.data[p + 3] = c[3];
    painted++;
  }
  const buf = PNG.sync.write(png, { colorType: 6, deflateLevel: 9 });
  return { dataUrl: 'data:image/png;base64,' + buf.toString('base64'), painted, width: grid.width, height: grid.height };
}

/**
 * Izgara (diverging) renk: fark 0 → saydam; |fark| arttıkça renk koyulaşır ve opaklaşır.
 * neg: azalma/serinleme rengi, pos: artış/ısınma rengi
 */
function rampColor(diff, scale, neg, pos) {
  if (!Number.isFinite(diff) || diff === 0) return null;
  const t = Math.min(1, Math.abs(diff) / scale);
  const c = diff > 0 ? pos : neg;
  const k = 0.4 + 0.6 * t;
  const alpha = Math.round(70 + 165 * t);
  return [Math.round(255 - (255 - c[0]) * k), Math.round(255 - (255 - c[1]) * k), Math.round(255 - (255 - c[2]) * k), alpha];
}

function overlayMeta(grid, { title, description, legend, stats, note }) {
  return {
    title,
    description,
    legend,
    stats,
    note,
    bounds: grid.bounds,
    zoom: grid.z,
    width: grid.width,
    height: grid.height,
    ...legendImage(legend),
  };
}

/** Lejanttan gradyan CSS'i için ek alanlar (istemci de aynı mantığı kurabilir) */
function legendImage() {
  return {};
}

// ---------- Biçimlendirme ----------

function fNum(v, d = 2) {
  return fmtTr(v, d);
}
function fSigned(v, d = 2) {
  return signedTr(v, d);
}
function fPct(v, d = 1) {
  return v === null || v === undefined || Number.isNaN(v) ? '—' : `%${fmtTr(v, d)}`;
}
function deltaText(v, d = 2, unit = '') {
  const s = signedTr(v, d);
  return unit ? `${s} ${unit}` : s;
}
/** Yüzde puan farkı: "+3,2 puan" */
function fDeltaPp(v, d = 1) {
  if (v === null || v === undefined || Number.isNaN(v)) return '—';
  return `${signedTr(v, d)} puan`;
}

function describeSource(key, usedFor) {
  const s = SOURCES[key];
  return {
    key,
    label: s.label,
    shortLabel: s.shortLabel,
    layer: s.layer,
    provider: s.satellite,
    sensor: s.sensor,
    product: s.product,
    resolution: s.resolution,
    bands: s.bands,
    periodLabel: s.periodLabel,
    license: s.license,
    note: s.note || null,
    usedFor: usedFor || null,
    gibsUrl: `https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/${s.layer}/default/`,
    years: s.years,
  };
}

const AREA_KM2 = 8795.7;
const AREA_NOTE = `Muş il sınırı (geoBoundaries gbOpen TUR ADM1, ${PROVINCE.name} TR-49) içinde hesaplanan küresel alan ≈ ${fmtTr(AREA_KM2, 0)} km².`;

module.exports = {
  typeOf,
  resolveSourceKey,
  dataYears,
  mapYears,
  yearStatus,
  pickDataYears,
  rangeInfo,
  compactYears,
  continuousValues,
  classValues,
  rgbValues,
  tileRequestsForYears,
  prefetchWithProgress,
  renderOverlay,
  rampColor,
  overlayMeta,
  fNum,
  fSigned,
  fPct,
  deltaText,
  fDeltaPp,
  describeSource,
  AREA_KM2,
  AREA_NOTE,
};
