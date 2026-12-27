'use strict';
/**
 * NASA GIBS renk haritalarının (colormap XML) ayrıştırılması.
 *
 * GIBS, bilimsel raster katmanlarını renk haritasıyla renklendirilmiş PNG/JPEG
 * karoları hâlinde sunar. Bu modül renk → değer/sınıf eşlemesini (LUT) kurar;
 * analiz motoru karolardan okunan pikselleri bu LUT ile sayısal değere çevirir.
 * Eşleme, GIBS'in resmî colormap dosyalarına birebir dayanır.
 */
const fs = require('fs');
const path = require('path');
const { SOURCES, CLASS_LABELS_TR } = require('./config');

const CM_DIR = path.join(__dirname, '..', 'data', 'colormaps');

const RULES = {
  MODIS_L3_NDVI: { kind: 'continuous', attr: 'value', unit: 'NDVI', decimals: 2, legendRange: [0, 1] },
  Landsat_WELD_NDVI_Global_Annual: { kind: 'continuous', attr: 'value', unit: 'NDVI', decimals: 2, legendRange: [-0.1, 0.9] },
  MODIS_Land_Surface_Temp: { kind: 'continuous', attr: 'value', kelvin: true, unit: '°C', decimals: 1, legendRange: [-25, 60] },
  MERRA2_2m_Air_Temperature_Monthly: { kind: 'continuous', attr: 'value', kelvin: true, unit: '°C', decimals: 1, legendRange: [-40, 45] },
  MODIS_NDSI_Snow_Cover: { kind: 'continuous', attr: 'value', unit: '%', decimals: 0, legendRange: [0, 100] },
  VIIRS_SNPP_DayNightBand_ENCC: { kind: 'continuous', attr: 'sourceValue', unit: 'indeks', decimals: 0, legendRange: [0, 60] },
  MODIS_IGBP_Land_Cover_Type: { kind: 'classification' },
  OPERA_Dynamic_Surface_Water_Extent: { kind: 'classification' },
  'Landsat_Human_Built-up_And_Settlement_Extent': { kind: 'classification' },
  MODIS_Land_Water_Mask: { kind: 'classification' },
};

// Sınıflandırma lejantlarında gösterilmeyecek "veri yok" sınıfları
const HIDDEN_CLASSES = new Set(['No Data', 'NoData/Cloud/Shadow', 'Unclassified', 'Fill']);

const cache = new Map();

function parseAttrs(str) {
  const out = {};
  const re = /([\w:-]+)="([^"]*)"/g;
  let m;
  while ((m = re.exec(str))) out[m[1]] = m[2];
  return out;
}

function parseRange(str) {
  if (str === undefined || str === null) return null;
  const s = String(str).trim();
  if (/^-?\d+(\.\d+)?$/.test(s)) return [Number(s), Number(s)];
  // [a,b)  [-INF,220)  [310,+INF)  [54]
  let m = s.match(/^[\[(]\s*(-?[\d.]+|-INF)\s*,\s*(-?[\d.]+|\+?INF)\s*[\])]$/);
  if (m) {
    const a = m[1] === '-INF' ? -Infinity : Number(m[1]);
    const b = m[2] === '+INF' || m[2] === 'INF' ? Infinity : Number(m[2]);
    return [a, b];
  }
  m = s.match(/^[\[(]\s*(-?[\d.]+)\s*[\])]$/);
  if (m) return [Number(m[1]), Number(m[1])];
  return null;
}

/** Temsilî değer: aralık dar ise orta nokta, geniş/uçsuz ise güvenli sınır */
function representative(range) {
  if (!range) return NaN;
  const [a, b] = range;
  if (!Number.isFinite(a) && !Number.isFinite(b)) return NaN;
  if (!Number.isFinite(a)) return b;
  if (!Number.isFinite(b)) return a;
  if (b - a > 5) return a;
  return (a + b) / 2;
}

function rgbToHex([r, g, b]) {
  return '#' + [r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
}

function trLabel(cls) {
  return CLASS_LABELS_TR[cls] || cls;
}

function pickStops(entries, decimals, range, count = 12) {
  if (!entries.length) return { stops: [], lo: 0, hi: 1 };
  const vals = entries.map((e) => e.value).filter(Number.isFinite);
  if (!vals.length) return { stops: [], lo: 0, hi: 1 };
  const lo = range ? range[0] : Math.min(...vals);
  const hi = range ? range[1] : Math.max(...vals);
  const stops = [];
  let used = new Set();
  const round = (v) => Math.round(v * 10 ** decimals) / 10 ** decimals;
  for (let i = 0; i < count; i++) {
    const target = lo + ((hi - lo) * i) / (count - 1);
    let best = null;
    let bestD = Infinity;
    for (const e of entries) {
      const d = Math.abs(e.value - target);
      if (d < bestD) {
        bestD = d;
        best = e;
      }
    }
    if (!best) continue;
    let hex = best.hex;
    // aynı renk tekrar ederse (düşük çözünürlüklü palet) yine de hedef değerle ekle
    if (used.has(hex) && stops.length && stops[stops.length - 1].hex === hex) continue;
    used.add(hex);
    stops.push({ value: round(target), hex, rgb: [best.r, best.g, best.b] });
  }
  return { stops, lo, hi };
}

/**
 * @param {string} name colormap dosya adı (uzantısız)
 * @returns {{name:string, kind:'continuous'|'classification', unit?:string, entries:any[], byRgb:Map<number,any>, byHex:Map<string,number[]>, legend:object}}
 */
function getColormap(name) {
  if (!name) return null;
  if (cache.has(name)) return cache.get(name);
  const file = path.join(CM_DIR, `${name}.xml`);
  const rule = RULES[name];
  if (!fs.existsSync(file) || !rule) {
    cache.set(name, null);
    return null;
  }
  const xml = fs.readFileSync(file, 'utf8');
  const entryMatches = [...xml.matchAll(/<ColorMapEntry\b([^>]*?)\/?>/g)].map((m) => parseAttrs(m[1]));
  const legendMatches = [...xml.matchAll(/<LegendEntry\b([^>]*?)\/?>/g)].map((m) => parseAttrs(m[1]));

  const byRgb = new Map();
  const byHex = new Map();
  const entries = [];

  if (rule.kind === 'classification') {
    // tooltip'i rgb ile eşle (legend girdileri)
    const tooltipByRgb = new Map();
    for (const l of legendMatches) {
      if (!l.rgb || !l.tooltip) continue;
      const [r, g, b] = l.rgb.split(',').map(Number);
      tooltipByRgb.set((r << 16) | (g << 8) | b, { tooltip: l.tooltip, id: l.id });
    }
    for (const e of entryMatches) {
      if (!e.rgb) continue;
      if (e.transparent === 'true' || e.nodata === 'true') continue;
      const [r, g, b] = e.rgb.split(',').map(Number);
      const key = (r << 16) | (g << 8) | b;
      const t = tooltipByRgb.get(key);
      const cls = t ? t.tooltip : e.sourceValue || 'Sınıf';
      if (HIDDEN_CLASSES.has(cls)) continue;
      const code = entries.length;
      const item = { code, cls, label: trLabel(cls), rgb: [r, g, b], hex: rgbToHex([r, g, b]) };
      entries.push(item);
      byRgb.set(key, item);
      byHex.set(item.hex, [r, g, b]);
    }
    const legend = { type: 'classes', items: entries.map(({ code, cls, label, hex, rgb }) => ({ code, cls, label, hex, rgb })) };
    const lut = { name, kind: 'classification', entries, byRgb, byHex, legend };
    cache.set(name, lut);
    return lut;
  }

  // sürekli (continuous) katmanlar
  let raw = [];
  for (const e of entryMatches) {
    if (!e.rgb) continue;
    if (e.transparent === 'true' || e.nodata === 'true') continue;
    const valAttr = e.value !== undefined && rule.attr === 'value' ? e.value : e.sourceValue;
    const range = parseRange(valAttr);
    if (!range) continue;
    let value = representative(range);
    if (!Number.isFinite(value)) continue;
    if (rule.kelvin) value -= 273.15;
    const [r, g, b] = e.rgb.split(',').map(Number);
    raw.push({ r, g, b, value });
  }
  // aynı rgb birden fazla değere düşerse ilkini koru
  for (const it of raw) {
    const key = (it.r << 16) | (it.g << 8) | it.b;
    if (byRgb.has(key)) continue;
    const item = { ...it, hex: rgbToHex([it.r, it.g, it.b]) };
    entries.push(item);
    byRgb.set(key, item);
    byHex.set(item.hex, [it.r, it.g, it.b]);
  }
  entries.sort((a, b) => a.value - b.value);
  const pick = pickStops(entries, rule.decimals ?? 2, rule.legendRange, 12);
  const legend = {
    type: 'gradient',
    unit: rule.unit || '',
    decimals: rule.decimals ?? 2,
    min: pick.lo ?? 0,
    max: pick.hi ?? 1,
    stops: (pick.stops || []).map((s) => ({ value: s.value, hex: s.hex, rgb: s.rgb })),
    entries: entries.map(({ value, hex, rgb }) => ({ value, hex, rgb })),
    kelvinSource: !!rule.kelvin,
  };
  const lut = { name, kind: 'continuous', unit: rule.unit || '', decimals: rule.decimals ?? 2, entries, byRgb, byHex, legend };
  cache.set(name, lut);
  return lut;
}

/** Değer aralığından [0,1] konumuna göre renk (lejant / rapor görselleri için) */
function colorForValue(lut, value) {
  if (!lut || !lut.entries.length) return [128, 128, 128];
  let best = lut.entries[0];
  let bd = Infinity;
  for (const e of lut.entries) {
    const d = Math.abs(e.value - value);
    if (d < bd) {
      bd = d;
      best = e;
    }
  }
  return best.rgb;
}

/** RGB → LUT değeri. JPEG katmanlarında en yakın renk (tolerans dahilinde) kullanılır. */
function lookupRgb(lut, r, g, b, tolerance = 0) {
  if (!lut) return null;
  const key = (r << 16) | (g << 8) | b;
  const hit = lut.byRgb.get(key);
  if (hit) return hit;
  if (tolerance > 0) {
    let best = null;
    let bd = Infinity;
    for (const e of lut.entries) {
      const d = Math.sqrt((e.r - r) ** 2 + (e.g - g) ** 2 + (e.b - b) ** 2);
      if (d < bd) {
        bd = d;
        best = e;
      }
    }
    if (best && bd <= tolerance) return best;
  }
  return null;
}

/** Bir kaynak için istemciye gönderilecek lejant tanımı */
function legendForSource(sourceKey) {
  const s = SOURCES[sourceKey];
  if (!s) return null;
  if (s.kind === 'rgb') {
    return { type: 'rgb', title: s.shortLabel, note: 'Doğal renk bileşimi (kırmızı, yeşil, mavi bantlar).' };
  }
  const lut = getColormap(s.colormap);
  if (!lut) return null;
  if (lut.kind === 'classification') {
    return { type: 'classes', title: s.shortLabel, items: lut.legend.items.map((it) => ({ ...it })) };
  }
  return {
    type: 'gradient',
    title: s.shortLabel,
    unit: s.unit,
    decimals: lut.legend.decimals,
    min: lut.legend.min,
    max: lut.legend.max,
    stops: lut.legend.stops,
    entries: lut.legend.entries,
    note: s.convert === 'K2C' ? 'Renk haritası Kelvin cinsindendir; °C’ye çevrilmiştir.' : undefined,
  };
}

module.exports = { getColormap, lookupRgb, legendForSource, colorForValue, parseRange, representative, rgbToHex };
