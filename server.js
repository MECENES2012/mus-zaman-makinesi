'use strict';
/**
 * MUŞ ZAMAN MAKİNESİ — HTTP sunucusu (yalnızca Node.js çekirdek modülleri).
 *
 *  - public/          : statik arayüz (Leaflet + vanilla JS)
 *  - /api/tile/...    : NASA GIBS karo vekili + disk önbelleği
 *  - /api/catalog     : veri türleri, kaynaklar, yıl durumları, lejantlar
 *  - /api/analyze ... : arka plan analiz işleri, sonuç ve rapor
 *  - /api/user-files  : data/user/ altındaki bilimsel dosyaların dizini/yükleme
 *  - /api/offline/plan: çevrimdışı ön indirme için karo listesi
 */
const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const { pipeline } = require('stream/promises');

const { ROOT, dataPath, formatDateTR } = require('./src/util');
const { TYPES_BY_ID, TYPES, SOURCES, YEARS, PROVINCE, OPERA_DATES } = require('./src/config');
const { timeForSource, getTile, contentTypeFor, stats: gibsStats } = require('./src/gibs');
const { getBaseTile, isBaseStyle } = require('./src/base');
const { getGrid } = require('./src/raster');
const { getOperaDates } = require('./src/opera');
const { getPowerT2M } = require('./src/power');
const { buildCatalog } = require('./src/catalog');
const analysis = require('./src/analysis');
const { generateReport, reportEngineInfo } = require('./src/report');
const userdata = require('./src/userdata');
const { samplePoint } = require('./src/point');
const { resolveSourceKey, yearStatus, dataYears } = require('./src/analysis/common');
const pkg = require('./package.json');

const PORT = Number(process.env.PORT) || 8090;
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = path.join(ROOT, 'public');
const MAX_UPLOAD_BYTES = 512 * 1024 * 1024;
const MAX_JSON_BYTES = 256 * 1024;

// ---------- küçük HTTP yardımcıları ----------

function sendJson(res, status, obj, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function sendText(res, status, text, extraHeaders = {}) {
  const body = Buffer.from(String(text), 'utf8');
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': body.length, ...extraHeaders });
  res.end(body);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let aborted = false;
    req.on('data', (c) => {
      if (aborted) return;
      size += c.length;
      if (size > limit) {
        aborted = true;
        const err = new Error('İstek gövdesi çok büyük');
        err.status = 413;
        reject(err);
        req.resume();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!aborted) resolve(Buffer.concat(chunks));
    });
    req.on('error', (e) => {
      if (!aborted) reject(e);
    });
  });
}

async function readJsonBody(req) {
  const buf = await readBody(req, MAX_JSON_BYTES);
  if (!buf.length) return {};
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch (e) {
    const err = new Error('Geçersiz JSON gövdesi');
    err.status = 400;
    throw err;
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.geojson': 'application/geo+json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.csv': 'text/csv; charset=utf-8',
};

// ---------- açılış ısınması (OPERA tarihleri, POWER, katalog) ----------

const warm = {
  startedAt: null,
  finishedAt: null,
  done: false,
  operaScanning: true,
  operaProgress: null,
  operaError: null,
  powerError: null,
};
let catalogCache = null;
let readyPromise = null;
let boundaryCache = null;

async function warmUp() {
  warm.startedAt = new Date().toISOString();
  warm.operaScanning = true;
  const operaP = getOperaDates({
    onProgress: (d, t, y) => {
      warm.operaProgress = `${d}/${t} (${y})`;
    },
  })
    .catch((e) => {
      warm.operaError = e && e.message ? e.message : String(e);
      return null;
    })
    .finally(() => {
      warm.operaScanning = false;
    });
  const powerP = Promise.race([
    getPowerT2M().catch((e) => {
      warm.powerError = e && e.message ? e.message : String(e);
      return null;
    }),
    new Promise((r) => setTimeout(() => r(null), 9000)),
  ]);
  const [opera, power] = await Promise.all([operaP, powerP]);
  catalogCache = buildCatalog({ opera, power, reportEngine: reportEngineInfo() });
  warm.done = true;
  warm.finishedAt = new Date().toISOString();
  console.log(`[hazır] Katalog oluşturuldu (${formatDateTR()}).`);
  return catalogCache;
}

function ensureReady() {
  if (!readyPromise) readyPromise = warmUp().catch((e) => {
    console.error('[hata] Isınma başarısız:', e);
    catalogCache = buildCatalog({ reportEngine: reportEngineInfo() });
    warm.done = true;
    return catalogCache;
  });
  return readyPromise;
}

function loadBoundary() {
  if (!boundaryCache) boundaryCache = fs.readFileSync(dataPath('mus.geojson'), 'utf8');
  return boundaryCache;
}

// ---------- rapor işleri ----------

function ensureReport(job) {
  if (job.report) return Promise.resolve(job.report);
  if (!job.reportPromise) {
    job.reportPromise = generateReport(job.result)
      .then((r) => {
        job.report = r;
        return r;
      })
      .finally(() => {
        job.reportPromise = null;
      });
  }
  return job.reportPromise;
}

// ---------- statik dosyalar ----------

async function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(res, 405, 'Yöntem desteklenmiyor', { Allow: 'GET, HEAD' });
  let rel = pathname === '/' ? '/index.html' : pathname;
  if (rel.endsWith('/')) rel += 'index.html';
  const rootAbs = path.resolve(PUBLIC_DIR);
  const abs = path.resolve(rootAbs, '.' + rel);
  if (!abs.startsWith(rootAbs + path.sep)) return sendText(res, 403, 'Yasak');
  let stat;
  try {
    stat = await fsp.stat(abs);
  } catch (e) {
    return sendText(res, 404, 'Bulunamadı');
  }
  if (!stat.isFile()) return sendText(res, 404, 'Bulunamadı');
  const ext = path.extname(abs).toLowerCase();
  const extLowerName = path.basename(abs).toLowerCase();
  const isVendor = abs.startsWith(path.join(rootAbs, 'vendor') + path.sep);
  const headers = {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': extLowerName === 'sw.js' ? 'no-cache' : isVendor ? 'public, max-age=604800' : 'no-cache',
    'X-Content-Type-Options': 'nosniff',
  };
  if (extLowerName === 'sw.js') headers['Service-Worker-Allowed'] = '/';
  res.writeHead(200, headers);
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(abs).on('error', () => res.end()).pipe(res);
}

// ---------- çevrimdışı plan ----------

function availableKeysForYear(type, y) {
  const def = resolveSourceKey(type.id, y);
  const out = [];
  const add = (k) => {
    if (k && !out.includes(k)) out.push(k);
  };
  if (def) add(def);
  for (const k of type.sources) {
    const s = SOURCES[k];
    if (s && !s.static && s.years.includes(y)) add(k);
  }
  for (const k of type.sources) {
    const s = SOURCES[k];
    if (s && s.static && y >= s.years[0]) add(k);
  }
  return out;
}

function offlinePlan({ typeId, start, end, z }) {
  const type = TYPES_BY_ID[typeId];
  if (!type) return { error: 'Bilinmeyen veri türü' };
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < YEARS.min || end > YEARS.max || start > end) return { error: `Yıllar ${YEARS.min}–${YEARS.max} arasında ve başlangıç ≤ bitiş olmalıdır` };
  if (z !== null && z !== undefined && (!Number.isInteger(z) || z < 6 || z > 10)) return { error: 'Zoom düzeyi 6–10 arasında tam sayı olmalıdır' };
  const seen = new Set();
  const tiles = [];
  const bySource = {};
  const gridCache = new Map();
  const gridFor = (zz) => {
    if (!gridCache.has(zz)) gridCache.set(zz, getGrid(zz));
    return gridCache.get(zz);
  };
  for (let y = start; y <= end; y++) {
    for (const key of availableKeysForYear(type, y)) {
      const src = SOURCES[key];
      const zz = z ? Math.min(z, src.zMax) : src.zAnalysis;
      const time = timeForSource(key, y);
      const grid = gridFor(zz);
      for (const t of grid.tiles) {
        const url = `/api/tile/${key}/${time}/${zz}/${t.tx}/${t.ty}`;
        if (seen.has(url)) continue;
        seen.add(url);
        tiles.push({ url, source: key, time, z: zz, x: t.tx, y: t.ty });
        bySource[key] = (bySource[key] || 0) + 1;
      }
    }
  }
  return {
    typeId,
    typeName: type.name,
    start,
    end,
    z: z || null,
    count: tiles.length,
    bySource,
    extra: ['/api/boundary', '/api/catalog'],
    tiles,
  };
}

// ---------- istek yönlendirici ----------

async function handleApi(req, res, url, p) {
  const method = req.method || 'GET';

  if (method === 'GET' && p === '/api/health') {
    return sendJson(res, 200, {
      ok: true,
      version: pkg.version,
      time: new Date().toISOString(),
      serverTimeTR: formatDateTR(),
      uptimeSec: Math.round(process.uptime()),
      warmup: { ...warm, catalogReady: !!catalogCache },
      operaDates: OPERA_DATES,
      tileCache: gibsStats(),
      reportEngine: (({ llmConfigured, model, provider, deterministicEngine }) => ({ llmConfigured, model, provider, deterministicEngine }))(reportEngineInfo()),
    });
  }

  if (method === 'GET' && p === '/api/catalog') {
    const cat = catalogCache || (await ensureReady());
    return sendJson(res, 200, cat);
  }

  if (method === 'GET' && p === '/api/boundary') {
    return sendJson(res, 200, JSON.parse(loadBoundary()), { 'Cache-Control': 'public, max-age=3600' });
  }

  // /api/base/:style/:z/:x/:y  (taban harita türleri: osm = normal, topo = arazi)
  if (method === 'GET' && p.startsWith('/api/base/')) {
    const parts = p.split('/').filter(Boolean); // api, base, style, z, x, y
    if (parts.length !== 6) return sendJson(res, 400, { error: 'Taban karo adresi şu biçimde olmalı: /api/base/tür/z/x/y' });
    const [, , style, z, x, y] = parts;
    if (!isBaseStyle(style)) return sendJson(res, 404, { error: 'Bilinmeyen taban harita türü' });
    const t = await getBaseTile(style, z, x, y);
    if (!t.ok) return sendJson(res, t.status || 502, { error: t.error || 'Taban karo alınamadı' });
    res.writeHead(200, {
      'Content-Type': t.contentType || 'image/png',
      'Content-Length': t.buf.length,
      'Cache-Control': 'public, max-age=86400',
      'X-Tile-Cache': t.fromCache ? 'hit' : 'miss',
      'X-Content-Type-Options': 'nosniff',
    });
    return res.end(t.buf);
  }

  // /api/tile/:source/:time/:z/:x/:y
  if (method === 'GET' && p.startsWith('/api/tile/')) {
    const parts = p.split('/').filter(Boolean); // api, tile, source, time, z, x, y
    if (parts.length !== 7) return sendJson(res, 400, { error: 'Karo adresi şu biçimde olmalı: /api/tile/kaynak/tarih/z/x/y' });
    const [, , source, time, z, x, y] = parts;
    if (!SOURCES[source]) return sendJson(res, 404, { error: 'Bilinmeyen kaynak' });
    let t;
    try {
      t = await getTile(source, time, z, x, y);
    } catch (e) {
      return sendJson(res, 400, { error: e.message || 'Geçersiz karo isteği' });
    }
    if (!t.ok) {
      return sendJson(res, t.missing ? 404 : 502, { error: t.missing ? 'Karo bulunamadı' : t.error || 'Karo alınamadı' });
    }
    res.writeHead(200, {
      'Content-Type': t.contentType || contentTypeFor(source),
      'Content-Length': t.buf.length,
      'Cache-Control': 'public, max-age=86400',
      'X-Tile-Cache': t.fromCache ? 'hit' : 'miss',
      'X-Content-Type-Options': 'nosniff',
    });
    return res.end(t.buf);
  }

  if (method === 'GET' && p === '/api/point') {
    const q = url.searchParams;
    const typeId = q.get('type');
    const year = Number(q.get('year'));
    const lat = Number(q.get('lat'));
    const lon = Number(q.get('lon'));
    const type = TYPES_BY_ID[typeId];
    if (!type) return sendJson(res, 400, { ok: false, error: 'Bilinmeyen veri türü' });
    if (!Number.isInteger(year) || year < YEARS.min || year > YEARS.max) return sendJson(res, 400, { ok: false, error: 'Geçersiz yıl' });
    let sourceKey = q.get('source');
    if (!sourceKey) sourceKey = resolveSourceKey(typeId, year);
    if (!sourceKey) return sendJson(res, 404, { ok: false, error: `${year} yılı için bu veri türünde yıla özgü veri yok` });
    const r = await samplePoint({ typeId, year, sourceKey, lat, lon });
    if (!r.ok) return sendJson(res, r.status || 404, { ok: false, error: r.reason || 'Nokta okunamadı' });
    return sendJson(res, 200, r);
  }

  if (method === 'POST' && p === '/api/analyze') {
    const body = await readJsonBody(req);
    const start = Number(body.start);
    const end = Number(body.end);
    const typeId = String(body.typeId || '');
    let out;
    try {
      out = analysis.startJob({ typeId, start, end, fresh: body.fresh === true });
    } catch (e) {
      return sendJson(res, e.status || 400, { error: e.message || 'Geçersiz analiz isteği' });
    }
    return sendJson(res, 202, { jobId: out.job.id, job: analysis.publicJob(out.job), reused: out.reused });
  }

  let m = p.match(/^\/api\/jobs\/([a-z0-9]+)$/i);
  if (method === 'GET' && m) {
    const job = analysis.getJob(m[1]);
    if (!job) return sendJson(res, 404, { error: 'İş bulunamadı' });
    return sendJson(res, 200, analysis.publicJob(job));
  }

  m = p.match(/^\/api\/jobs\/([a-z0-9]+)\/result$/i);
  if (method === 'GET' && m) {
    const job = analysis.getJob(m[1]);
    if (!job) return sendJson(res, 404, { error: 'İş bulunamadı' });
    if (!job.result) return sendJson(res, 409, { error: job.status === 'error' ? job.error || 'Analiz başarısız' : 'Analiz henüz tamamlanmadı', status: job.status });
    return sendJson(res, 200, job.result);
  }

  if (method === 'POST' && p === '/api/report') {
    const body = await readJsonBody(req);
    const job = analysis.getJob(String(body.jobId || ''));
    if (!job) return sendJson(res, 404, { error: 'İş bulunamadı' });
    if (!job.result) return sendJson(res, 409, { error: 'Rapor için analiz sonucu henüz hazır değil' });
    const rep = await ensureReport(job);
    return sendJson(res, 200, rep);
  }

  if (method === 'GET' && p === '/api/user-files') {
    const idx = await userdata.getIndex();
    return sendJson(res, 200, { scannedAt: idx.scannedAt, root: idx.root, count: idx.count, summary: idx.summary, files: idx.files });
  }

  if (method === 'POST' && p === '/api/user-files/scan') {
    const idx = await userdata.scanFiles();
    return sendJson(res, 200, { scannedAt: idx.scannedAt, root: idx.root, count: idx.count, summary: idx.summary, files: idx.files });
  }

  if (method === 'POST' && p === '/api/user-files/upload') {
    const rawName = url.searchParams.get('name') || '';
    if (!rawName.trim()) return sendJson(res, 400, { error: 'Dosya adı (name parametresi) gerekli' });
    const cl = Number(req.headers['content-length']);
    if (Number.isFinite(cl) && cl > MAX_UPLOAD_BYTES) return sendJson(res, 413, { error: `Dosya çok büyük (üst sınır ${Math.round(MAX_UPLOAD_BYTES / (1024 * 1024))} MB)` });
    const safeName = await userdata.uniqueUploadName(rawName);
    await fsp.mkdir(userdata.USER_DIR, { recursive: true });
    const tmp = path.join(userdata.USER_DIR, `.upload-${Date.now()}-${Math.random().toString(36).slice(2)}.part`);
    let size = 0;
    try {
      await pipeline(
        req,
        async function* (source) {
          for await (const chunk of source) {
            size += chunk.length;
            if (size > MAX_UPLOAD_BYTES) {
              const err = new Error('Dosya çok büyük');
              err.status = 413;
              throw err;
            }
            yield chunk;
          }
        },
        fs.createWriteStream(tmp)
      );
      await fsp.rename(tmp, path.join(userdata.USER_DIR, safeName));
    } catch (e) {
      await fsp.unlink(tmp).catch(() => {});
      const status = e.status || (e && e.code === 'ECONNRESET' ? 400 : 500);
      return sendJson(res, status, { error: e.message || 'Yükleme başarısız' });
    }
    const idx = await userdata.scanFiles();
    const file = idx.files.find((f) => f.relPath === safeName) || null;
    return sendJson(res, 201, { name: safeName, size, file, summary: idx.summary, scannedAt: idx.scannedAt });
  }

  m = p.match(/^\/api\/user\/raw\/([a-z0-9_]+)$/i);
  if ((method === 'GET' || method === 'HEAD') && m) {
    const r = await userdata.resolveRawFile(m[1]);
    if (!r) return sendJson(res, 404, { error: 'Dosya dizinde bulunamadı' });
    let stat;
    try {
      stat = await fsp.stat(r.abs);
    } catch (e) {
      return sendJson(res, 404, { error: 'Dosya diskte bulunamadı' });
    }
    const ext = path.extname(r.abs).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': stat.size,
      'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(r.file.name)}`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    if (method === 'HEAD') return res.end();
    return fs.createReadStream(r.abs).on('error', () => res.end()).pipe(res);
  }

  if (method === 'GET' && p === '/api/offline/plan') {
    const q = url.searchParams;
    const typeId = q.get('typeId') || '';
    const start = Number(q.get('start'));
    const end = Number(q.get('end'));
    const zRaw = q.get('z');
    const z = zRaw === null || zRaw === '' ? null : Number(zRaw);
    const plan = offlinePlan({ typeId, start, end, z });
    if (plan.error) return sendJson(res, 400, { error: plan.error });
    return sendJson(res, 200, plan);
  }

  return sendJson(res, 404, { error: 'Uç nokta bulunamadı' });
}

const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch (e) {
    return sendJson(res, 400, { error: 'Geçersiz istek adresi' });
  }
  let p;
  try {
    p = decodeURIComponent(url.pathname);
  } catch (e) {
    return sendJson(res, 400, { error: 'Geçersiz adres kodlaması' });
  }
  try {
    if (p.startsWith('/api/')) return await handleApi(req, res, url, p);
    return await serveStatic(req, res, p);
  } catch (e) {
    const status = e && e.status ? e.status : 500;
    if (!res.headersSent) sendJson(res, status, { error: (e && e.message) || 'Sunucu hatası' });
    else res.end();
    if (status >= 500) console.error('[hata]', req.method, p, e);
  }
});

server.on('clientError', (err, socket) => {
  if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
});

server.listen(PORT, HOST, () => {
  console.log('');
  console.log('  MUŞ ZAMAN MAKİNESİ — sunucu hazır');
  console.log(`  Yerel:    http://localhost:${PORT}`);
  const nets = os.networkInterfaces();
  for (const list of Object.values(nets)) {
    for (const n of list || []) {
      if (n.family === 'IPv4' && !n.internal) console.log(`  Ağ:       http://${n.address}:${PORT}  (aynı Wi-Fi ağındaki telefonlar için)`);
    }
  }
  console.log(`  Veri:     ${dataPath('user')} (yerel bilimsel dosyalarınız)`);
  console.log('');
  ensureReady();
  userdata
    .getIndex()
    .then((idx) => console.log(`[veri] data/user dizini: ${idx.count} dosya (${idx.summary.imagery} görüntü, ${idx.summary.viewable} haritada gösterilebilir)`))
    .catch((e) => console.warn('[veri] Dizin taranamadı:', e.message));
});

process.on('unhandledRejection', (e) => {
  console.error('[yakalanmayan promise]', e && e.message ? e.message : e);
});
