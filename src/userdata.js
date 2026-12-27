'use strict';
/**
 * Yerel bilimsel veri yönetimi (data/user/).
 *
 * Amaç: kullanıcının mevcut harita ve veri dosyalarını (ör. 50 dosyalık arşiv)
 * DEĞİŞTİRMEDEN dizinlemek; dosya adı ve yan dosyalardan (sidecar JSON/XML/TXT,
 * world file, .aux.xml) tarih, uydu, sensör ve bant bilgisini çıkarmak; GeoTIFF
 * başlıklarını okumak; her dosyayı veri türleriyle eşleştirmek.
 *
 * - Orijinal dosyalara asla yazılmaz; yalnızca okunur.
 * - Dizin `data/user-index.json` dosyasına kaydedilir.
 * - PNG/JPEG + coğrafi konum (WGS84) bilgisi olan dosyalar haritada kaplama
 *   olarak gösterilebilir. GeoTIFF dosyaları kataloglanır (boyut, bant, CRS,
 *   kapsam) ancak bu sürümde tarayıcıda katman olarak çizilmez.
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { dataPath, readJson, writeJsonAtomic, runPool } = require('./util');
const { TYPES, TYPES_BY_ID, PROVINCE } = require('./config');

const USER_DIR = dataPath('user');
const INDEX_FILE = dataPath('user-index.json');
const MAX_TEXT_BYTES = 200 * 1024;
const IMAGE_EXTS = new Set(['.tif', '.tiff', '.png', '.jpg', '.jpeg']);
const SIDECAR_EXTS = ['.aux.xml', '.json', '.xml', '.txt', '.prj', '.pgw', '.pngw', '.jgw', '.jpgw', '.jpegw', '.tfw', '.tifw', '.wld', '.aux'];

// ---------- metin normalizasyonu ve anahtar kelime eşleme ----------

function norm(s) {
  return String(s || '')
    .replace(/İ/g, 'i')
    .replace(/I/g, 'i')
    .toLowerCase()
    .replace(/ı/g, 'i')
    .replace(/ş/g, 's')
    .replace(/ğ/g, 'g')
    .replace(/ü/g, 'u')
    .replace(/ö/g, 'o')
    .replace(/ç/g, 'c')
    .replace(/â/g, 'a')
    .replace(/î/g, 'i')
    .replace(/û/g, 'u');
}

function tokenize(text) {
  return norm(text).replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean);
}

const TYPE_KEYWORDS = {
  sicaklik: ['sicaklik', 'sıcaklık', 'lst', 'temperature', 'temp', 'thermal', 'termal', 'land surface temp', 'land_surface_temp', 'mod11', 'modis lst', 'yuzey sicakligi', 'brightness', 'tirs', 'tir', 'st_b10', 'st_b6', 'kelvin', 'celsius'],
  ndvi: ['ndvi', 'vegetation', 'bitki', 'bitki ortusu', 'vejetasyon', 'mod13', 'evi', 'savi', 'vci', 'yesillik', 'weld_ndvi', 'ndvi_weld'],
  yerlesim: ['yerlesim', 'yerleşim', 'settlement', 'urban', 'built', 'builtup', 'built up', 'bmarble', 'black marble', 'black_marble', 'night', 'nightlight', 'nightlights', 'gece', 'gece isigi', 'isik', 'hbase', 'ghsl', 'bina', 'yapi', 'yapilasma', 'kentsel', 'gece_isigi'],
  su: ['su', 'water', 'mndwi', 'ndwi', 'awe', 'awei', 'dwse', 'dswE', 'opera', 'watermask', 'water mask', 'gol', 'göl', 'lake', 'baraj', 'reservoir', 'flood', 'taskin', 'taskin suyu', 'surface water', 'yuzey suyu', 'hidroloji', 'hydro', 'su_kaynaklari'],
  arazi: ['arazi', 'landcover', 'land cover', 'land_cover', 'lulc', 'igbp', 'mcd12', 'crop', 'cropland', 'tarim', 'tarım', 'corine', 'worldcover', 'esa', 'mera', 'grass', 'grassland', 'forest', 'orman', 'arazi_ortusu', 'arazi kullanimi', 'landuse', 'land use', 'cover'],
  kar: ['kar', 'karlilik', 'snow', 'ndsi', 'mod10', 'snowcover', 'snow cover', 'snow_cover', 'karortusu', 'kar_ortusu', 'kar ortusu', 'karsnow'],
  diger: ['rgb', 'truecolor', 'true color', 'true_color', 'true-color', 'tci', 'natural', 'natural color', 'dogal', 'doğal', 'dogal renk', 'renk', 'ortho', 'ortofoto', 'mozaik', 'mosaic', 'panorama', 'gorsel', 'goruntu', 'manzara'],
};

function keywordInTokens(normText, tokens, kw) {
  const k = norm(kw).trim();
  if (!k) return false;
  const parts = k.split(/\s+/);
  if (parts.length > 1) return normText.includes(k);
  if (k.length <= 3) return tokens.includes(k);
  if (tokens.includes(k)) return true;
  if (k.length >= 5 && normText.includes(k)) return true;
  return tokens.some((t) => t.length > k.length && (t.startsWith(k) || t.endsWith(k)));
}

function matchTypes(filenameText, sidecarText) {
  const fNorm = norm(filenameText);
  const fTokens = tokenize(filenameText);
  const sNorm = norm(sidecarText || '').slice(0, 6000);
  const sTokens = tokenize(sNorm);
  const scores = [];
  for (const t of TYPES) {
    const kws = TYPE_KEYWORDS[t.id] || [];
    const hits = [];
    let f = 0;
    let s = 0;
    for (const kw of kws) {
      if (keywordInTokens(fNorm, fTokens, kw)) {
        f++;
        hits.push(`ad: ${kw}`);
      } else if (sNorm && keywordInTokens(sNorm, sTokens, kw)) {
        s++;
        hits.push(`yan dosya: ${kw}`);
      }
    }
    const score = f * 1.0 + s * 0.45;
    if (score > 0) scores.push({ typeId: t.id, score, hits });
  }
  scores.sort((a, b) => b.score - a.score);
  if (!scores.length) return { typeId: null, matchedBy: [], confidence: null };
  const top = scores[0];
  return {
    typeId: top.typeId,
    matchedBy: top.hits.slice(0, 6),
    confidence: top.score >= 1 ? 'yüksek' : 'orta',
    ambiguous: scores.length > 1 && scores[1].score >= top.score ? scores[1].typeId : null,
  };
}

// ---------- tarih, uydu, bant çıkarımı ----------

const DATE_RE = /(?<!\d)((?:19|20)\d{2})[-_.]?(0[1-9]|1[0-2])[-_.]?(0[1-9]|[12]\d|3[01])(?!\d)/g;
const MONTH_RE = /(?<!\d)((?:19|20)\d{2})[-_.](0[1-9]|1[0-2])(?!\d)/g;
const YEAR_RE = /(?<!\d)(19[0-9]{2}|20[0-9]{2}|2100)(?!\d)/g;

function extractDates(text) {
  const raw = String(text || '').slice(0, 40000);
  const dates = [];
  const years = [];
  const push = (arr, v) => {
    if (!arr.includes(v)) arr.push(v);
  };
  let m;
  DATE_RE.lastIndex = 0;
  while ((m = DATE_RE.exec(raw))) {
    const d = `${m[1]}-${m[2]}-${m[3]}`;
    const dt = new Date(`${d}T00:00:00Z`);
    if (!Number.isNaN(dt.getTime()) && dt.toISOString().slice(0, 10) === d) push(dates, d);
  }
  MONTH_RE.lastIndex = 0;
  while ((m = MONTH_RE.exec(raw))) push(dates, `${m[1]}-${m[2]}`);
  YEAR_RE.lastIndex = 0;
  while ((m = YEAR_RE.exec(raw))) push(years, Number(m[1]));
  for (const d of dates) {
    const y = Number(d.slice(0, 4));
    if (!years.includes(y)) years.push(y);
  }
  years.sort((a, b) => a - b);
  const full = dates.find((d) => d.length === 10) || dates.find((d) => d.length === 7) || null;
  return { dates, years, year: full ? Number(full.slice(0, 4)) : years[0] ?? null };
}

const SATELLITE_RULES = [
  { label: 'Landsat 8 (OLI/TIRS)', re: /(^|\s)(lc0?8|landsat\s?8|l8)(\s|$)/ },
  { label: 'Landsat 9 (OLI-2/TIRS-2)', re: /(^|\s)(lc0?9|landsat\s?9|l9)(\s|$)/ },
  { label: 'Landsat 7 (ETM+)', re: /(^|\s)(le0?7|landsat\s?7|l7)(\s|$)/ },
  { label: 'Landsat 5 (TM)', re: /(^|\s)(lt0?5|le0?5|landsat\s?5|l5)(\s|$)/ },
  { label: 'Sentinel-2 (MSI)', re: /(sentinel\s?2|s2a|s2b|s2\s?msi)/ },
  { label: 'Sentinel-1 (SAR)', re: /(sentinel\s?1|s1a|s1b)/ },
  { label: 'MODIS (Terra/Aqua)', re: /(^|\s)(modis|m[oy]dc?\d{2}[a-z0-9]*|mcd\d{2}[a-z0-9]*)(\s|$)/ },
  { label: 'VIIRS (Suomi NPP / NOAA-20)', re: /(^|\s)(viirs|vnp|vj1|noaa\s?20)(\s|$)/ },
  { label: 'ASTER (Terra)', re: /(^|\s)(aster|ast_?l1t)(\s|$)/ },
  { label: 'SPOT', re: /(^|\s)(spot\s?[1-7]|spot)(\s|$)/ },
  { label: 'PlanetScope', re: /planetscope|planet\s?scope/ },
  { label: 'WorldView', re: /worldview/ },
  { label: 'Pleiades', re: /pleiades|pléiades/ },
  { label: 'GOES', re: /(^|\s)goes(\s|$)/ },
];

function detectSatellites(text) {
  const spaced = ' ' + norm(text).replace(/[^a-z0-9]+/g, ' ').trim() + ' ';
  const out = [];
  for (const r of SATELLITE_RULES) {
    if (r.re.test(spaced) && !out.includes(r.label)) out.push(r.label);
  }
  if (!out.length && /(^|\s)landsat(\s|$)/.test(spaced)) out.push('Landsat (seri)');
  if (!out.length && /(^|\s)sentinel(\s|$)/.test(spaced)) out.push('Sentinel (seri)');
  return out;
}

const BAND_NAMES = [
  [/^(red|kirmizi)$/, 'Kırmızı (RED)'],
  [/^(green|yesil)$/, 'Yeşil (GREEN)'],
  [/^(blue|mavi)$/, 'Mavi (BLUE)'],
  [/^(nir|nearinfrared|yakin kizilotesi)$/, 'Yakın kızılötesi (NIR)'],
  [/^(swir|swir1|swir2)$/, 'Kısa dalga kızılötesi (SWIR)'],
  [/^(tir|tirs|thermal|termal)$/, 'Termal kızılötesi (TIR)'],
  [/^(pan|panchromatic|pankromatik)$/, 'Pankromatik (PAN)'],
  [/^(coastal|aerosol)$/, 'Kıyı / aerosol'],
  [/^(cirrus)$/, 'Cirrus'],
  [/^(ndvi|ndwi|mndwi|ndbi|evi|savi|ndsi|awe)$/, 'Türetilmiş indeks'],
];

function detectBands(text) {
  const spaced = ' ' + norm(text).replace(/[^a-z0-9]+/g, ' ').trim() + ' ';
  const out = [];
  const push = (v) => {
    if (v && !out.includes(v)) out.push(v);
  };
  let m;
  const reB = /(^|\s)b(\d{1,2}[a]?)(?=\s|$)/g;
  while ((m = reB.exec(spaced))) {
    const n = parseInt(m[2], 10);
    if (n >= 1 && n <= 15) push(`B${m[2].toUpperCase()}`);
  }
  const reBand = /(^|\s)band\s*(\d{1,2})\b/g;
  while ((m = reBand.exec(spaced))) {
    const n = Number(m[2]);
    if (n >= 1 && n <= 15) push(`B${n}`);
  }
  const tokens = spaced.trim().split(/\s+/);
  for (const t of tokens) {
    for (const [re, label] of BAND_NAMES) if (re.test(t)) push(label);
  }
  // "band 3 4 5" gibi listelerde bağlantıyı kaçırmamak için yalnızca açık B/bant belirteçleri alınır.
  return out.slice(0, 14);
}

// ---------- görüntü başlıkları ----------

async function readTiffInfo(absPath) {
  let GeoTIFF;
  try {
    GeoTIFF = require('geotiff');
  } catch (e) {
    return { error: 'geotiff modülü yüklenemedi' };
  }
  let tiff = null;
  try {
    tiff = await GeoTIFF.fromFile(absPath);
    const image = await tiff.getImage();
    const width = image.getWidth();
    const height = image.getHeight();
    const info = {
      width,
      height,
      samples: image.getSamplesPerPixel ? image.getSamplesPerPixel() : null,
      bitDepth: image.getBitsPerSample ? image.getBitsPerSample()[0] : null,
      compression: image.getCompression ? image.getCompression() : null,
    };
    let bbox = null;
    try {
      const b = await image.getBoundingBox();
      if (b && b.length === 4 && b.every((v) => Number.isFinite(v))) bbox = b.map((v) => Math.round(v * 1e6) / 1e6);
    } catch (e) { /* kapsam yok */ }
    let geoKeys = null;
    try {
      geoKeys = await image.getGeoKeys();
    } catch (e) { /* CRS yok */ }
    let crs = null;
    if (geoKeys) {
      if (geoKeys.ProjectedCSTypeGeoKey) crs = `EPSG:${geoKeys.ProjectedCSTypeGeoKey}`;
      else if (geoKeys.GeographicTypeGeoKey) crs = `EPSG:${geoKeys.GeographicTypeGeoKey}`;
    }
    return { image: info, rawBbox: bbox, crs };
  } catch (e) {
    return { error: 'GeoTIFF başlığı okunamadı: ' + (e && e.message ? e.message : String(e)) };
  } finally {
    try {
      if (tiff && tiff.close) await tiff.close();
    } catch (e) { /* yoksay */ }
  }
}

async function readPngInfo(absPath) {
  let fh = null;
  try {
    fh = await fsp.open(absPath, 'r');
    const buf = Buffer.alloc(33);
    const { bytesRead } = await fh.read(buf, 0, 33, 0);
    if (bytesRead < 24) return { error: 'PNG başlığı eksik' };
    const sigOk = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
    if (!sigOk) return { error: 'Geçerli PNG imzası bulunamadı' };
    return { image: { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), bitDepth: buf[24], colorType: buf[25] } };
  } catch (e) {
    return { error: 'PNG başlığı okunamadı' };
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

const JPEG_SOF = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

async function readJpegInfo(absPath) {
  let fh = null;
  try {
    fh = await fsp.open(absPath, 'r');
    const buf = Buffer.alloc(Math.min(512 * 1024, (await fh.stat()).size));
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    if (bytesRead < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return { error: 'Geçerli JPEG imzası bulunamadı' };
    let i = 2;
    while (i + 9 < bytesRead) {
      if (buf[i] !== 0xff) {
        i++;
        continue;
      }
      const marker = buf[i + 1];
      if (marker === 0xff) {
        i++;
        continue;
      }
      if (marker === 0xd8 || marker === 0xd9) {
        i += 2;
        continue;
      }
      const len = buf.readUInt16BE(i + 2);
      if (JPEG_SOF.has(marker)) {
        return { image: { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5), bitDepth: buf[i + 4] } };
      }
      if (len < 2) break;
      i += 2 + len;
    }
    return { error: 'JPEG boyut bilgisi (SOF) okunamadı' };
  } catch (e) {
    return { error: 'JPEG başlığı okunamadı' };
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

// ---------- sidecar (yan dosya) ayrıştırma ----------

function worldFileToBounds(text, width, height) {
  const nums = String(text || '').split(/[\s,;]+/).map(Number).filter((v) => Number.isFinite(v));
  if (nums.length < 6) return null;
  const [A, D, B, E, C, F] = nums; // x = A*col + B*row + C ; y = D*col + E*row + F
  if (!width || !height) return null;
  const corners = [[0, 0], [width, 0], [0, height], [width, height]].map(([col, row]) => [A * col + B * row + C, D * col + E * row + F]);
  const xs = corners.map((c) => c[0]);
  const ys = corners.map((c) => c[1]);
  return { west: Math.min(...xs), east: Math.max(...xs), south: Math.min(...ys), north: Math.max(...ys) };
}

function normalizeBoundsObject(obj) {
  if (!obj) return null;
  if (Array.isArray(obj)) {
    if (obj.length === 4 && obj.every((v) => Number.isFinite(Number(v)))) {
      const [a, b, c, d] = obj.map(Number);
      return { west: Math.min(a, c), east: Math.max(a, c), south: Math.min(b, d), north: Math.max(b, d) };
    }
    if (obj.length === 2 && Array.isArray(obj[0]) && Array.isArray(obj[1])) {
      const s = Math.min(Number(obj[0][0]), Number(obj[1][0]));
      const n = Math.max(Number(obj[0][0]), Number(obj[1][0]));
      const w = Math.min(Number(obj[0][1]), Number(obj[1][1]));
      const e = Math.max(Number(obj[0][1]), Number(obj[1][1]));
      return [s, n, w, e].every(Number.isFinite) ? { south: s, north: n, west: w, east: e } : null;
    }
    return null;
  }
  if (typeof obj === 'object') {
    const pick = (keys) => {
      for (const k of keys) if (obj[k] !== undefined && Number.isFinite(Number(obj[k]))) return Number(obj[k]);
      return null;
    };
    const w = pick(['west', 'minLon', 'minlon', 'min_lon', 'xmin', 'left', 'lonMin', 'lon_min']);
    const e = pick(['east', 'maxLon', 'maxlon', 'max_lon', 'xmax', 'right', 'lonMax', 'lon_max']);
    const s = pick(['south', 'minLat', 'minlat', 'min_lat', 'ymin', 'bottom', 'latMin', 'lat_min']);
    const n = pick(['north', 'maxLat', 'maxlat', 'max_lat', 'ymax', 'top', 'latMax', 'lat_max']);
    if ([w, e, s, n].every((v) => v !== null)) return { west: w, east: e, south: s, north: n };
  }
  return null;
}

function flattenJson(obj, out, depth = 0) {
  if (depth > 5 || out.length > 400) return;
  if (obj === null || obj === undefined) return;
  if (typeof obj === 'string' || typeof obj === 'number' || typeof obj === 'boolean') {
    out.push(String(obj));
  } else if (Array.isArray(obj)) {
    for (const v of obj) flattenJson(v, out, depth + 1);
  } else if (typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) {
      out.push(String(k).replace(/[_-]+/g, ' '));
      flattenJson(v, out, depth + 1);
    }
  }
}

function findBoundsInJson(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 4) return null;
  if (Array.isArray(obj)) return null;
  for (const key of ['bounds', 'bbox', 'extent', 'footprint', 'geographicBounds', 'latlonBounds']) {
    if (obj[key]) {
      const b = normalizeBoundsObject(obj[key]);
      if (b) return b;
    }
  }
  for (const v of Object.values(obj)) {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const b = findBoundsInJson(v, depth + 1);
      if (b) return b;
    }
  }
  return null;
}

function parseAuxXml(text) {
  const out = { text: '', geotransform: null, srs: null };
  const raw = String(text || '');
  const gtMatch = raw.match(/<GeoTransform>\s*([^<]+)<\/GeoTransform>/i);
  if (gtMatch) {
    const nums = gtMatch[1].split(/[\s,]+/).map(Number).filter(Number.isFinite);
    if (nums.length >= 6) out.geotransform = nums.slice(0, 6);
  }
  const srs = raw.match(/<SRS[^>]*>([\s\S]*?)<\/SRS>/i) || raw.match(/<WKT>([\s\S]*?)<\/WKT>/i) || raw.match(/<proj4>([\s\S]*?)<\/proj4>/i);
  if (srs) out.srs = srs[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 600);
  out.text = raw.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 4000);
  return out;
}

function parseSidecar(entry, buf) {
  const ext = entry.ext;
  const info = { text: '', json: null, geotransform: null, srs: null, bounds: null, dates: [], years: [], year: null, datesFromSidecar: false };
  if (ext === '.json' || (ext === '.xml' && entry.name.toLowerCase().endsWith('.aux.xml') === false)) {
    const raw = buf.toString('utf8');
    if (ext === '.json') {
      try {
        const obj = JSON.parse(raw);
        info.json = obj;
        const parts = [];
        flattenJson(obj, parts);
        info.text = parts.join(' ').slice(0, 4000);
        info.bounds = findBoundsInJson(obj);
      } catch (e) {
        info.text = raw.replace(/[{}"\[\]]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 3000);
        const bm = raw.match(/"(?:bounds|bbox|extent)"\s*:\s*(\[[^\]]+\]|\{[^}]+\})/i);
        if (bm) {
          try {
            info.bounds = normalizeBoundsObject(JSON.parse(bm[1]));
          } catch (e2) { /* yoksay */ }
        }
      }
      info.text += ' ' + raw.slice(0, 4000);
    } else {
      info.text = raw.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 4000);
    }
    const d = extractDates(raw.slice(0, 40000));
    info.dates = d.dates;
    info.years = d.years;
    info.year = d.year;
    info.datesFromSidecar = d.dates.length > 0;
    return info;
  }
  if (ext === '.xml' && entry.name.toLowerCase().endsWith('.aux.xml')) {
    const aux = parseAuxXml(buf.toString('utf8'));
    info.text = aux.text;
    info.geotransform = aux.geotransform;
    info.srs = aux.srs;
    const d = extractDates(buf.toString('utf8').slice(0, 40000));
    info.dates = d.dates;
    info.years = d.years;
    info.year = d.year;
    info.datesFromSidecar = d.dates.length > 0;
    return info;
  }
  if (['.pgw', '.pngw', '.jgw', '.jpgw', '.jpegw', '.tfw', '.tifw', '.wld'].includes(ext)) {
    const aux = parseAuxXml(buf.toString('utf8'));
    info.text = aux.text.slice(0, 1000);
    return info;
  }
  // .txt, .prj, diğer
  const raw = buf.toString('utf8');
  info.text = raw.replace(/\s+/g, ' ').trim().slice(0, 4000);
  if (ext === '.prj') info.srs = info.text;
  const d = extractDates(raw.slice(0, 40000));
  info.dates = d.dates;
  info.years = d.years;
  info.year = d.year;
  info.datesFromSidecar = d.dates.length > 0;
  return info;
}

// ---------- dosya sistemi yardımcıları ----------

function sidecarParent(name) {
  const lower = name.toLowerCase();
  if (lower.endsWith('.aux.xml')) return lower.slice(0, -8);
  for (const e of SIDECAR_EXTS) {
    if (e === '.aux.xml') continue;
    if (lower.endsWith(e)) return lower.slice(0, -e.length);
  }
  return null;
}

function fileId(relPath) {
  return 'f_' + crypto.createHash('sha1').update(relPath).digest('hex').slice(0, 10);
}

function looksLikeWorldFile(entry) {
  return ['.pgw', '.pngw', '.jgw', '.jpgw', '.jpegw', '.tfw', '.tifw', '.wld'].includes(entry.ext);
}

async function walk(dir, rel = '', depth = 0, out = []) {
  let items;
  try {
    items = await fsp.readdir(dir, { withFileTypes: true });
  } catch (e) {
    return out;
  }
  items.sort((a, b) => a.name.localeCompare(b.name, 'tr'));
  for (const it of items) {
    if (it.name.startsWith('.') || it.name.startsWith('~$') || it.name === 'Thumbs.db' || it.name === 'desktop.ini') continue;
    const abs = path.join(dir, it.name);
    const r = rel ? `${rel}/${it.name}` : it.name;
    if (it.isDirectory()) {
      if (depth < 4) await walk(abs, r, depth + 1, out);
    } else if (it.isFile()) {
      let st;
      try {
        st = await fsp.stat(abs);
      } catch (e) {
        continue;
      }
      out.push({ name: it.name, relPath: r, absPath: abs, ext: path.extname(it.name).toLowerCase(), size: st.size, mtime: st.mtime.toISOString(), mtimeMs: st.mtimeMs });
    }
  }
  return out;
}

async function readHead(absPath, maxBytes) {
  let fh = null;
  try {
    fh = await fsp.open(absPath, 'r');
    const st = await fh.stat();
    const len = Math.min(maxBytes, st.size);
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, 0);
    return buf;
  } catch (e) {
    return null;
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

function toLLBounds(b) {
  const out = { south: Math.round(b.south * 1e6) / 1e6, west: Math.round(b.west * 1e6) / 1e6, north: Math.round(b.north * 1e6) / 1e6, east: Math.round(b.east * 1e6) / 1e6 };
  return out;
}

function boundsAreGeographic(b) {
  return b && [b.west, b.east, b.south, b.north].every(Number.isFinite) && Math.abs(b.east) <= 180 && Math.abs(b.west) <= 180 && Math.abs(b.north) <= 85 && Math.abs(b.south) <= 85;
}

function overlapsMus(b) {
  const m = PROVINCE.bbox;
  return !(b.east < m.west || b.west > m.east || b.north < m.south || b.south > m.north);
}

function crsFromText(text) {
  if (!text) return null;
  const raw = String(text);
  const epsg = raw.match(/EPSG[:\s"]+(\d{4,5})/i);
  if (epsg) return `EPSG:${epsg[1]}`;
  const utm = raw.match(/UTM[_\s]+zone[_\s]+(\d{1,2})\s*([NS])/i);
  if (utm) {
    const zone = Number(utm[1]);
    const north = utm[2].toUpperCase() === 'N';
    return `EPSG:${(north ? 32600 : 32700) + zone}`;
  }
  if (/WGS[_\s]*(84|1984)/i.test(raw)) return 'WGS 84';
  return null;
}

// ---------- ana tarama ----------

function summarize(files) {
  const byType = {};
  const byKind = {};
  for (const f of files) {
    const tk = f.typeId || 'eslesmeyen';
    byType[tk] = (byType[tk] || 0) + 1;
    const kk = f.kind || 'other';
    byKind[kk] = (byKind[kk] || 0) + 1;
  }
  return {
    total: files.length,
    imagery: files.filter((f) => f.role === 'imagery').length,
    sidecars: files.filter((f) => f.role === 'sidecar').length,
    other: files.filter((f) => f.role === 'other').length,
    viewable: files.filter((f) => f.viewable).length,
    matched: files.filter((f) => f.typeId).length,
    byType,
    byKind,
  };
}

async function scanFiles({ onProgress = null } = {}) {
  await fsp.mkdir(USER_DIR, { recursive: true });
  const raw = await walk(USER_DIR);
  const primaryByLower = new Map();
  const primaryStems = new Map();
  const allLower = new Map(raw.map((f) => [f.name.toLowerCase(), f]));
  for (const f of raw) {
    const lower = f.name.toLowerCase();
    primaryByLower.set(lower, f);
    const stem = lower.slice(0, lower.length - f.ext.length);
    const prev = primaryStems.get(stem);
    if (!prev || (!IMAGE_EXTS.has(prev.ext) && IMAGE_EXTS.has(f.ext))) primaryStems.set(stem, f);
  }

  // sidecar mi? (bir ana dosyanın yan dosyası mı)
  //  - "foo.tif.json", "foo.tif.aux.xml", "foo.pngw", "foo.tif.prj" → adı tam eşleşen ana dosya
  //  - "foo.pgw", "foo.json" → kök adı görüntü dosyasıyla (foo.png / foo.tif ...) eşleşen ana dosya
  for (const f of raw) {
    f.role = 'other';
    const parent = sidecarParent(f.name);
    if (!parent) continue;
    let hit = primaryByLower.get(parent);
    if (hit === f) hit = null;
    if (!hit) {
      const byStem = primaryStems.get(parent);
      if (byStem && byStem !== f && IMAGE_EXTS.has(byStem.ext)) hit = byStem;
    }
    if (hit) {
      f.role = 'sidecar';
      f.parentNameLower = hit.name.toLowerCase();
    }
  }

  const others = raw.filter((f) => f.role !== 'sidecar').sort((a, b) => b.size - a.size);
  let done = 0;
  await runPool(others, 4, async (f) => {
    done++;
    if (onProgress) onProgress(done, others.length, f.name);
    let ext = f.ext;
    if (IMAGE_EXTS.has(ext)) {
      f.role = 'imagery';
      f.kind = ext === '.tif' || ext === '.tiff' ? 'geotiff' : 'image';
    } else {
      f.role = 'other';
      f.kind = ['.json', '.xml', '.txt', '.csv', '.geojson', '.kml'].includes(ext) ? 'metadata' : 'other';
    }
  });

  // yan dosyaları ana dosyalara bağla
  const sidecars = [];
  for (const f of raw.filter((x) => x.role === 'sidecar')) {
    const hit = others.find((p) => p.name.toLowerCase() === f.parentNameLower);
    if (hit) {
      (hit._sidecars = hit._sidecars || []).push(f);
      sidecars.push(f);
    } else {
      f.role = 'other';
      f.kind = 'metadata';
      others.push(f);
    }
  }
  others.sort((a, b) => a.relPath.localeCompare(b.relPath, 'tr'));

  const files = [];
  for (const f of others) {
    const entry = { f, side: f._sidecars || [] };
    files.push(await buildEntry(entry));
  }
  // sidecar kayıtları da dizinde görünsün (parentId ile)
  const idByLower = new Map(files.filter((e) => e.role === 'imagery' || e.role === 'other').map((e) => [e.name.toLowerCase(), e]));
  for (const s of sidecars) {
    const parent = idByLower.get(s.parentNameLower);
    if (!parent) continue;
    files.push({
      id: fileId(s.relPath),
      name: s.name,
      relPath: s.relPath,
      ext: s.ext,
      kind: 'sidecar',
      role: 'sidecar',
      parentId: parent.id,
      parentName: parent.name,
      size: s.size,
      mtime: s.mtime,
      typeId: parent.typeId,
      typeName: parent.typeName,
      matchedBy: [],
      confidence: null,
      primaryDate: null,
      primaryYear: null,
      years: [],
      dates: [],
      satellites: [],
      bands: [],
      dimensions: null,
      crs: null,
      bounds: null,
      viewable: false,
      viewReason: 'Yan dosya (meta veri / konum); tek başına harita katmanı değildir.',
      notes: ['Ana dosya: ' + parent.name],
      attachments: [],
      overlayUrl: null,
    });
  }
  files.sort((a, b) => {
    if (a.role === 'sidecar' && b.role === 'sidecar') return a.relPath.localeCompare(b.relPath, 'tr');
    if (a.role === 'sidecar') return 1;
    if (b.role === 'sidecar') return -1;
    return a.relPath.localeCompare(b.relPath, 'tr');
  });

  const index = {
    scannedAt: new Date().toISOString(),
    root: 'data/user',
    exists: true,
    count: files.length,
    summary: summarize(files),
    files,
  };
  await writeJsonAtomic(INDEX_FILE, index);
  return index;
}

async function buildEntry({ f, side }) {
  const notes = [];
  let image = null;
  let rawBbox = null;
  let crs = null;
  let headerError = null;

  if (f.role === 'imagery') {
    if (f.kind === 'geotiff') {
      const t = await readTiffInfo(f.absPath);
      if (t.error) headerError = t.error;
      else {
        image = t.image;
        rawBbox = t.rawBbox;
        crs = t.crs;
      }
    } else if (f.ext === '.png') {
      const t = await readPngInfo(f.absPath);
      if (t.error) headerError = t.error;
      else image = t.image;
    } else {
      const t = await readJpegInfo(f.absPath);
      if (t.error) headerError = t.error;
      else image = t.image;
    }
    if (headerError) notes.push(headerError);
  }

  // Yan dosyaları oku
  const sideTexts = [];
  const sideDates = [];
  const sideYears = [];
  let worldBoundsRaw = null;
  let auxGeotransform = null;
  let auxSrs = null;
  let sideBounds = null;
  let auxText = null;
  let ownText = '';
  for (const s of side || []) {
    const buf = await readHead(s.absPath, MAX_TEXT_BYTES);
    if (!buf) continue;
    const info = parseSidecar(s, buf);
    if (info.text) sideTexts.push(info.text);
    if (info.datesFromSidecar) {
      for (const d of info.dates) if (!sideDates.includes(d)) sideDates.push(d);
      for (const y of info.years) if (!sideYears.includes(y)) sideYears.push(y);
    }
    if (info.bounds && !sideBounds) sideBounds = info.bounds;
    if (info.geotransform && !auxGeotransform) auxGeotransform = info.geotransform;
    if (info.srs && !auxSrs) auxSrs = info.srs;
    if (looksLikeWorldFile(s) && image && image.width && image.height) {
      const b = worldFileToBounds(buf.toString('utf8'), image.width, image.height);
      if (b) worldBoundsRaw = b;
    }
  }
  if (f.role === 'other' && ['.json', '.xml', '.txt', '.csv', '.geojson'].includes(f.ext) && f.size > 0) {
    const buf = await readHead(f.absPath, 64 * 1024);
    if (buf) {
      const raw = buf.toString('utf8');
      ownText = f.ext === '.xml' ? raw.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 3000) : raw.replace(/\s+/g, ' ').slice(0, 3000);
      const d = extractDates(raw.slice(0, 30000));
      for (const x of d.dates) if (!sideDates.includes(x)) sideDates.push(x);
      for (const y of d.years) if (!sideYears.includes(y)) sideYears.push(y);
    }
  }
  const sideText = sideTexts.join(' ').slice(0, 5000);
  const matchText = [sideText, ownText].join(' ');

  // Tür eşleşmesi
  const mt = matchTypes(f.name, matchText);
  const type = mt.typeId ? TYPES_BY_ID[mt.typeId] : null;

  // Tarih / yıl
  const nameDates = extractDates(f.name.replace(/\.[a-z0-9]+$/i, ''));
  const dates = [...new Set([...nameDates.dates.filter((d) => d.length === 10), ...sideDates.filter((d) => d.length === 10)])];
  const monthOnly = [...nameDates.dates, ...sideDates].filter((d) => d.length === 7 && !dates.some((fd) => fd.startsWith(d)));
  const allDateLike = [...new Set([...dates, ...monthOnly])];
  const years = [...new Set([...nameDates.years, ...sideYears])].filter((y) => y >= 1900 && y <= 2100).sort((a, b) => a - b);
  const primaryDate = dates[0] || allDateLike[0] || null;
  const primaryYear = primaryDate ? Number(primaryDate.slice(0, 4)) : years.length ? years[0] : null;

  // Uydu / bant
  const satellites = detectSatellites(`${f.name} ${sideText.slice(0, 3000)}`);
  const bands = detectBands(`${f.name} ${sideText.slice(0, 3000)}`);
  if ((image && image.samples > bands.length && f.kind === 'geotiff') || (f.kind === 'geotiff' && !bands.length && image && image.samples)) {
    notes.push(`GeoTIFF başlığı: ${image.samples} bant, ${image.bitDepth || '?'} bit`);
  }

  // Konum (bounds) belirleme
  let boundsRaw = null;
  let boundsSource = null;
  if (f.kind === 'geotiff') {
    if (rawBbox) {
      boundsRaw = { west: rawBbox[0], south: rawBbox[1], east: rawBbox[2], north: rawBbox[3] };
      boundsSource = 'GeoTIFF kapsamı';
    }
  } else if (f.role === 'imagery') {
    if (auxGeotransform && image && image.width && image.height) {
      const [A, D, B, E, C, F] = auxGeotransform;
      const xs = [];
      const ys = [];
      for (const [col, row] of [[0, 0], [image.width, 0], [0, image.height], [image.width, image.height]]) {
        xs.push(A * col + B * row + C);
        ys.push(D * col + E * row + F);
      }
      boundsRaw = { west: Math.min(...xs), east: Math.max(...xs), south: Math.min(...ys), north: Math.max(...ys) };
      boundsSource = '.aux.xml GeoTransform';
    } else if (worldBoundsRaw) {
      boundsRaw = worldBoundsRaw;
      boundsSource = 'world file';
    } else if (sideBounds) {
      boundsRaw = sideBounds;
      boundsSource = 'sidecar';
    }
  }
  const crsText = crs || crsFromText(auxSrs) || crsFromText(sideText) || null;
  const geographic = boundsRaw ? boundsAreGeographic(boundsRaw) : false;
  const bounds = geographic ? toLLBounds(boundsRaw) : null;
  const overlap = bounds ? overlapsMus(bounds) : null;

  // Görüntülenebilirlik
  let viewable = false;
  let viewReason = null;
  if (f.role === 'imagery') {
    if (f.kind === 'geotiff') {
      viewReason = 'GeoTIFF kataloglandı (boyut, bant, CRS, kapsam); tarayıcıda katman olarak çizimi bu sürümde desteklenmiyor. Ham dosya korunur.';
    } else if (!image) {
      viewReason = 'Görüntü başlığı okunamadığı için haritada gösterilemez.';
    } else if (!bounds) {
      viewReason = boundsRaw ? `Konum coğrafi koordinat değil (projeksiyonlu: ${crsText || 'bilinmiyor'}); bu sürüm yalnızca WGS84 enlem/boylam konumlu PNG/JPEG katmanlarını gösterir.` : 'Konum bilgisi bulunamadı (world file, .aux.xml GeoTransform veya sidecar sınırları gerekli).';
    } else if (!overlap) {
      viewReason = 'Dosyanın konumu Muş ili sınırlarıyla örtüşmüyor.';
    } else if (!type) {
      viewReason = 'Dosya bir veri türüyle eşleşmediği için haritada katman olarak sunulmaz.';
    } else {
      viewable = true;
    }
  } else if (f.role === 'other') {
    viewReason = f.kind === 'metadata' ? 'Meta veri / belge dosyası; harita katmanı değildir.' : f.ext === '.csv' ? 'Tablo verisi; harita katmanı olarak çizilmez.' : 'Bu dosya türü harita katmanı olarak desteklenmiyor; dizinde listelenir.';
  }

  const dims = image ? { width: image.width, height: image.height } : null;
  const attachments = (side || []).map((s) => s.name);
  const fId = fileId(f.relPath);
  return {
    id: fId,
    name: f.name,
    relPath: f.relPath,
    ext: f.ext,
    kind: f.kind,
    role: f.role,
    size: f.size,
    mtime: f.mtime,
    typeId: type ? type.id : null,
    typeName: type ? type.name : 'Eşleşmedi',
    typeColor: type ? type.color : null,
    matchedBy: mt.matchedBy,
    confidence: mt.confidence,
    ambiguousTypeId: mt.ambiguous || null,
    primaryDate,
    primaryYear,
    years,
    dates: allDateLike.slice(0, 6),
    satellites,
    bands,
    dimensions: dims,
    samples: image && image.samples ? image.samples : null,
    bitDepth: image && image.bitDepth ? image.bitDepth : null,
    crs: crsText,
    bounds,
    boundsSource,
    overlapsMus: overlap,
    viewable,
    viewReason,
    overlayUrl: viewable ? `/api/user/raw/${fId}` : null,
    notes: (side || []).filter((s) => looksLikeWorldFile(s) || s.ext === '.prj' || s.name.toLowerCase().endsWith('.aux.xml')).map((s) => `Yan dosya: ${s.name}`).concat(notes).slice(0, 8),
    attachments,
  };
}

async function getIndex({ rescanIfMissing = true } = {}) {
  const idx = await readJson(INDEX_FILE, null);
  if (idx && idx.files) return idx;
  if (!rescanIfMissing) return { scannedAt: null, root: 'data/user', exists: false, count: 0, summary: summarize([]), files: [] };
  return scanFiles();
}

/** Dizin içindeki bir dosyanın güvenli mutlak yolu (yalnızca dizinde kayıtlı dosyalar) */
async function resolveRawFile(id) {
  const idx = await getIndex();
  const f = idx.files.find((x) => x.id === id);
  if (!f) return null;
  const abs = path.resolve(USER_DIR, f.relPath);
  const rootWithSep = path.resolve(USER_DIR) + path.sep;
  if (!abs.startsWith(rootWithSep)) return null;
  return { abs, file: f };
}

/** Yeni dosya için çakışmasız, güvenli ad üret (orijinal dosya asla değiştirilmez) */
async function uniqueUploadName(rawName) {
  let base = path.basename(String(rawName || 'dosya').replace(/\\/g, '/'));
  base = base.replace(/[\u0000-\u001f<>:"/\\|?*]/g, '_').replace(/^\.+/, '').trim().slice(0, 180);
  if (!base) base = 'dosya';
  await fsp.mkdir(USER_DIR, { recursive: true });
  let candidate = base;
  const ext = path.extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;
  let n = 2;
  while (true) {
    try {
      await fsp.access(path.join(USER_DIR, candidate));
      candidate = `${stem} (${n})${ext}`;
      n++;
    } catch (e) {
      return candidate;
    }
  }
}

module.exports = {
  USER_DIR,
  INDEX_FILE,
  scanFiles,
  getIndex,
  resolveRawFile,
  uniqueUploadName,
  summarize,
  // test için yardımcılar
  _internal: { norm, tokenize, matchTypes, extractDates, detectSatellites, detectBands, sidecarParent, worldFileToBounds, parseAuxXml },
};
