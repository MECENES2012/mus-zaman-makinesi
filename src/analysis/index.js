'use strict';
/**
 * Analiz motoru yönlendiricisi ve arka plan iş (job) yöneticisi.
 *
 * - Her veri türü kendi motoruna (temperature, ndvi, settlement, water,
 *   landcover, snow, rgb) yönlendirilir.
 * - İşler sırayla (tek eşzamanlı) çalıştırılır; ilerleme durumu yoklanabilir.
 * - Başarılı sonuçlar `data/cache/analysis/` altında 14 gün saklanır
 *   (OPERA gözlem tarihleri değişirse su analizi önbelleği geçersiz olur).
 */
const path = require('path');
const { TYPES_BY_ID, YEARS, OPERA_DATES } = require('../config');
const { cachePath, readJson, writeJsonAtomic } = require('../util');
const { resolveSourceKey, dataYears } = require('./common');

const ENGINES = {
  temperature: require('./temperature').analyzeTemperature,
  ndvi: require('./ndvi').analyzeNdvi,
  settlement: require('./settlement').analyzeSettlement,
  water: require('./water').analyzeWater,
  landcover: require('./landcover').analyzeLandcover,
  snow: require('./snow').analyzeSnow,
  rgb: require('./rgb').analyzeRgb,
};

const CACHE_DIR = cachePath('analysis');
const RESULT_TTL_MS = 14 * 24 * 3600 * 1000;
const MAX_JOBS = 40;
const jobs = new Map();
let queue = Promise.resolve();
let counter = 0;

function validateRequest(typeId, start, end) {
  const t = TYPES_BY_ID[typeId];
  if (!t) return { error: `Bilinmeyen veri türü: ${typeId}` };
  if (!ENGINES[t.analysis.engine]) return { error: `Bu veri türü için analiz motoru tanımlı değil: ${typeId}` };
  if (!Number.isInteger(start) || !Number.isInteger(end)) return { error: 'Başlangıç ve bitiş yılları tam sayı olmalıdır.' };
  if (start < YEARS.min || end > YEARS.max) return { error: `Yıllar ${YEARS.min}–${YEARS.max} arasında olmalıdır.` };
  if (start > end) return { error: 'Başlangıç yılı, bitiş yılından büyük olamaz.' };
  return { type: t };
}

/** Önbellek anahtarı: tür + aralık (+ su için OPERA gözlem tarihleri) */
function cacheKey(typeId, start, end) {
  let extra = '';
  if (typeId === 'su') {
    extra = '|' + dataYears('su').filter((y) => y >= start && y <= end).map((y) => OPERA_DATES[y] || 'x').join(',');
  }
  return `${typeId}_${start}_${end}${extra}`;
}

function cacheFile(typeId, start, end) {
  const safe = cacheKey(typeId, start, end).replace(/[^a-zA-Z0-9_,-]/g, '_');
  return path.join(CACHE_DIR, `${safe}.json`);
}

function trimJobs() {
  if (jobs.size <= MAX_JOBS) return;
  const finished = [...jobs.values()].filter((j) => j.status === 'done' || j.status === 'error').sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  while (jobs.size > MAX_JOBS && finished.length) {
    const j = finished.shift();
    jobs.delete(j.id);
  }
}

async function runJob(job, { fresh = false } = {}) {
  job.status = 'running';
  job.startedAt = new Date().toISOString();
  job.progress = 0.01;
  job.message = 'Analiz hazırlanıyor…';
  try {
    const file = cacheFile(job.typeId, job.start, job.end);
    let result = null;
    if (!fresh) {
      const cached = await readJson(file, null);
      if (cached && cached.result && Date.now() - new Date(cached.savedAt).getTime() < RESULT_TTL_MS) {
        result = { ...cached.result, fromCache: true };
        job.message = 'Önbellekteki analiz sonucu kullanılıyor…';
        job.progress = 0.97;
      }
    }
    if (!result) {
      const engine = ENGINES[TYPES_BY_ID[job.typeId].analysis.engine];
      const out = await engine({
        start: job.start,
        end: job.end,
        progress: (p, msg) => {
          const v = Number(p);
          if (Number.isFinite(v)) job.progress = Math.max(job.progress, Math.min(0.97, v));
          if (msg) job.message = msg;
        },
      });
      result = { ...out, fromCache: false };
      // Önbelleğe yazmayı beklemeden devam et; hata olsa bile sonucu döndür.
      writeJsonAtomic(file, { savedAt: new Date().toISOString(), result }).catch(() => {});
    }
    job.result = result;
    job.progress = 1;
    job.message = 'Analiz tamamlandı';
    job.status = 'done';
    job.finishedAt = new Date().toISOString();
  } catch (e) {
    job.error = e && e.message ? e.message : String(e);
    job.message = 'Analiz sırasında bir hata oluştu';
    job.progress = 1;
    job.status = 'error';
    job.finishedAt = new Date().toISOString();
  }
}

/**
 * Yeni analiz işi başlat (kuyruğa alır). Aynı tür ve aralık için zaten sırada
 * bekleyen/çalışan bir iş varsa onu döndürür.
 */
function startJob({ typeId, start, end, fresh = false }) {
  const v = validateRequest(typeId, start, end);
  if (v.error) {
    const err = new Error(v.error);
    err.status = 400;
    throw err;
  }
  for (const j of jobs.values()) {
    if (j.typeId === typeId && j.start === start && j.end === end && (j.status === 'queued' || j.status === 'running')) return { job: j, reused: true };
  }
  const job = {
    id: `j${Date.now().toString(36)}${(++counter).toString(36)}`,
    typeId,
    start,
    end,
    status: 'queued',
    progress: 0,
    message: 'Sıraya alındı',
    createdAt: new Date().toISOString(),
    startedAt: null,
    finishedAt: null,
    error: null,
    result: null,
    report: null,
    reportPromise: null,
  };
  jobs.set(job.id, job);
  trimJobs();
  // Kuyruk: işler sırayla çalışır; bir işin hata vermesi kuyruğu kilitlemez.
  queue = queue.then(() => runJob(job, { fresh })).catch(() => {});
  return { job, reused: false };
}

function getJob(id) {
  return jobs.get(id) || null;
}

function publicJob(job) {
  if (!job) return null;
  return {
    id: job.id,
    typeId: job.typeId,
    start: job.start,
    end: job.end,
    status: job.status,
    progress: Math.round(job.progress * 1000) / 1000,
    message: job.message,
    error: job.error,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    hasResult: !!job.result,
    hasReport: !!job.report,
  };
}

module.exports = {
  ENGINES,
  validateRequest,
  startJob,
  getJob,
  publicJob,
  cacheKey,
  cacheFile,
  CACHE_DIR,
};
