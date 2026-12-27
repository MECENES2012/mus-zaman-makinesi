'use strict';
/**
 * NASA POWER API istemcisi: Muş il merkezi (41.9085 D, 39.0106 K) için
 * MERRA-2 tabanlı aylık ortalama 2 m hava sıcaklığı (T2M, °C), 1984–2026.
 *
 * Sonuçlar `data/cache/power_T2M.json` dosyasında saklanır (3 gün tazelik).
 * API erişilemezse son önbellek kullanılır; o da yoksa null döner.
 */
const { cachePath, readJson, writeJsonAtomic, runPool } = require('./util');
const { PROVINCE } = require('./config');

const START = 1984;
const END = 2026;
const CACHE_FILE = cachePath('power_T2M.json');
const TTL_MS = 3 * 24 * 3600 * 1000;

let memCache = null;

function buildUrl() {
  const { lat, lon } = PROVINCE.center;
  return (
    'https://power.larc.nasa.gov/api/temporal/monthly/point?parameters=T2M&community=AG' +
    `&longitude=${lon}&latitude=${lat}&format=JSON&start=${START}&end=${END}&time-standard=UTC`
  );
}

function parse(raw) {
  const t = raw && raw.properties && raw.properties.parameter && raw.properties.parameter.T2M;
  if (!t) throw new Error('POWER yanıtında T2M parametresi bulunamadı');
  const byYear = new Map();
  for (const [k, v] of Object.entries(t)) {
    if (typeof v !== 'number' || v <= -900) continue;
    const y = Number(k.slice(0, 4));
    const m = Number(k.slice(4));
    if (m < 1 || m > 12) continue; // 13 = POWER'ın kendi yıllık özeti; yıllık ortalamayı aylardan kendimiz hesaplıyoruz
    if (!byYear.has(y)) byYear.set(y, {});
    byYear.get(y)[m] = v;
  }
  const years = {};
  for (const [y, months] of [...byYear.entries()].sort((a, b) => a[0] - b[0])) {
    const vals = Object.values(months);
    const mean = vals.reduce((s, v) => s + v, 0) / vals.length;
    years[y] = {
      annual: Math.round(mean * 100) / 100,
      july: months[7] !== undefined ? Math.round(months[7] * 100) / 100 : null,
      monthCount: vals.length,
      complete: vals.length === 12,
      monthly: months,
    };
  }
  return years;
}

/**
 * @returns {Promise<{years:object, source:string, url:string, fetchedAt:string, fromCache:boolean, stale:boolean}|null>}
 */
async function getPowerT2M({ force = false } = {}) {
  if (memCache && !force) return memCache;
  const disk = await readJson(CACHE_FILE, null);
  const fresh = disk && Date.now() - new Date(disk.fetchedAt).getTime() < TTL_MS;
  if (disk && fresh && !force) {
    memCache = { ...disk, fromCache: true, stale: false };
    return memCache;
  }
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(buildUrl(), { signal: AbortSignal.timeout(30000), headers: { 'User-Agent': 'MusZamanMakinesi/2.0' } });
      if (!res.ok) throw new Error(`POWER API HTTP ${res.status}`);
      const raw = await res.json();
      const years = parse(raw);
      if (!Object.keys(years).length) throw new Error('POWER yanıtı boş');
      const out = {
        source: 'NASA POWER (MERRA-2) — T2M, aylık ortalama 2 m hava sıcaklığı',
        url: buildUrl(),
        lon: PROVINCE.center.lon,
        lat: PROVINCE.center.lat,
        fetchedAt: new Date().toISOString(),
        apiVersion: raw.header && raw.header.api ? raw.header.api.version : undefined,
        years,
      };
      await writeJsonAtomic(CACHE_FILE, out);
      memCache = { ...out, fromCache: false, stale: false };
      return memCache;
    } catch (e) {
      lastErr = e;
      await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
    }
  }
  if (disk) {
    memCache = { ...disk, fromCache: true, stale: true, warning: lastErr ? lastErr.message : undefined };
    return memCache;
  }
  return null;
}

module.exports = { getPowerT2M, START, END };
