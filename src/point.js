'use strict';
/**
 * Harita üzerinde tıklanan noktanın, o an görüntülenen kaynağa göre değerini okur.
 * Renk haritası (LUT) veya RGB pikselinden yorum yapar; Muş il sınırı dışındaki
 * noktalar için sonuç döndürmez.
 */
const { SOURCES, TYPES_BY_ID } = require('./config');
const { getGrid, loadBoundary, pointInRing, lngToPx, latToPy, pyToLat, pxToLng } = require('./raster');
const { getTileImage, timeForSource } = require('./gibs');
const { getColormap, lookupRgb } = require('./colormaps');
const { fmtTr } = require('./util');

function hexOf(r, g, b) {
  return '#' + [r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('');
}

function insideBoundary(lat, lon) {
  const { ring } = loadBoundary();
  return pointInRing(lon, lat, ring);
}

/**
 * @param {{typeId:string, year:number, sourceKey:string, lat:number, lon:number}} q
 */
async function samplePoint({ typeId, year, sourceKey, lat, lon }) {
  const type = TYPES_BY_ID[typeId];
  if (!type) return { ok: false, status: 400, reason: 'Bilinmeyen veri türü.' };
  const src = SOURCES[sourceKey];
  if (!src || !type.sources.includes(sourceKey)) return { ok: false, status: 400, reason: 'Bu veri türü için geçersiz kaynak.' };
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return { ok: false, status: 400, reason: 'Geçersiz koordinat.' };

  if (src.static) {
    // statik kaynak her yıl için geçerli
  } else if (!src.years.includes(year)) {
    return { ok: false, status: 404, reason: `${year} yılı için bu kaynakta veri yok.` };
  }
  if (!insideBoundary(lat, lon)) {
    return { ok: false, status: 404, reason: 'Seçilen nokta Muş il sınırı dışında.' };
  }

  const z = src.zAnalysis;
  const grid = getGrid(z);
  const gxf = lngToPx(lon, grid.N);
  const gyf = latToPy(lat, grid.N);
  let best = -1;
  let bd = Infinity;
  for (let i = 0; i < grid.count; i++) {
    const dx = grid.gx[i] + 0.5 - gxf;
    const dy = grid.gy[i] + 0.5 - gyf;
    const d = dx * dx + dy * dy;
    if (d < bd) {
      bd = d;
      best = i;
    }
  }
  if (best < 0) return { ok: false, status: 404, reason: 'Bu konum için ızgara pikseli bulunamadı.' };

  const i = best;
  const tx = grid.gx[i] >> 8;
  const ty = grid.gy[i] >> 8;
  const px = grid.gx[i] & 255;
  const py = grid.gy[i] & 255;
  const time = timeForSource(sourceKey, year);
  const img = await getTileImage(sourceKey, time, z, tx, ty);
  if (!img) return { ok: false, status: 404, reason: 'Bu piksel için uydu karosu indirilemedi veya bulunamadı.' };
  const p = ((py << 8) | px) << 2;
  const a = img.data[p + 3];
  const r = img.data[p];
  const g = img.data[p + 1];
  const b = img.data[p + 2];

  const base = {
    ok: true,
    typeId,
    year,
    sourceKey,
    sourceLabel: src.shortLabel,
    time,
    periodLabel: src.periodLabel,
    lat,
    lon,
    pixel: {
      lat: Math.round(pyToLat(grid.gy[i] + 0.5, grid.N) * 1e5) / 1e5,
      lon: Math.round(pxToLng(grid.gx[i] + 0.5, grid.N) * 1e5) / 1e5,
      sizeKm: Math.round(grid.pixelKm * 100) / 100,
      distanceKm: Math.round(Math.sqrt(bd) * grid.pixelKm * 100) / 100,
    },
    kind: src.kind,
    unit: src.unit || null,
  };

  // Saydam piksel
  if (a < 128) {
    if (src.kind === 'continuous' && src.colormap === 'MODIS_NDSI_Snow_Cover') {
      return { ...base, value: 0, display: '%0', label: 'Kar yok (saydam piksel %0 kabul edilir)' };
    }
    return { ...base, value: null, display: 'Veri yok', label: 'Saydam piksel (bu konumda geçerli gözlem yok)' };
  }

  if (src.kind === 'continuous') {
    const lut = getColormap(src.colormap);
    const hit = lookupRgb(lut, r, g, b, src.jpegTolerance || 0);
    if (!hit) return { ...base, value: null, display: 'Eşleşmedi', label: 'Piksel rengi renk haritasıyla eşleşmedi', rgb: [r, g, b] };
    const value = Math.round(hit.value * 10 ** lut.decimals) / 10 ** lut.decimals;
    return { ...base, value, display: `${fmtTr(value, lut.decimals)}${src.unit === '%' ? '%' : src.unit && src.unit !== 'NDVI' ? ' ' + src.unit : ''}`, label: src.shortLabel, color: hit.hex, rgb: [r, g, b] };
  }

  if (src.kind === 'classification') {
    const lut = getColormap(src.colormap);
    const hit = lookupRgb(lut, r, g, b, src.jpegTolerance || 0);
    if (!hit) return { ...base, value: null, display: 'Eşleşmedi', label: 'Piksel rengi sınıf renkleriyle eşleşmedi', rgb: [r, g, b] };
    return { ...base, value: hit.code, display: hit.label, label: hit.label, cls: hit.cls, color: hit.hex, rgb: hit.rgb };
  }

  if (src.kind === 'rgb-light') {
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    return { ...base, value: Math.round(lum * 10) / 10, display: fmtTr(lum, 1), label: 'Gece ışığı parlaklığı (luminans, 0–255)', color: hexOf(r, g, b), rgb: [r, g, b] };
  }

  // Doğal renk (RGB)
  const lum = 0.299 * r + 0.587 * g + 0.114 * b;
  const exg = g - 0.5 * r - 0.5 * b;
  const white = Math.min(r, g, b) >= 180 && Math.max(r, g, b) - Math.min(r, g, b) <= 32;
  return {
    ...base,
    value: lum,
    display: `RGB(${r}, ${g}, ${b})`,
    label: 'Doğal renk pikseli',
    color: hexOf(r, g, b),
    rgb: [r, g, b],
    extra: { luminance: Math.round(lum * 10) / 10, exg: Math.round(exg * 10) / 10, cloudProxy: white },
  };
}

module.exports = { samplePoint, insideBoundary };
