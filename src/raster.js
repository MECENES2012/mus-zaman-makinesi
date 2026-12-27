'use strict';
/**
 * Muş il sınırı (geoBoundaries gbOpen TUR ADM1) içindeki karo piksellerinin
 * Web Mercator ızgarasında belirlenmesi ve örneklenmesi.
 *
 * Her zoom seviyesi için, sınır poligonunun içinde kalan piksel merkezleri
 * tarama çizgisi (scanline) yöntemiyle bir kez hesaplanır ve önbelleğe alınır.
 * Piksel alanı, bulunduğu enlemdeki gerçek yer ölçeğinden (WGS84 küre) hesaplanır.
 */
const fs = require('fs');
const path = require('path');
const { dataPath } = require('./util');

const EARTH_R = 6371.0088; // km

let cachedPolygon = null;

function loadBoundary() {
  if (cachedPolygon) return cachedPolygon;
  const fc = JSON.parse(fs.readFileSync(dataPath('mus.geojson'), 'utf8'));
  const feature = fc.features[0];
  const ring = feature.geometry.coordinates[0].map(([lon, lat]) => [lon, lat]);
  cachedPolygon = { feature, ring, properties: feature.properties };
  return cachedPolygon;
}

/** Küresel poligon alanı (km²) — Chamberlain & Duquette yöntemi */
function geodesicAreaKm2(ring) {
  let total = 0;
  for (let i = 0; i < ring.length; i++) {
    const [lon1, lat1] = ring[i];
    const [lon2, lat2] = ring[(i + 1) % ring.length];
    total += ((lon2 - lon1) * Math.PI) / 180 * (2 + Math.sin((lat1 * Math.PI) / 180) + Math.sin((lat2 * Math.PI) / 180));
  }
  return Math.abs((total * EARTH_R * EARTH_R) / 2);
}

function pointInRing(lon, lat, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

// ---- Web Mercator dönüşümleri (global piksel koordinatı, 256·2^z) ----
function lngToPx(lon, N) {
  return ((lon + 180) / 360) * N;
}
function latToPy(lat, N) {
  const s = Math.sin((lat * Math.PI) / 180);
  return (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * N;
}
function pxToLng(px, N) {
  return (px / N) * 360 - 180;
}
function pyToLat(py, N) {
  return (Math.atan(Math.sinh(Math.PI * (1 - (2 * py) / N))) * 180) / Math.PI;
}

const gridCache = new Map();
const GRID_CACHE_MAX = 6;

/**
 * Belirli bir zoom seviyesi için Muş poligonu içindeki piksel ızgarası.
 * @param {number} z zoom (6..10 tipik)
 */
function getGrid(z) {
  if (gridCache.has(z)) return gridCache.get(z);
  const { ring } = loadBoundary();
  const N = 256 * 2 ** z;
  // Poligonu global piksel uzayına taşı
  const poly = ring.map(([lon, lat]) => [lngToPx(lon, N), latToPy(lat, N)]);
  let minY = Infinity;
  let maxY = -Infinity;
  for (const p of poly) {
    if (p[1] < minY) minY = p[1];
    if (p[1] > maxY) maxY = p[1];
  }
  const rowStart = Math.max(0, Math.floor(minY));
  const rowEnd = Math.min(N - 1, Math.ceil(maxY));

  const gxList = [];
  const gyList = [];
  const areaList = [];
  const xs = [];
  for (let row = rowStart; row <= rowEnd; row++) {
    const yc = row + 0.5;
    xs.length = 0;
    for (let i = 0; i < poly.length; i++) {
      const [x1, y1] = poly[i];
      const [x2, y2] = poly[(i + 1) % poly.length];
      if (y1 === y2) continue;
      if (yc >= Math.min(y1, y2) && yc < Math.max(y1, y2)) {
        xs.push(x1 + ((yc - y1) * (x2 - x1)) / (y2 - y1));
      }
    }
    if (xs.length < 2) continue;
    xs.sort((a, b) => a - b);
    const lat = pyToLat(yc, N);
    const cosLat = Math.cos((lat * Math.PI) / 180);
    const pxKm = ((2 * Math.PI * EARTH_R) / N) * cosLat;
    const area = pxKm * pxKm;
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const xa = xs[k];
      const xb = xs[k + 1];
      if (xb <= xa) continue;
      const c0 = Math.max(0, Math.ceil(xa - 0.5));
      const c1 = Math.min(N - 1, Math.ceil(xb - 0.5) - 1);
      for (let col = c0; col <= c1; col++) {
        gxList.push(col);
        gyList.push(row);
        areaList.push(area);
      }
    }
  }

  const count = gxList.length;
  const gx = Int32Array.from(gxList);
  const gy = Int32Array.from(gyList);
  const area = Float32Array.from(areaList);

  // Karolara göre grupla
  const tileMap = new Map();
  const tiles = [];
  let totalArea = 0;
  let minTx = Infinity;
  let maxTx = -Infinity;
  let minTy = Infinity;
  let maxTy = -Infinity;
  for (let i = 0; i < count; i++) {
    totalArea += area[i];
    const tx = gx[i] >> 8;
    const ty = gy[i] >> 8;
    minTx = Math.min(minTx, tx);
    maxTx = Math.max(maxTx, tx);
    minTy = Math.min(minTy, ty);
    maxTy = Math.max(maxTy, ty);
    const key = `${tx},${ty}`;
    let t = tileMap.get(key);
    if (!t) {
      t = { tx, ty, members: [] };
      tileMap.set(key, t);
      tiles.push(t);
    }
    t.members.push(i);
  }
  for (const t of tiles) t.members = Int32Array.from(t.members);

  // Karo dikdörtgeninin coğrafi kapsamı (L.imageOverlay için)
  const x0 = minTx * 256;
  const x1 = (maxTx + 1) * 256;
  const y0 = minTy * 256;
  const y1 = (maxTy + 1) * 256;
  const west = pxToLng(x0, N);
  const east = pxToLng(x1, N);
  const north = pyToLat(y0, N);
  const south = pyToLat(y1, N);

  const grid = {
    z,
    N,
    count,
    gx,
    gy,
    area,
    tiles,
    tileMap,
    areaKm2: totalArea,
    rect: { tx0: minTx, tx1: maxTx, ty0: minTy, ty1: maxTy, cols: maxTx - minTx + 1, rows: maxTy - minTy + 1 },
    width: (maxTx - minTx + 1) * 256,
    height: (maxTy - minTy + 1) * 256,
    bounds: [[south, west], [north, east]],
    pixelKm: Math.sqrt(totalArea / count),
  };
  gridCache.set(z, grid);
  while (gridCache.size > GRID_CACHE_MAX) gridCache.delete(gridCache.keys().next().value);
  return grid;
}

/** Grid'in içerdiği karolar için [{z,x,y}] listesi */
function tilesOfGrid(grid) {
  return grid.tiles.map((t) => ({ z: grid.z, x: t.tx, y: t.ty }));
}

module.exports = {
  loadBoundary,
  geodesicAreaKm2,
  pointInRing,
  getGrid,
  tilesOfGrid,
  lngToPx,
  latToPy,
  pxToLng,
  pyToLat,
  EARTH_R,
};
