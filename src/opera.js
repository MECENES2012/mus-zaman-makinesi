'use strict';
/**
 * OPERA Dinamik Yüzey Suyu (HLS) — yıl başına en iyi açık-gökyüzü gözleminin seçimi.
 *
 * GIBS'te OPERA günlüktür; yaz aylarında birçok gün bulutlu ya da ilin yalnızca bir
 * bölümünü kapsar. Her yıl için 15 Haziran – 28 Eylül arasında 5 günlük aralıkla
 * aday tarihler taranır (z6 tek karo üzerinden, hızlı), açık gözlem kapsamı en yüksek
 * tarih seçilir. Sonuçlar `data/cache/opera_dates.json` dosyasında saklanır ve
 * config üzerinden `timeForSource('opera', yıl)` için geçerli tarih yapılır.
 */
const { getTile, decodeImage } = require('./gibs');
const { getGrid } = require('./raster');
const { getColormap, lookupRgb } = require('./colormaps');
const { OPERA_SCAN_YEARS, setOperaDate } = require('./config');
const { cachePath, readJson, writeJsonAtomic, runPool } = require('./util');

const CACHE_FILE = cachePath('opera_dates.json');
const TTL_MS = 14 * 24 * 3600 * 1000;
const MIN_CLEAR_PCT = 60; // "iyi" gözlem eşiği: il alanının en az %60'ı açık gözlenmiş
const MIN_USABLE_PCT = 10; // bunun altındaki kapsama "veri yok" sayılır
const CANDIDATE_STEP_DAYS = 5;

let mem = null;
let scanning = null;

/** 15 Haziran'dan başlayarak 28 Eylül'e kadar 5 günlük aralıkla "MM-DD" listesi */
function candidateDates() {
  const out = [];
  const d = new Date(Date.UTC(2024, 5, 15));
  for (let i = 0; i < 40; i++) {
    const md = d.toISOString().slice(5, 10);
    if (md > '09-28') break;
    out.push(md);
    d.setUTCDate(d.getUTCDate() + CANDIDATE_STEP_DAYS);
  }
  return out;
}

const CLASS_CODES = {};
function operaCodes() {
  if (CLASS_CODES.lut) return CLASS_CODES;
  const lut = getColormap('OPERA_Dynamic_Surface_Water_Extent');
  const code = (cls) => {
    const it = lut.entries.find((e) => e.cls === cls);
    return it ? it.code : -1;
  };
  CLASS_CODES.lut = lut;
  CLASS_CODES.notWater = code('Not Water');
  CLASS_CODES.open = code('Open Water');
  CLASS_CODES.partial = code('Partial Surface Water');
  CLASS_CODES.snow = code('Snow/Ice');
  CLASS_CODES.cloud = code('Cloud');
  return CLASS_CODES;
}

/** z6 karo içinden sınıf sayaçları */
function countZ6(img, grid) {
  const C = operaCodes();
  const tile = grid.tiles[0];
  let notWater = 0, open = 0, partial = 0, snow = 0, cloud = 0, transparent = 0;
  const data = img.data;
  for (let m = 0; m < tile.members.length; m++) {
    const i = tile.members[m];
    const p = ((((grid.gy[i] & 255) << 8) | (grid.gx[i] & 255)) << 2);
    if (data[p + 3] < 128) { transparent++; continue; }
    const hit = lookupRgb(C.lut, data[p], data[p + 1], data[p + 2], 0);
    if (!hit) continue;
    if (hit.code === C.notWater) notWater++;
    else if (hit.code === C.open) open++;
    else if (hit.code === C.partial) partial++;
    else if (hit.code === C.snow) snow++;
    else if (hit.code === C.cloud) cloud++;
  }
  const n = grid.count;
  const water = open + partial;
  const clear = notWater + open + partial;
  const pct = (v) => Math.round((1000 * v) / n) / 10;
  return {
    clearPct: pct(clear),
    waterPct: Math.round((10000 * water) / n) / 100,
    cloudPct: pct(cloud),
    snowPct: pct(snow),
    observedPct: pct(clear + snow),
  };
}

async function scanYear(year, { concurrency = 4 } = {}) {
  const grid = getGrid(6);
  const tile = grid.tiles[0];
  const dates = candidateDates();
  const rows = new Array(dates.length);
  await runPool(dates.map((md, i) => ({ md, i })), concurrency, async ({ md, i }) => {
    const time = `${year}-${md}`;
    const r = await getTile('opera', time, 6, tile.tx, tile.ty, { retries: 1, timeout: 15000 });
    if (!r.ok) { rows[i] = { md, ok: false, error: r.error || 'yok' }; return; }
    try {
      const img = decodeImage(r.buf, 'png');
      rows[i] = { md, ok: true, ...countZ6(img, grid) };
    } catch (e) {
      rows[i] = { md, ok: false, error: 'çözülemedi' };
    }
  });
  const okRows = rows.filter((r) => r.ok);
  const clearRows = okRows.filter((r) => r.clearPct >= 1).sort((a, b) => b.clearPct - a.clearPct || b.observedPct - a.observedPct);
  if (!clearRows.length || clearRows[0].clearPct < MIN_USABLE_PCT) {
    return { date: null, ok: false, reason: 'yaz döneminde açık gözlem yok', checked: okRows.length, candidates: [] };
  }
  // "İyi" (≥ %60 açık kapsam) adaylar arasından açık kapsamı en yüksek olanı seç.
  // Aynı kapsamdaysa bulutsuzluk oranı (clear / (clear+cloud)) yüksek olan tercih edilir.
  const best = clearRows[0];
  const good = best.clearPct >= MIN_CLEAR_PCT;
  return {
    date: `${year}-${best.md}`,
    ok: true,
    good,
    clearPct: best.clearPct,
    waterPct: best.waterPct,
    cloudPct: best.cloudPct,
    snowPct: best.snowPct,
    observedPct: best.observedPct,
    candidates: clearRows.slice(0, 6).map((r) => ({ date: `${year}-${r.md}`, clearPct: r.clearPct, cloudPct: r.cloudPct, waterPct: r.waterPct })),
  };
}

function applyToConfig(years) {
  for (const [y, info] of Object.entries(years || {})) {
    if (info && info.ok && info.date) setOperaDate(Number(y), info.date);
  }
}

/**
 * Tüm yıllar için OPERA gözlem tarihleri (önbellekli).
 * @returns {Promise<{years:Object, scannedAt:string, fromCache:boolean}>}
 */
async function getOperaDates({ force = false, onProgress = null } = {}) {
  if (mem && !force) return mem;
  const disk = await readJson(CACHE_FILE, null);
  const fresh = disk && Date.now() - new Date(disk.scannedAt).getTime() < TTL_MS;
  if (disk && fresh && !force && OPERA_SCAN_YEARS.every((y) => disk.years && Object.prototype.hasOwnProperty.call(disk.years, String(y)))) {
    mem = { ...disk, fromCache: true };
    applyToConfig(mem.years);
    return mem;
  }
  if (scanning) return scanning;
  scanning = (async () => {
    const base = disk && disk.years ? { ...disk.years } : {};
    const years = { ...base };
    const todo = OPERA_SCAN_YEARS.filter((y) => force || !years[String(y)]);
    let done = 0;
    for (const y of todo) {
      try {
        // Tarama sırasında o yıl için geçici olarak en iyi bilinen tarihi kullanma
        years[String(y)] = await scanYear(y);
      } catch (e) {
        years[String(y)] = { date: null, ok: false, reason: e.message };
      }
      done++;
      if (onProgress) onProgress(done, todo.length, y);
    }
    const out = { scannedAt: new Date().toISOString(), years };
    try { await writeJsonAtomic(CACHE_FILE, out, true); } catch (e) { /* önbellek yazılamasa da devam */ }
    mem = { ...out, fromCache: false };
    applyToConfig(mem.years);
    return mem;
  })();
  try {
    return await scanning;
  } finally {
    scanning = null;
  }
}

/** Belirli bir yıl için en iyi gözlem bilgisi (tarama yapılmadan önce null) */
function operaInfo(year) {
  if (!mem || !mem.years) return null;
  return mem.years[String(year)] || null;
}

module.exports = { getOperaDates, operaInfo, candidateDates, scanYear, MIN_CLEAR_PCT, MIN_USABLE_PCT };
