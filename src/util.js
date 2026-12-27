'use strict';
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

/** Küçük yardımcı fonksiyonlar (sunucu tarafı). */

const ROOT = path.resolve(__dirname, '..');

function dataPath(...parts) {
  return path.join(ROOT, 'data', ...parts);
}

function cachePath(...parts) {
  return path.join(ROOT, 'data', 'cache', ...parts);
}

async function ensureDir(dir) {
  await fsp.mkdir(dir, { recursive: true });
}

async function readJson(file, fallback = null) {
  try {
    return JSON.parse(await fsp.readFile(file, 'utf8'));
  } catch (e) {
    return fallback;
  }
}

async function writeJsonAtomic(file, obj, pretty = false) {
  await ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fsp.writeFile(tmp, pretty ? JSON.stringify(obj, null, 2) : JSON.stringify(obj));
  await fsp.rename(tmp, file);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** Basit eşzamanlılık havuzu: items üzerinde en fazla `limit` işi aynı anda çalıştırır. */
async function runPool(items, limit, worker) {
  let next = 0;
  const runners = Array.from({ length: Math.max(1, Math.min(limit, items.length || 1)) }, async () => {
    while (next < items.length) {
      const idx = next++;
      await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
}

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function formatDateTR(d = new Date()) {
  const dt = typeof d === 'string' ? new Date(d) : d;
  return dt.toLocaleString('tr-TR', { dateStyle: 'long', timeStyle: 'short', timeZone: 'Europe/Istanbul' });
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/** Türkçe sayı biçimlendirme: 1234.5 -> "1.234,5" */
function fmtTr(v, digits = 2) {
  if (v === null || v === undefined || Number.isNaN(v)) return '—';
  const s = Number(v).toLocaleString('tr-TR', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  return s;
}

function signedTr(v, digits = 2) {
  if (v === null || v === undefined || Number.isNaN(v)) return '—';
  const s = fmtTr(Math.abs(v), digits);
  return (v > 0 ? '+' : v < 0 ? '−' : '') + s;
}

function pct(part, total) {
  if (!total) return 0;
  return (100 * part) / total;
}

module.exports = {
  ROOT,
  dataPath,
  cachePath,
  ensureDir,
  readJson,
  writeJsonAtomic,
  sleep,
  runPool,
  clamp,
  pad2,
  formatDateTR,
  escapeHtml,
  fmtTr,
  signedTr,
  pct,
};
