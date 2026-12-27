'use strict';
/**
 * İstemci kataloğu: veri türleri, kaynaklar, yıl durumları, lejantlar ve
 * çözümlenmiş OPERA gözlem tarihleri. `/api/catalog` bu yapıyı döndürür.
 */
const pkg = require('../package.json');
const { TYPES, SOURCES, YEARS, PROVINCE, OPERA_DATES } = require('./config');
const { legendForSource } = require('./colormaps');
const { timeForSource } = require('./gibs');
const { resolveSourceKey, yearStatus, dataYears, AREA_KM2, AREA_NOTE } = require('./analysis/common');

// Sözlüksel renk haritası olmayan (renklendirilmiş RGB) kaynaklar için açıklayıcı lejant
const CUSTOM_LEGENDS = {
  bmarble: {
    type: 'gradient',
    title: 'VIIRS Black Marble',
    unit: 'parlaklık (0–255)',
    decimals: 0,
    min: 0,
    max: 255,
    stops: [
      { value: 0, hex: '#050b1c' },
      { value: 64, hex: '#1e3a8a' },
      { value: 128, hex: '#b45309' },
      { value: 192, hex: '#fbbf24' },
      { value: 255, hex: '#fff7d6' },
    ],
    note: 'GIBS Black Marble renklendirilmiş kompoziti; renkler ışık parlaklığına göre sıcak tonlara geçer. Görsel ölçek yaklaşıktır, analiz parlaklık (luminans) üzerinden yapılır.',
    entries: [],
  },
};

function serializeSource(key) {
  const s = SOURCES[key];
  return {
    key,
    label: s.label,
    shortLabel: s.shortLabel,
    layer: s.layer,
    ext: s.ext,
    kind: s.kind,
    unit: s.unit,
    periodLabel: s.periodLabel,
    dateRule: s.dateRule,
    years: s.years.slice(),
    yearRange: [s.years[0], s.years[s.years.length - 1]],
    static: !!s.static,
    zMax: s.zMax,
    zAnalysis: s.zAnalysis,
    satellite: s.satellite,
    sensor: s.sensor,
    product: s.product,
    resolution: s.resolution,
    bands: s.bands,
    note: s.note || null,
    license: s.license,
    legend: legendForSource(key) || CUSTOM_LEGENDS[key] || null,
  };
}

/** Bir yıl için haritada seçilebilecek kaynaklar (varsayılan ilk sırada) */
function availableForYear(type, y) {
  const def = resolveSourceKey(type.id, y);
  const out = [];
  const add = (k) => {
    if (k && !out.includes(k)) out.push(k);
  };
  if (def) add(def);
  for (const k of type.sources) {
    const s = SOURCES[k];
    if (!s) continue;
    if (!s.static && s.years.includes(y)) add(k);
  }
  // Statik referanslar: ürünün kapsadığı ilk yıldan günümüze kadar seçilebilir
  for (const k of type.sources) {
    const s = SOURCES[k];
    if (s && s.static && y >= s.years[0]) add(k);
  }
  return { def, available: out };
}

function buildCatalog({ opera = null, power = null, reportEngine = null } = {}) {
  const types = TYPES.map((t) => {
    const sources = {};
    for (const k of t.sources) sources[k] = serializeSource(k);

    const data = dataYears(t.id);
    const staticYears = [];
    const missing = [];
    const map = {};
    for (let y = YEARS.min; y <= YEARS.max; y++) {
      const st = yearStatus(t.id, y);
      if (st === 'static') staticYears.push(y);
      else if (st === 'none') missing.push(y);
      const { def, available } = availableForYear(t, y);
      const times = {};
      for (const k of available) {
        try {
          times[k] = timeForSource(k, y);
        } catch (e) {
          times[k] = 'default';
        }
      }
      map[String(y)] = { default: def, status: st, available, times };
    }
    let dMin = null;
    let dMax = null;
    for (let y = YEARS.min; y <= YEARS.max; y++) {
      if (map[String(y)].available.length) {
        if (dMin === null) dMin = y;
        dMax = y;
      }
    }
    return {
      id: t.id,
      name: t.name,
      short: t.short,
      icon: t.icon,
      color: t.color,
      tagline: t.tagline,
      description: t.description,
      analysis: {
        engine: t.analysis.engine,
        title: t.analysis.title,
        metricLabel: t.analysis.metricLabel,
        unit: t.analysis.unit,
        series: t.analysis.series,
      },
      sources,
      years: { data, static: staticYears, missing },
      map,
      domain: { min: dMin, max: dMax },
    };
  });

  const operaDates = {};
  for (const [y, info] of Object.entries(opera && opera.years ? opera.years : {})) {
    if (info && info.ok && info.date) operaDates[y] = info.date;
  }
  for (const [y, d] of Object.entries(OPERA_DATES)) if (!operaDates[y]) operaDates[y] = d;

  return {
    app: {
      name: 'MUŞ ZAMAN MAKİNESİ',
      subtitle: 'Uydu Verileriyle Coğrafi Değişim Araştırması',
      version: pkg.version,
      province: PROVINCE,
      years: { min: YEARS.min, max: YEARS.max, defaultStart: YEARS.defaultStart, defaultEnd: YEARS.defaultEnd },
      areaKm2: AREA_KM2,
      areaNote: AREA_NOTE,
      tileUrlTemplate: '/api/tile/{source}/{time}/{z}/{x}/{y}',
    },
    types,
    operaDates,
    operaInfo: (opera && opera.years) || {},
    operaScannedAt: opera ? opera.scannedAt : null,
    power: power ? { fetchedAt: power.fetchedAt, fromCache: power.fromCache, stale: power.stale } : null,
    reportEngine,
    generatedAt: new Date().toISOString(),
  };
}

module.exports = { buildCatalog };
