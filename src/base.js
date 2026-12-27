'use strict';
/**
 * Taban harita türleri (kullanıcı arayüzündeki "Harita türü" seçimi):
 *  - osm : Normal harita (OpenStreetMap standart karoları)
 *  - topo: Arazi haritası (OpenTopoMap)
 *
 * Karolar sunucu üzerinden vekillenir (/api/base/:style/:z/:x/:y) ve
 * data/cache/base/ altında disk önbelleğine alınır; böylece telefon
 * yalnızca yerel sunucuya bağlı olsa da taban harita görüntülenir.
 * Uydu/bilimsel veri katmanı bu tabanın ÜZERİNDE çizilir; saydam
 * alanlarda sokak/yer adları görünür, opak katmanlarda taban örtülür.
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { cachePath, ensureDir, sleep } = require('./util');

const CACHE_ROOT = cachePath('base');
const MAX_ZOOM = 14;

const STYLES = {
  osm: {
    url: (z, x, y) => `https://tile.openstreetmap.org/${z}/${x}/${y}.png`,
    attribution: 'Normal harita: © OpenStreetMap contributors',
  },
  topo: {
    url: (z, x, y) => {
      const s = 'abc'[(x + y) % 3];
      return `https://${s}.tile.opentopomap.org/${z}/${x}/${y}.png`;
    },
    attribution: 'Arazi haritası: © OpenTopoMap (CC BY-SA)',
  },
};

function isBaseStyle(style) {
  return Object.prototype.hasOwnProperty.call(STYLES, style);
}

async function getBaseTile(style, z, x, y) {
  const def = STYLES[style];
  if (!def) return { ok: false, status: 404, error: 'Bilinmeyen taban harita türü' };
  const tz = Number(z); const tx = Number(x); const ty = Number(y);
  const max = 2 ** tz;
  if (!Number.isInteger(tz) || !Number.isInteger(tx) || !Number.isInteger(ty) || tz < 0 || tz > MAX_ZOOM || tx < 0 || ty < 0 || tx >= max || ty >= max) {
    return { ok: false, status: 400, error: 'Geçersiz karo koordinatı' };
  }
  const file = path.join(CACHE_ROOT, style, String(tz), `${tx}_${ty}.png`);
  try {
    const buf = await fsp.readFile(file);
    return { ok: true, buf, contentType: 'image/png', fromCache: true };
  } catch (e) { /* yok */ }

  const url = def.url(tz, tx, ty);
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(20000),
        headers: { 'User-Agent': 'MusZamanMakinesi/2.1 (yerel bilimsel uygulama)' },
      });
      if (res.status === 200) {
        const buf = Buffer.from(await res.arrayBuffer());
        try {
          await ensureDir(path.dirname(file));
          const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
          await fsp.writeFile(tmp, buf);
          await fsp.rename(tmp, file);
        } catch (e) { /* yazılamasa bile döndür */ }
        return { ok: true, buf, contentType: 'image/png', fromCache: false };
      }
      if (res.status === 404) {
        await res.arrayBuffer().catch(() => {});
        return { ok: false, status: 404, error: 'Karo bulunamadı' };
      }
      lastErr = new Error(`HTTP ${res.status}`);
      await res.arrayBuffer().catch(() => {});
    } catch (e) {
      lastErr = e;
    }
    if (attempt < 2) await sleep(400 * (attempt + 1));
  }
  return { ok: false, status: 502, error: (lastErr && lastErr.message) || 'Taban karo alınamadı' };
}

module.exports = { STYLES, CACHE_ROOT, MAX_ZOOM, isBaseStyle, getBaseTile };
