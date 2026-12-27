'use strict';
/**
 * İstatistiksel yöntemler:
 *  - betimsel istatistikler
 *  - doğrusal regresyon (en küçük kareler)
 *  - Sen'in eğim kestiricisi (Theil–Sen)
 *  - Mann–Kendall eğilim testi (bağlantı düzeltmeli, süreklilik düzeltmeli normal yaklaşım)
 */

function mean(arr) {
  let s = 0;
  let n = 0;
  for (const v of arr) {
    if (v === null || v === undefined || Number.isNaN(v)) continue;
    s += v;
    n++;
  }
  return n ? s / n : NaN;
}

function median(arr) {
  const a = arr.filter((v) => v !== null && v !== undefined && !Number.isNaN(v)).slice().sort((x, y) => x - y);
  const n = a.length;
  if (!n) return NaN;
  return n % 2 ? a[(n - 1) / 2] : (a[n / 2 - 1] + a[n / 2]) / 2;
}

function stdev(arr) {
  const m = mean(arr);
  const vals = arr.filter((v) => v !== null && v !== undefined && !Number.isNaN(v));
  if (vals.length < 2) return 0;
  return Math.sqrt(vals.reduce((s, v) => s + (v - m) ** 2, 0) / (vals.length - 1));
}

function minMax(arr) {
  let lo = Infinity;
  let hi = -Infinity;
  for (const v of arr) {
    if (v === null || v === undefined || Number.isNaN(v)) continue;
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  return { min: lo === Infinity ? NaN : lo, max: hi === -Infinity ? NaN : hi };
}

function erf(x) {
  // Abramowitz & Stegun 7.1.26
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * ax);
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-ax * ax);
  return sign * y;
}

function normCdf(z) {
  return 0.5 * (1 + erf(z / Math.SQRT2));
}

/** İki yanlı p-değeri (normal dağılım yaklaşımı) */
function twoSidedP(z) {
  return Math.max(0, Math.min(1, 2 * (1 - normCdf(Math.abs(z)))));
}

/** En küçük kareler doğrusal regresyon: y = a + b·x */
function linreg(points) {
  const n = points.length;
  if (n < 2) return { slope: 0, intercept: points[0] ? points[0].y : 0, r2: 0, n };
  let sx = 0;
  let sy = 0;
  for (const p of points) {
    sx += p.x;
    sy += p.y;
  }
  const mx = sx / n;
  const my = sy / n;
  let sxx = 0;
  let sxy = 0;
  let syy = 0;
  for (const p of points) {
    sxx += (p.x - mx) ** 2;
    sxy += (p.x - mx) * (p.y - my);
    syy += (p.y - my) ** 2;
  }
  const slope = sxx ? sxy / sxx : 0;
  const intercept = my - slope * mx;
  const r2 = sxy === 0 ? 0 : (sxy * sxy) / (sxx * syy);
  return { slope, intercept, r2, n };
}

/** Theil–Sen eğim kestiricisi (eşit aralıklı olmayan x için genel biçim) */
function senSlope(points) {
  const slopes = [];
  for (let i = 0; i < points.length; i++) {
    for (let j = i + 1; j < points.length; j++) {
      const dx = points[j].x - points[i].x;
      if (dx !== 0) slopes.push((points[j].y - points[i].y) / dx);
    }
  }
  return median(slopes);
}

/** Mann–Kendall testi (bağlantı düzeltmeli) */
function manKendall(points) {
  // Kronolojik sıraya göre (x'e göre) dizilmiş olmalı
  const a = points.slice().sort((p, q) => p.x - q.x).map((p) => p.y);
  const n = a.length;
  if (n < 4) return { s: 0, varS: 0, z: 0, pValue: 1, significant: false, n };
  let s = 0;
  for (let i = 0; i < n - 1; i++) {
    for (let j = i + 1; j < n; j++) {
      s += Math.sign(a[j] - a[i]);
    }
  }
  // bağlantı (eşit değer) grupları
  const counts = new Map();
  for (const v of a) {
    const k = Math.round(v * 1e9) / 1e9;
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  let tieTerm = 0;
  for (const c of counts.values()) {
    if (c > 1) tieTerm += c * (c - 1) * (2 * c + 5);
  }
  const varS = (n * (n - 1) * (2 * n + 5) - tieTerm) / 18;
  let z = 0;
  if (varS > 0) {
    if (s > 0) z = (s - 1) / Math.sqrt(varS);
    else if (s < 0) z = (s + 1) / Math.sqrt(varS);
    else z = 0;
  }
  const pValue = twoSidedP(z);
  return { s, varS, z, pValue, significant: pValue < 0.05, n };
}

/**
 * Bir zaman serisi için eğilim özeti.
 * @param {{x:number,y:number}[]} points
 */
function trend(points) {
  const pts = points.filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y)).sort((a, b) => a.x - b.x);
  const n = pts.length;
  if (n < 2) {
    return { n, senSlope: NaN, perDecade: NaN, linSlope: NaN, linIntercept: NaN, r2: 0, mkS: 0, mkZ: 0, pValue: 1, significant: false, first: pts[0] || null, last: pts[n - 1] || null, totalChange: 0 };
  }
  const lin = linreg(pts);
  const sen = senSlope(pts);
  const mk = manKendall(pts);
  return {
    n,
    senSlope: sen,
    perDecade: sen * 10,
    linSlope: lin.slope,
    linIntercept: lin.intercept,
    r2: lin.r2,
    mkS: mk.s,
    mkZ: mk.z,
    pValue: mk.pValue,
    significant: mk.significant,
    first: pts[0],
    last: pts[n - 1],
    totalChange: pts[n - 1].y - pts[0].y,
  };
}

function round(v, d = 3) {
  if (v === null || v === undefined || Number.isNaN(v)) return null;
  const f = 10 ** d;
  return Math.round(v * f) / f;
}

module.exports = { mean, median, stdev, minMax, normCdf, twoSidedP, linreg, senSlope, manKendall, trend, round };
