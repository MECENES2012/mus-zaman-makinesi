'use strict';
/**
 * NASA EOSDIS GIBS WMTS istemcisi + disk önbelleği + karo kod çözücü.
 *
 * - Karolar `data/cache/tiles/<layer>/<time>/<z>/<x>_<y>.<ext>` altında saklanır.
 * - Aynı karo için eşzamanlı istekler birleştirilir (in-flight dedupe).
 * - Analiz motoru kod çözülmüş görüntüleri bellek içi LRU önbelleğinde tutar.
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { PNG } = require('pngjs');
const jpeg = require('jpeg-js');
const { SOURCES, GIBS_BASE, OPERA_DATES } = require('./config');
const { cachePath, ensureDir, runPool, pad2, sleep } = require('./util');

const CACHE_ROOT = cachePath('tiles');
const inflight = new Map();
const negative = new Map(); // karo anahtarı -> zaman damgası (ms)
const NEGATIVE_TTL = 60 * 1000;
const imgCache = new Map(); // karo anahtarı -> {width,height,data}
const IMG_CACHE_MAX = 600;
const STATS = { requests: 0, diskHits: 0, networkOk: 0, networkMissing: 0, networkErrors: 0 };

function timeForSource(key, year) {
  const s = SOURCES[key];
  if (!s) throw new Error(`Bilinmeyen kaynak: ${key}`);
  const r = s.dateRule;
  if (r.type === 'static') return 'default';
  if (r.type === 'monthly') return `${year}-${pad2(r.month)}-01`;
  // OPERA: yılın en iyi açık yaz gözlemi (src/opera.js tarafından belirlenir); yoksa varsayılan tarih
  if (key === 'opera' && OPERA_DATES[year]) return OPERA_DATES[year];
  if (r.type === 'annual' || r.type === 'fixed') return `${year}-${pad2(r.month)}-${pad2(r.day)}`;
  throw new Error(`Desteklenmeyen tarih kuralı: ${r.type}`);
}

function normalizeTime(key, time) {
  const s = SOURCES[key];
  if (!s) throw new Error(`Bilinmeyen kaynak: ${key}`);
  if (s.dateRule.type === 'static') return 'default';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(time)) throw new Error('Geçersiz tarih biçimi (YYYY-MM-DD bekleniyor)');
  return time;
}

/** Sunucu üzerinden istemciye verilen URL: /api/tile/:source/:time/:z/:x/:y */
function apiTileUrl(key, time, z, x, y) {
  return `/api/tile/${key}/${normalizeTime(key, time)}/${z}/${x}/${y}`;
}

/** GIBS WMTS URL'si */
function gibsUrl(key, time, z, x, y) {
  const s = SOURCES[key];
  return `${GIBS_BASE}/${s.layer}/default/${time}/${s.tms}/${z}/${y}/${x}.${s.ext}`;
}

function tileFilePath(key, time, z, x, y) {
  const s = SOURCES[key];
  return path.join(CACHE_ROOT, s.layer, time, String(z), `${x}_${y}.${s.ext}`);
}

function tileKey(key, time, z, x, y) {
  return `${key}/${time}/${z}/${x}/${y}`;
}

function contentTypeFor(key) {
  return SOURCES[key].ext === 'png' ? 'image/png' : 'image/jpeg';
}

async function fetchBuffer(url, { timeout = 25000, retries = 2 } = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(timeout),
        headers: { 'User-Agent': 'MusZamanMakinesi/2.0 (bilimsel analiz; Node.js)' },
      });
      if (res.status === 200) {
        const ab = await res.arrayBuffer();
        return { ok: true, buf: Buffer.from(ab), status: 200 };
      }
      if (res.status === 404) {
        await res.arrayBuffer().catch(() => {});
        return { ok: false, status: 404, missing: true };
      }
      lastErr = new Error(`HTTP ${res.status}`);
      await res.arrayBuffer().catch(() => {});
    } catch (e) {
      lastErr = e;
    }
    if (attempt < retries) await sleep(350 * (attempt + 1));
  }
  return { ok: false, status: 'error', missing: false, error: lastErr ? lastErr.message : 'bilinmeyen hata' };
}

/**
 * Karoyu getir (önce disk önbelleği, sonra GIBS).
 * @returns {Promise<{ok:boolean,status?:any,missing?:boolean,error?:string,buf?:Buffer,contentType?:string,fromCache?:boolean}>}
 */
async function getTile(key, timeRaw, z, x, y, opts = {}) {
  const s = SOURCES[key];
  if (!s) return { ok: false, status: 'error', error: 'Bilinmeyen kaynak' };
  const time = normalizeTime(key, timeRaw);
  const tz = Number(z);
  const tx = Number(x);
  const ty = Number(y);
  const max = 2 ** tz;
  if (!Number.isInteger(tz) || !Number.isInteger(tx) || !Number.isInteger(ty) || tz < 0 || tx < 0 || ty < 0 || tx >= max || ty >= max) {
    return { ok: false, status: 'error', error: 'Geçersiz karo koordinatı' };
  }
  if (tz > s.zMax) return { ok: false, status: 404, missing: true };

  STATS.requests++;
  const file = tileFilePath(key, time, tz, tx, ty);
  try {
    const buf = await fsp.readFile(file);
    STATS.diskHits++;
    return { ok: true, buf, contentType: contentTypeFor(key), fromCache: true };
  } catch (e) {
    /* önbellekte yok */
  }

  const k = tileKey(key, time, tz, tx, ty);
  const negAt = negative.get(k);
  if (negAt && Date.now() - negAt < NEGATIVE_TTL) {
    return { ok: false, status: 404, missing: true, fromCache: true };
  }
  if (inflight.has(k)) return inflight.get(k);

  const promise = (async () => {
    const url = gibsUrl(key, time, tz, tx, ty);
    const r = await fetchBuffer(url, { timeout: opts.timeout || 25000, retries: opts.retries ?? 2 });
    if (r.ok) {
      STATS.networkOk++;
      negative.delete(k);
      try {
        await ensureDir(path.dirname(file));
        const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
        await fsp.writeFile(tmp, r.buf);
        await fsp.rename(tmp, file);
      } catch (e) {
        /* disk yazılamasa bile karoyu döndür */
      }
      return { ok: true, buf: r.buf, contentType: contentTypeFor(key), fromCache: false };
    }
    if (r.missing) {
      STATS.networkMissing++;
      negative.set(k, Date.now());
      return { ok: false, status: 404, missing: true };
    }
    STATS.networkErrors++;
    return { ok: false, status: 'error', error: r.error || 'GIBS isteği başarısız' };
  })();

  inflight.set(k, promise);
  try {
    return await promise;
  } finally {
    inflight.delete(k);
  }
}

/** Karo baytlarını RGBA piksel dizisine çöz */
function decodeImage(buf, ext) {
  if (ext === 'png') {
    const png = PNG.sync.read(buf);
    return { width: png.width, height: png.height, data: png.data };
  }
  const img = jpeg.decode(buf, { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 256 });
  return { width: img.width, height: img.height, data: img.data };
}

function lruSet(map, key, value, max) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    const first = map.keys().next().value;
    map.delete(first);
  }
}

/** Karoyu getir ve çöz (bellek içi LRU önbellekli). Hata/eksik durumda null. */
async function getTileImage(key, timeRaw, z, x, y, opts = {}) {
  const time = normalizeTime(key, timeRaw);
  const k = tileKey(key, time, z, x, y);
  const hit = imgCache.get(k);
  if (hit) {
    lruSet(imgCache, k, hit, IMG_CACHE_MAX);
    return hit;
  }
  const t = await getTile(key, time, z, x, y, opts);
  if (!t.ok) return null;
  try {
    const img = decodeImage(t.buf, SOURCES[key].ext);
    lruSet(imgCache, k, img, IMG_CACHE_MAX);
    return img;
  } catch (e) {
    return null;
  }
}

/**
 * Bir karo listesini paralel olarak önceden indir (disk önbelleğine).
 * requests: [{key,time,z,x,y}]
 */
async function prefetch(requests, { concurrency = 6, onProgress = null, retries = 2 } = {}) {
  const seen = new Set();
  const uniq = [];
  for (const r of requests) {
    const time = normalizeTime(r.key, r.time);
    const k = tileKey(r.key, time, r.z, r.x, r.y);
    if (seen.has(k)) continue;
    seen.add(k);
    uniq.push({ ...r, time, k });
  }
  let done = 0;
  const result = { total: uniq.length, ok: 0, missing: 0, failed: 0 };
  const missingSamples = [];
  await runPool(uniq, concurrency, async (r) => {
    const t = await getTile(r.key, r.time, r.z, r.x, r.y, { retries });
    if (t.ok) result.ok++;
    else if (t.missing) {
      result.missing++;
      if (missingSamples.length < 12) missingSamples.push(`${r.key} ${r.time}`);
    } else result.failed++;
    done++;
    if (onProgress) onProgress(done, uniq.length);
  });
  result.missingSamples = missingSamples;
  return result;
}

/** Önbellek istatistikleri (önyükleme/README/API için) */
function stats() {
  return { ...STATS, imgCache: imgCache.size, cacheRoot: 'data/cache/tiles' };
}

module.exports = {
  CACHE_ROOT,
  timeForSource,
  normalizeTime,
  apiTileUrl,
  gibsUrl,
  tileFilePath,
  getTile,
  getTileImage,
  decodeImage,
  prefetch,
  stats,
  contentTypeFor,
};
