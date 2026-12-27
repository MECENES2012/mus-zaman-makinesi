'use strict';
/**
 * Muş sınırı içindeki piksellerin karo görüntülerinden sayısal değerlere /
 * sınıf kodlarına çıkarılması.
 */
const { getTileImage } = require('./gibs');
const { lookupRgb } = require('./colormaps');

/** Grid'deki tüm karoları yükle (önbellekten hızlı okunur). */
async function loadGridTiles(grid, sourceKey, time) {
  const images = [];
  for (const t of grid.tiles) {
    images.push(await getTileImage(sourceKey, time, grid.z, t.tx, t.ty));
  }
  return images;
}

/**
 * Sürekli (continuous) katman: her piksel için sayısal değer.
 * @returns {{values:Float32Array, valid:number, transparent:number, unknown:number}}
 */
function extractContinuous(grid, tiles, images, lut, opts = {}) {
  const tolerance = opts.tolerance || 0;
  const alphaZeroValue = opts.alphaZeroValue; // tanımlıysa saydam piksel bu değeri alır (ör. kar=%0, gece ışığı=0)
  const values = new Float32Array(grid.count).fill(NaN);
  let valid = 0;
  let unknown = 0;
  let transparent = 0;
  for (let ti = 0; ti < tiles.length; ti++) {
    const img = images[ti];
    if (!img) continue;
    const data = img.data;
    const members = tiles[ti].members;
    for (let m = 0; m < members.length; m++) {
      const i = members[m];
      const p = ((((grid.gy[i] & 255) << 8) | (grid.gx[i] & 255)) << 2);
      const a = data[p + 3];
      if (a < 128) {
        transparent++;
        if (alphaZeroValue !== undefined) {
          values[i] = alphaZeroValue;
          valid++;
        }
        continue;
      }
      const hit = lookupRgb(lut, data[p], data[p + 1], data[p + 2], tolerance);
      if (!hit) {
        unknown++;
        continue;
      }
      values[i] = hit.value;
      valid++;
    }
  }
  return { values, valid, transparent, unknown };
}

/**
 * Sınıflandırma katmanı: her piksel için sınıf kodu (LUT legend sırasına göre), geçersiz = -1.
 * @returns {{codes:Int16Array, valid:number, transparent:number, unknown:number}}
 */
function extractClasses(grid, tiles, images, lut, opts = {}) {
  const tolerance = opts.tolerance || 0;
  const codes = new Int16Array(grid.count).fill(-1);
  let valid = 0;
  let unknown = 0;
  let transparent = 0;
  for (let ti = 0; ti < tiles.length; ti++) {
    const img = images[ti];
    if (!img) continue;
    const data = img.data;
    const members = tiles[ti].members;
    for (let m = 0; m < members.length; m++) {
      const i = members[m];
      const p = ((((grid.gy[i] & 255) << 8) | (grid.gx[i] & 255)) << 2);
      const a = data[p + 3];
      if (a < 128) {
        transparent++;
        continue;
      }
      const hit = lookupRgb(lut, data[p], data[p + 1], data[p + 2], tolerance);
      if (!hit) {
        unknown++;
        continue;
      }
      codes[i] = hit.code;
      valid++;
    }
  }
  return { codes, valid, transparent, unknown };
}

/** Doğal renk (RGB) katmanı: sınır içi piksellerin renk istatistikleri */
function extractRgbStats(grid, tiles, images) {
  let n = 0;
  let sr = 0;
  let sg = 0;
  let sb = 0;
  let white = 0;
  let dark = 0;
  let exg = 0;
  for (let ti = 0; ti < tiles.length; ti++) {
    const img = images[ti];
    if (!img) continue;
    const data = img.data;
    const members = tiles[ti].members;
    for (let m = 0; m < members.length; m++) {
      const i = members[m];
      const p = ((((grid.gy[i] & 255) << 8) | (grid.gx[i] & 255)) << 2);
      if (data[p + 3] < 128) continue;
      const r = data[p];
      const g = data[p + 1];
      const b = data[p + 2];
      n++;
      sr += r;
      sg += g;
      sb += b;
      const mx = Math.max(r, g, b);
      const mn = Math.min(r, g, b);
      if (mn >= 180 && mx - mn <= 32) white++;
      if (mx < 30) dark++;
      exg += g - 0.5 * r - 0.5 * b;
    }
  }
  if (!n) return { n: 0 };
  return {
    n,
    meanR: sr / n,
    meanG: sg / n,
    meanB: sb / n,
    brightness: (0.299 * sr + 0.587 * sg + 0.114 * sb) / n,
    whiteFraction: white / n,
    darkFraction: dark / n,
    greenness: exg / n,
  };
}

/** Piksel bazlı doğal renk değerleri (değişim haritası için) */
function extractRgbPixels(grid, tiles, images) {
  const greenness = new Float32Array(grid.count).fill(NaN);
  const luminance = new Float32Array(grid.count).fill(NaN);
  const white = new Uint8Array(grid.count);
  for (let ti = 0; ti < tiles.length; ti++) {
    const img = images[ti];
    if (!img) continue;
    const data = img.data;
    const members = tiles[ti].members;
    for (let m = 0; m < members.length; m++) {
      const i = members[m];
      const p = ((((grid.gy[i] & 255) << 8) | (grid.gx[i] & 255)) << 2);
      if (data[p + 3] < 128) continue;
      const r = data[p];
      const g = data[p + 1];
      const b = data[p + 2];
      greenness[i] = g - 0.5 * r - 0.5 * b;
      luminance[i] = 0.299 * r + 0.587 * g + 0.114 * b;
      const mx = Math.max(r, g, b);
      const mn = Math.min(r, g, b);
      white[i] = mn >= 180 && mx - mn <= 32 ? 1 : 0;
    }
  }
  return { greenness, luminance, white };
}

module.exports = { loadGridTiles, extractContinuous, extractClasses, extractRgbStats, extractRgbPixels };
