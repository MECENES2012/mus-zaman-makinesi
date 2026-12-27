// Sunucu API'si, çevrimdışı önbellek yardımcıları ve yerel paket kayıtları.
// Tüm ağ çağrıları burada toplanır; app.js yalnızca bu işlevleri kullanır.

export const CACHE_TILES = 'mus-tiles-v1';
export const CACHE_API = 'mus-api-v1';
export const CACHE_SHELL = 'mus-shell-v1';

const LS_CATALOG = 'mzm.catalog.v2';
const LS_BOUNDARY = 'mzm.boundary.v2';
const LS_PACKAGES = 'mzm.packages.v1';
const LS_PREFS = 'mzm.prefs.v1';
const LS_UI = 'mzm.ui.v1';

export function lsGet(key, fallback = null) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch (e) {
    return fallback;
  }
}

export function lsSet(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch (e) {
    return false;
  }
}

export class ApiError extends Error {
  constructor(message, status, data) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.data = data || null;
  }
}

async function parseJson(res) {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (e) {
    return null;
  }
}

/** JSON isteği; HTTP hatalarında sunucunun Türkçe hata mesajını fırlatır. */
export async function apiJson(url, { method = 'GET', body, timeoutMs = 0, signal } = {}) {
  const ctrl = new AbortController();
  let timer = null;
  if (timeoutMs > 0) timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const onAbort = () => ctrl.abort();
  if (signal) {
    if (signal.aborted) ctrl.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    const res = await fetch(url, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
      cache: 'no-store',
    });
    const data = await parseJson(res);
    if (!res.ok) {
      const msg = (data && (data.error || data.message)) || `Sunucu hatası (${res.status})`;
      throw new ApiError(msg, res.status, data);
    }
    return data;
  } catch (e) {
    if (e && e.name === 'AbortError') {
      throw new ApiError('İstek zaman aşımına uğradı. Sunucu yoğun olabilir; tekrar deneyin.', 0, null);
    }
    if (e instanceof ApiError) throw e;
    throw new ApiError('Sunucuya ulaşılamıyor. Sunucunun çalıştığından ve bağlantınızdan emin olun.', 0, null);
  } finally {
    if (timer) clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

// ---------- katalog, sağlık, sınır ----------

/**
 * Veri kataloğunu getirir. Sunucuya ulaşılamazsa son başarılı kataloğun
 * localStorage kopyasını kullanır (çevrimdışı görüntüleme).
 */
export async function loadCatalog() {
  try {
    const cat = await apiJson('/api/catalog', { timeoutMs: 90000 });
    lsSet(LS_CATALOG, { savedAt: new Date().toISOString(), cat });
    return { cat, offlineFallback: false, savedAt: new Date().toISOString() };
  } catch (e) {
    const saved = lsGet(LS_CATALOG, null);
    if (saved && saved.cat && Array.isArray(saved.cat.types)) {
      return { cat: saved.cat, offlineFallback: true, savedAt: saved.savedAt, error: e.message };
    }
    throw e;
  }
}

export async function getHealth() {
  return apiJson('/api/health', { timeoutMs: 8000 });
}

export async function loadBoundary() {
  try {
    const geo = await apiJson('/api/boundary', { timeoutMs: 15000 });
    lsSet(LS_BOUNDARY, geo);
    return geo;
  } catch (e) {
    const saved = lsGet(LS_BOUNDARY, null);
    if (saved && saved.type === 'FeatureCollection') return saved;
    throw e;
  }
}

// ---------- karo adresi ----------

export function tileUrl(source, time, z, x, y) {
  return `/api/tile/${encodeURIComponent(source)}/${encodeURIComponent(time)}/${z}/${x}/${y}`;
}

// ---------- analiz işleri ----------

export function startAnalysis({ typeId, start, end, fresh = false }) {
  return apiJson('/api/analyze', { method: 'POST', body: { typeId, start, end, fresh } });
}

export function getJob(jobId) {
  return apiJson(`/api/jobs/${encodeURIComponent(jobId)}`, { timeoutMs: 15000 });
}

export function getJobResult(jobId) {
  return apiJson(`/api/jobs/${encodeURIComponent(jobId)}/result`, { timeoutMs: 60000 });
}

export function getReport(jobId) {
  return apiJson('/api/report', { method: 'POST', body: { jobId }, timeoutMs: 180000 });
}

export function samplePoint({ typeId, year, source, lat, lon }) {
  const q = new URLSearchParams({ type: typeId, year: String(year), lat: String(lat), lon: String(lon) });
  if (source) q.set('source', source);
  return apiJson(`/api/point?${q.toString()}`, { timeoutMs: 30000 });
}

// ---------- yerel bilimsel dosyalar ----------

export function getUserFiles() {
  return apiJson('/api/user-files', { timeoutMs: 30000 });
}

export function scanUserFiles() {
  return apiJson('/api/user-files/scan', { method: 'POST', body: {}, timeoutMs: 120000 });
}

export function rawFileUrl(id) {
  return `/api/user/raw/${encodeURIComponent(id)}`;
}

/** Dosyayı ilerleme olaylarıyla yükler (XHR; büyük dosyalar için akış). */
export function uploadUserFile(file, { onProgress } = {}) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/user-files/upload?name=${encodeURIComponent(file.name)}`);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.upload.onprogress = (ev) => {
      if (onProgress) onProgress(ev.lengthComputable && ev.total > 0 ? ev.loaded / ev.total : 0, ev.loaded);
    };
    xhr.onload = () => {
      let data = null;
      try {
        data = xhr.responseText ? JSON.parse(xhr.responseText) : null;
      } catch (e) {
        data = null;
      }
      if (xhr.status >= 200 && xhr.status < 300) resolve(data || {});
      else reject(new ApiError((data && data.error) || `Yükleme başarısız (${xhr.status})`, xhr.status, data));
    };
    xhr.onerror = () => reject(new ApiError('Yükleme sırasında bağlantı kesildi.', 0, null));
    xhr.onabort = () => reject(new ApiError('Yükleme iptal edildi.', 0, null));
    xhr.send(file);
  });
}

// ---------- çevrimdışı plan ve paketler ----------

export async function getOfflinePlan({ typeId, start, end, z }) {
  const q = new URLSearchParams({ typeId, start: String(start), end: String(end) });
  if (z) q.set('z', String(z));
  return apiJson(`/api/offline/plan?${q.toString()}`, { timeoutMs: 60000 });
}

export function listPackages() {
  const list = lsGet(LS_PACKAGES, []);
  return Array.isArray(list) ? list : [];
}

function writePackages(list) {
  lsSet(LS_PACKAGES, list);
  return list;
}

export function packageId({ typeId, start, end, z }) {
  return `${typeId}_${start}_${end}_${z || 'auto'}`;
}

/** Paket kaydını ekler (aynı kimlik varsa günceller). */
export function savePackage(pkg) {
  const list = listPackages().filter((p) => p.id !== pkg.id);
  list.unshift(pkg);
  return writePackages(list);
}

export function removePackage(id) {
  return writePackages(listPackages().filter((p) => p.id !== id));
}

/** Belirli kaynak + gözlem zamanı için çevrimdışı önbellekteki en yüksek zoom düzeyi. */
export function offlineMaxZoom(sourceKey, time) {
  const needle = `${sourceKey}|${time}`;
  let best = null;
  for (const p of listPackages()) {
    if (!p || !p.sourceTimes) continue;
    if (Object.prototype.hasOwnProperty.call(p.sourceTimes, needle)) {
      const z = Number(p.sourceTimes[needle]);
      if (Number.isFinite(z) && (best === null || z > best)) best = z;
    }
  }
  return best;
}

// ---------- arayüz tercihleri ----------

export function loadPrefs() {
  return lsGet(LS_PREFS, {});
}

export function savePrefs(prefs) {
  lsSet(LS_PREFS, prefs);
}

export function loadUiState() {
  return lsGet(LS_UI, {});
}

export function saveUiState(ui) {
  lsSet(LS_UI, ui);
}

// ---------- yardımcılar ----------

export function supportsOfflineCache() {
  return typeof caches !== 'undefined' && typeof navigator !== 'undefined' && navigator.onLine !== undefined;
}

export function isSecureContextOk() {
  return typeof window !== 'undefined' && (window.isSecureContext || location.hostname === 'localhost' || location.hostname === '127.0.0.1');
}

export async function storageEstimate() {
  try {
    if (navigator.storage && navigator.storage.estimate) {
      const est = await navigator.storage.estimate();
      return { usage: est.usage || 0, quota: est.quota || 0 };
    }
  } catch (e) {
    /* yoksay */
  }
  return null;
}
