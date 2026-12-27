'use strict';
/**
 * Bitki örtüsü (NDVI) analizi
 *  - 2000+ : MODIS Terra MOD13C2 aylık NDVI (Temmuz)
 *  - 1984–1999: Landsat WELD yıllık NDVI kompozitleri (yalnızca mevcut yıllar)
 *  - Sınıf dağılımı, başlangıç→bitiş geçişleri, piksel bazlı değişim haritası
 */
const geom = require('../geomath');
const { SOURCES } = require('../config');
const {
  typeOf, resolveSourceKey, pickDataYears, rangeInfo, compactYears, continuousValues, tileRequestsForYears,
  prefetchWithProgress, renderOverlay, rampColor, overlayMeta, fNum, fSigned, fDeltaPp, describeSource, AREA_NOTE,
} = require('./common');
const { getGrid } = require('../raster');
const { timeForSource } = require('../gibs');

const TYPE_ID = 'ndvi';

const CLASSES = [
  { key: 'sparse', label: 'Seyrek / çıplak', range: '< 0,20', color: '#d9c6b0', max: 0.2 },
  { key: 'low', label: 'Düşük', range: '0,20 – 0,40', color: '#cbd98a', max: 0.4 },
  { key: 'moderate', label: 'Orta', range: '0,40 – 0,60', color: '#7fc45a', max: 0.6 },
  { key: 'high', label: 'Yüksek / gür', range: '≥ 0,60', color: '#1f8f3a', max: Infinity },
];
const SOURCE_NAMES = { ndvi_modis: 'MODIS Temmuz', ndvi_weld: 'Landsat WELD (yıllık)' };

function classIndex(v) {
  if (Number.isNaN(v)) return -1;
  if (v < 0.2) return 0;
  if (v < 0.4) return 1;
  if (v < 0.6) return 2;
  return 3;
}

/** Alan ağırlıklı istatistik + sınıf dağılımı */
function summarize(grid, values) {
  const n = CLASSES.length;
  const clsArea = new Float64Array(n);
  let sum = 0;
  let areaSum = 0;
  let valid = 0;
  let totalArea = 0;
  for (let i = 0; i < grid.count; i++) {
    const a = grid.area[i];
    totalArea += a;
    const v = values[i];
    if (Number.isNaN(v)) continue;
    valid++;
    sum += v * a;
    areaSum += a;
    clsArea[classIndex(v)] += a;
  }
  const mean = areaSum > 0 ? sum / areaSum : NaN;
  const classes = CLASSES.map((c, i) => ({
    key: c.key,
    label: c.label,
    range: c.range,
    color: c.color,
    areaKm2: geom.round(clsArea[i], 1),
    pct: geom.round(areaSum > 0 ? (100 * clsArea[i]) / areaSum : NaN, 1),
  }));
  return {
    mean: geom.round(mean, 3),
    valid,
    validPct: geom.round(100 * valid / grid.count, 1),
    validAreaKm2: geom.round(areaSum, 1),
    totalAreaKm2: geom.round(totalArea, 1),
    classes,
  };
}

function trendObj(points) {
  const t = geom.trend(points);
  return {
    n: t.n,
    senSlope: geom.round(t.senSlope, 5),
    perDecade: geom.round(t.perDecade, 4),
    linSlope: geom.round(t.linSlope, 5),
    linIntercept: geom.round(t.linIntercept, 5),
    r2: geom.round(t.r2, 3),
    mkS: t.mkS,
    mkZ: geom.round(t.mkZ, 3),
    pValue: geom.round(t.pValue, 4),
    significant: t.significant,
    totalChange: geom.round(t.totalChange, 3),
  };
}

async function analyzeNdvi({ start, end, progress = () => {} }) {
  const type = typeOf(TYPE_ID);
  const pick = pickDataYears(TYPE_ID, start, end);
  const range = rangeInfo(TYPE_ID, { start, end }, pick);
  const years = pick.years;
  const s0 = pick.effStart;
  const s1 = pick.effEnd;
  const single = s0 === s1;
  const keyOf = (y) => resolveSourceKey(TYPE_ID, y);

  // --- 1) Karoları indir ---
  const reqs = tileRequestsForYears(TYPE_ID, years);
  if (!single) {
    const kA = keyOf(s0);
    const kB = keyOf(s1);
    const zC = kA === 'ndvi_modis' || kB === 'ndvi_modis' ? 7 : 8;
    for (const [k, y] of [[kA, s0], [kB, s1]]) {
      const src = SOURCES[k];
      if (src.zAnalysis !== zC) {
        const g = getGrid(zC);
        const time = timeForSource(k, y);
        for (const t of g.tiles) reqs.push({ key: k, time, z: zC, x: t.tx, y: t.ty });
      }
    }
  }
  progress(0.02, `NDVI karoları hazırlanıyor (${years.length} yıl)…`);
  await prefetchWithProgress(reqs, {
    concurrency: 6,
    onProgress: (p) => progress(0.02 + 0.56 * p, 'Uydu karoları indiriliyor / önbellekten okunuyor…'),
  });

  // --- 2) Yıllık seri ---
  const series = [];
  for (let idx = 0; idx < years.length; idx++) {
    const y = years[idx];
    const key = keyOf(y);
    const src = SOURCES[key];
    const r = await continuousValues(key, y, src.zAnalysis);
    const sum = summarize(r.grid, r.values);
    series.push({ year: y, value: sum.mean, source: key, sourceLabel: SOURCE_NAMES[key], validPct: sum.validPct, classes: sum.classes });
    progress(0.58 + 0.22 * ((idx + 1) / years.length), `${y} NDVI verisi işleniyor (${idx + 1}/${years.length})…`);
  }

  const startS = series[0];
  const endS = series[series.length - 1];
  const delta = endS.value - startS.value;
  const pctChange = startS.value !== 0 ? (100 * delta) / Math.abs(startS.value) : null;
  const mixedSources = startS.source !== endS.source;

  // MODIS dönemi eğilimi (tercih edilen) — yoksa tüm seri
  const modisPts = series.filter((p) => p.source === 'ndvi_modis').map((p) => ({ x: p.year, y: p.value }));
  const allPts = series.map((p) => ({ x: p.year, y: p.value }));
  const trendBase = modisPts.length >= 4 ? modisPts : allPts;
  const trendOnModis = modisPts.length >= 4;
  const trend = trendObj(trendBase);

  // --- 3) Değişim haritası ve geçişler (ortak ızgara) ---
  progress(0.82, 'Başlangıç ve bitiş yılları karşılaştırılıyor…');
  let overlay = null;
  let transitions = [];
  let changeSummary = null;
  if (!single) {
    const kA = keyOf(s0);
    const kB = keyOf(s1);
    const zC = kA === 'ndvi_modis' || kB === 'ndvi_modis' ? 7 : 8;
    const rA = await continuousValues(kA, s0, zC);
    const rB = await continuousValues(kB, s1, zC);
    const grid = rA.grid;
    const vA = rA.values;
    const vB = rB.values;
    const scale = 0.3;
    const neg = [180, 83, 9];
    const pos = [22, 163, 74];
    let nBoth = 0;
    let sumDiff = 0;
    let inc = 0;
    let dec = 0;
    const trans = new Map();
    const img = renderOverlay(grid, (i) => {
      const a = vA[i];
      const b = vB[i];
      if (Number.isNaN(a) || Number.isNaN(b)) return null;
      const d = b - a;
      nBoth++;
      sumDiff += d;
      if (d > 0.02) inc++;
      else if (d < -0.02) dec++;
      const ca = classIndex(a);
      const cb = classIndex(b);
      if (ca !== cb) {
        const k = `${ca}>${cb}`;
        trans.set(k, (trans.get(k) || 0) + grid.area[i]);
      }
      return rampColor(d, scale, neg, pos);
    });
    changeSummary = {
      meanDiff: geom.round(nBoth ? sumDiff / nBoth : NaN, 3),
      increasedPct: geom.round(100 * inc / Math.max(1, nBoth), 1),
      decreasedPct: geom.round(100 * dec / Math.max(1, nBoth), 1),
      validPixels: nBoth,
      validPct: geom.round(100 * nBoth / grid.count, 1),
    };
    overlay = {
      dataUrl: img.dataUrl,
      ...overlayMeta(grid, {
        title: `NDVI değişimi: ${s0} → ${s1}`,
        description: 'Her piksel için bitiş yılı NDVI değerinden başlangıç yılı değeri çıkarılmıştır. Kahverengi: azalma, yeşil: artış; soluk tonlar küçük farkları gösterir. Yalnızca her iki yılda da geçerli olan pikseller renklendirilmiştir.',
        legend: { type: 'diverging', unit: 'NDVI', scale, negColor: '#b45309', posColor: '#16a34a', negLabel: '−0,30 (azalma)', posLabel: '+0,30 (artış)' },
        stats: changeSummary,
        note: mixedSources
          ? `Dikkat: ${s0} verisi ${SOURCE_NAMES[kA]}, ${s1} verisi ${SOURCE_NAMES[kB]} kaynağındandır. Farklı sensör, çözünürlük ve zaman penceresi (yıllık kompozit / Temmuz ayı) nedeniyle piksel farkları kısmen yöntem farkını da içerir.`
          : 'Her iki yıl aynı kaynaktan (MODIS Temmuz) olduğu için fark doğrudan dönemsel değişimi yansıtır.',
      }),
    };
    const totalTransArea = [...trans.values()].reduce((s, v) => s + v, 0);
    transitions = [...trans.entries()]
      .map(([k, area]) => {
        const [ca, cb] = k.split('>').map(Number);
        return {
          fromKey: CLASSES[ca].key,
          from: CLASSES[ca].label,
          toKey: CLASSES[cb].key,
          to: CLASSES[cb].label,
          fromColor: CLASSES[ca].color,
          toColor: CLASSES[cb].color,
          areaKm2: geom.round(area, 1),
          pctOfChanged: geom.round(totalTransArea ? (100 * area) / totalTransArea : NaN, 1),
          pctOfProvince: geom.round(grid.areaKm2 ? (100 * area) / grid.areaKm2 : NaN, 2),
        };
      })
      .sort((a, b) => b.areaKm2 - a.areaKm2);
    changeSummary.changedAreaKm2 = geom.round(totalTransArea, 1);
    changeSummary.changedPct = geom.round((100 * totalTransArea) / grid.areaKm2, 1);
  }

  // --- 4) Birincil özet ---
  const primary = {
    key: 'ndvi',
    title: 'Ortalama NDVI (Muş sınırı içi)',
    unit: 'NDVI',
    description: 'Muş il sınırı içindeki geçerli piksellerin alan ağırlıklı ortalama Normalize Edilmiş Bitki Örtüsü İndeksi (NDVI).',
    method: '2000 ve sonrası: MODIS Terra MOD13C2 aylık NDVI (Temmuz, 0,05° CMG). 2000 öncesi: Landsat WELD yıllık NDVI kompoziti (mevcut yıllar). Değerler GIBS renk haritasından okunur; eğilim Theil–Sen eğimi ve Mann–Kendall testiyle hesaplanır.',
    series: series.map(({ classes, ...rest }) => rest),
    start: { year: s0, value: startS.value, source: startS.source },
    end: { year: s1, value: endS.value, source: endS.source },
    delta: geom.round(delta, 3),
    pctChange: geom.round(pctChange, 1),
    trend,
    trendSource: trendOnModis ? 'MODIS dönemi' : 'Tüm seri',
  };

  // --- 5) Özet kartları ---
  const hiStart = startS.classes[3];
  const hiEnd = endS.classes[3];
  const summary = [
    {
      label: `${s1} ortalama NDVI`,
      value: fNum(endS.value, 3),
      unit: 'NDVI',
      delta: single ? null : { text: fSigned(delta, 3), tone: delta > 0 ? 'positive' : delta < 0 ? 'negative' : 'neutral' },
      sub: single ? `${SOURCE_NAMES[endS.source]} · geçerli gözlem %${fNum(endS.validPct, 1)}` : `${s0}: ${fNum(startS.value, 3)} (${SOURCE_NAMES[startS.source]}) → ${s1}: ${fNum(endS.value, 3)}`,
    },
    {
      label: trendOnModis ? 'MODIS dönemi eğilimi (Theil–Sen)' : 'Dönem eğilimi (Theil–Sen)',
      value: trend.n >= 2 ? fSigned(trend.perDecade, 3) : '—',
      unit: 'NDVI / 10 yıl',
      delta: trend.n >= 4 ? { text: `MK p = ${fNum(trend.pValue, 3)}`, tone: trend.significant ? (trend.perDecade > 0 ? 'positive' : 'negative') : 'neutral' } : null,
      sub: trend.n >= 2 ? `${trendOnModis ? 'MODIS Temmuz' : 'Tüm seri'} · ${trend.n} yıl · ${trend.significant ? 'anlamlı (α = 0,05)' : 'anlamlı değil (α = 0,05)'}` : 'Yetersiz veri',
    },
    {
      label: `Yüksek bitki örtüsü (NDVI ≥ 0,60) · ${s1}`,
      value: fNum(hiEnd.pct, 1),
      unit: '%',
      delta: single ? null : { text: fDeltaPp(hiEnd.pct - hiStart.pct, 1), tone: hiEnd.pct > hiStart.pct ? 'positive' : hiEnd.pct < hiStart.pct ? 'negative' : 'neutral' },
      sub: single ? `${fNum(hiEnd.areaKm2, 0)} km²` : `${s0}: %${fNum(hiStart.pct, 1)} (${fNum(hiStart.areaKm2, 0)} km²) → ${s1}: %${fNum(hiEnd.pct, 1)} (${fNum(hiEnd.areaKm2, 0)} km²)`,
    },
    {
      label: `Geçerli gözlem oranı · ${s1}`,
      value: fNum(endS.validPct, 1),
      unit: '%',
      delta: single ? null : { text: fDeltaPp(endS.validPct - startS.validPct, 1), tone: 'neutral' },
      sub: 'Saydam pikseller (negatif NDVI / veri yok) ortalamaya dahil edilmez',
    },
  ];

  // --- 6) Bulgular ---
  const findings = [];
  if (single) {
    findings.push({
      text: `${s1} yılı için Muş sınırı içi ortalama NDVI ${fNum(endS.value, 3)} olarak hesaplandı (${SOURCE_NAMES[endS.source]}; geçerli gözlem %${fNum(endS.validPct, 1)}). Tek yıl seçildiği için değişim ve eğilim analizi yapılmadı.`,
      tone: 'neutral',
    });
  } else {
    findings.push({
      text: `${s0}–${s1} döneminde ortalama NDVI ${fNum(startS.value, 3)} değerinden ${fNum(endS.value, 3)} değerine ${delta >= 0 ? 'yükseldi' : 'düştü'} (${fSigned(delta, 3)}; ${pctChange !== null ? fSigned(pctChange, 1) + '%' : '—'}).${mixedSources ? ` Başlangıç (${SOURCE_NAMES[startS.source]}) ve bitiş (${SOURCE_NAMES[endS.source]}) farklı kaynaklardan geldiği için bu fark sensör/mevsim farkından kısmen etkilenebilir.` : ''}`,
      tone: delta > 0 ? 'positive' : 'negative',
    });
    findings.push({
      text: trendOnModis
        ? `MODIS Temmuz serisinde (${modisPts[0].x}–${modisPts[modisPts.length - 1].x}, ${trend.n} yıl) Theil–Sen eğimi ${fSigned(trend.perDecade, 3)} NDVI/on yıl; Mann–Kendall p = ${fNum(trend.pValue, 3)} (${trend.significant ? 'istatistiksel olarak anlamlı' : 'istatistiksel olarak anlamlı değil'}).`
        : `Tüm seride (${trend.n} yıl) Theil–Sen eğimi ${fSigned(trend.perDecade, 3)} NDVI/on yıl; Mann–Kendall p = ${fNum(trend.pValue, 3)} (${trend.significant ? 'anlamlı' : 'anlamlı değil'}).`,
      tone: trend.significant ? (trend.perDecade > 0 ? 'positive' : 'negative') : 'neutral',
    });
    const dHi = hiEnd.pct - hiStart.pct;
    findings.push({
      text: `Yüksek bitki örtüsü sınıfı (NDVI ≥ 0,60) ${s0} yılında il alanının %${fNum(hiStart.pct, 1)}’ini (${fNum(hiStart.areaKm2, 0)} km²) kaplarken ${s1} yılında %${fNum(hiEnd.pct, 1)}’ine (${fNum(hiEnd.areaKm2, 0)} km²) ${dHi >= 0 ? 'çıktı' : 'geriledi'} (${fDeltaPp(dHi, 1)} puan).`,
      tone: dHi > 0 ? 'positive' : dHi < 0 ? 'negative' : 'neutral',
    });
    if (changeSummary) {
      findings.push({
        text: `Piksel bazlı değişim haritasında (${s0} → ${s1}) il alanının %${fNum(changeSummary.increasedPct, 1)}’inde NDVI artışı, %${fNum(changeSummary.decreasedPct, 1)}’inde azalma görüldü; sınıf değiştiren alan ${fNum(changeSummary.changedAreaKm2, 0)} km² (il alanının %${fNum(changeSummary.changedPct, 1)}’i).`,
        tone: changeSummary.meanDiff > 0 ? 'positive' : 'negative',
      });
    }
    const missing = range.missingYears;
    if (missing.length) {
      findings.push({ text: `Seçilen aralıkta ${compactYears(missing)} yılları için NDVI verisi bulunmamaktadır; bu yıllar analize dahil edilmemiştir.`, tone: 'warn' });
    }
    if (range.fallback) {
      findings.push({ text: `Seçilen aralıkta yıla özgü veri olmadığından en yakın veri yılı (${s1}) tek yıl olarak incelenmiştir.`, tone: 'warn' });
    }
  }

  // --- 7) Uyarılar ---
  const caveats = [
    'MODIS NDVI (MOD13C2) 0,05° (≈ 5,6 km) çözünürlüklü bir iklim modelleme ızgarası (CMG) ürünüdür; Muş içindeki küçük tarım parselleri, dere yatakları ve köy ölçeğindeki farkları çözmez.',
    'MODIS serisi Temmuz ayı ortalamasını temsil eder (yıllık ortalama değil); yaz ortası yeşillik göstergesi olarak yorumlanmalıdır.',
    'Landsat WELD (2000 öncesi) farklı sensör (Landsat 5/7), farklı çözünürlük ve yıllık kompozit (Aralık etiketli) zaman penceresine sahiptir. WELD ile MODIS arasındaki farklar gerçek değişim kadar yöntem/mevsim farkını da içerir; bu nedenle eğilim analizi MODIS dönemi için ayrıca hesaplanmıştır.',
    'WELD NDVI katmanı GIBS’te JPEG olarak sunulduğundan renk→NDVI eşlemesi en yakın renk (tolerans 70) yöntemiyle yaklaşık yapılmıştır; piksel başına hata birkaç 0,01 düzeyinde olabilir.',
    'Saydam pikseller (NDVI < ~0 veya veri yok) ortalama ve sınıf oranlarına dahil edilmemiştir. Geçerli gözlem oranı yıllara göre değişebilir (özellikle 1984–1999 WELD yıllarında).',
    'NDVI, bitki örtüsünün yeşillik yoğunluğunu gösterir; doğrudan "bitki sağlığı" veya verim ölçüsü değildir. Yağış, sulama ve fenoloji (mevsim kayması) NDVI değerlerini etkiler.',
    'Yıllık seriler seçilen aralıktaki mevcut yılları içerir; eksik yıllar enterpole edilmemiştir.',
  ];

  // --- 8) Grafikler ---
  const weldBranch = series.filter((p) => p.source === 'ndvi_weld').map((p) => ({ x: p.year, y: p.value }));
  const modisBranch = modisPts;
  const chartSeries = [];
  if (weldBranch.length) chartSeries.push({ name: 'Landsat WELD (yıllık kompozit)', color: '#f59e0b', points: weldBranch });
  if (modisBranch.length) chartSeries.push({ name: 'MODIS Terra (Temmuz)', color: '#4ade80', points: modisBranch });
  if (!chartSeries.length) chartSeries.push({ name: 'NDVI', color: '#4ade80', points: allPts });
  const trendChart = trend.n >= 3 && (trendOnModis ? modisBranch : allPts).length >= 3
    ? {
        slope: trend.linSlope,
        intercept: trend.linIntercept,
        color: '#fbbf24',
        label: trendOnModis ? `MODIS eğilimi (${fSigned(trend.perDecade, 3)}/10 yıl)` : `Eğilim (${fSigned(trend.perDecade, 3)}/10 yıl)`,
        xMin: (trendOnModis ? modisBranch : allPts)[0].x,
        xMax: (trendOnModis ? modisBranch : allPts)[(trendOnModis ? modisBranch : allPts).length - 1].x,
      }
    : null;

  const charts = [
    {
      id: 'ndvi-series',
      kind: 'line',
      title: 'Ortalama NDVI zaman serisi',
      subtitle: 'Muş il sınırı içi alan ağırlıklı ortalama · MODIS Temmuz (2000+) ve Landsat WELD yıllık (2000 öncesi)',
      unit: 'NDVI',
      yDecimals: 2,
      series: chartSeries,
      trend: trendChart,
      markers: !single
        ? [
            { x: s0, y: startS.value, label: String(s0), color: '#38bdf8' },
            { x: s1, y: endS.value, label: String(s1), color: '#4ade80' },
          ]
        : [],
    },
  ];

  if (!single) {
    charts.push({
      id: 'ndvi-classes',
      kind: 'bar',
      title: 'NDVI sınıf dağılımı: başlangıç ve bitiş yılı',
      subtitle: 'Geçerli NDVI alanına göre yüzde pay',
      unit: '%',
      yDecimals: 1,
      categories: CLASSES.map((c) => `${c.label} (${c.range})`),
      series: [
        { name: String(s0), color: '#94a3b8', values: startS.classes.map((c) => c.pct) },
        { name: String(s1), color: '#4ade80', values: endS.classes.map((c) => c.pct) },
      ],
    });
  }

  // --- 9) Tablolar ---
  const classRows = CLASSES.map((c, i) => {
    const a = startS.classes[i];
    const b = endS.classes[i];
    const row = [c.label, c.range, fNum(a.areaKm2, 0), fNum(a.pct, 1)];
    if (!single) row.push(fNum(b.areaKm2, 1 - 1), fNum(b.pct, 1), fSigned(b.pct - a.pct, 1));
    else row.push(fNum(b.areaKm2, 0), fNum(b.pct, 1));
    return row;
  });
  const classCols = [
    { label: 'Sınıf', align: 'left' },
    { label: 'NDVI aralığı', align: 'left' },
    { label: `${s0} alan (km²)`, align: 'right' },
    { label: `${s0} pay (%)`, align: 'right' },
  ];
  if (!single) classCols.push({ label: `${s1} alan (km²)`, align: 'right' }, { label: `${s1} pay (%)`, align: 'right' }, { label: 'Değişim (puan)', align: 'right' });
  else classCols.push({ label: `${s1} alan (km²)`, align: 'right' }, { label: `${s1} pay (%)`, align: 'right' });

  const tables = [
    {
      id: 'ndvi-series-table',
      title: 'Yıllık NDVI serisi',
      columns: [
        { label: 'Yıl', align: 'left' },
        { label: 'Kaynak', align: 'left' },
        { label: 'Ortalama NDVI', align: 'right' },
        { label: 'Geçerli gözlem (%)', align: 'right' },
        { label: 'Yüksek sınıf payı ≥ 0,60 (%)', align: 'right' },
        { label: 'Not', align: 'left' },
      ],
      rows: series.map((p) => [
        String(p.year),
        p.sourceLabel,
        fNum(p.value, 3),
        fNum(p.validPct, 1),
        fNum(p.classes[3].pct, 1),
        p.year === s0 ? 'Başlangıç' : p.year === s1 ? 'Bitiş' : '',
      ]),
      note: 'Yüksek sınıf payı, geçerli NDVI alanına göre hesaplanmıştır. Geçerli gözlem oranı, il alanı içinde saydam olmayan (NDVI ≥ ~0) piksel yüzdesidir.',
    },
    {
      id: 'ndvi-classes-table',
      title: single ? `${s1} yılı NDVI sınıf dağılımı` : `NDVI sınıf dağılımı: ${s0} ve ${s1}`,
      columns: classCols,
      rows: classRows,
      note: 'Alanlar, piksel alanlarının enlem düzeltmeli toplamıdır; yüzdeler geçerli NDVI alanına göredir.',
    },
  ];
  if (!single && transitions.length) {
    tables.push({
      id: 'ndvi-transitions-table',
      title: `NDVI sınıf geçişleri: ${s0} → ${s1}`,
      columns: [
        { label: 'Başlangıç sınıfı', align: 'left' },
        { label: 'Bitiş sınıfı', align: 'left' },
        { label: 'Alan (km²)', align: 'right' },
        { label: 'Değişen alan içindeki pay (%)', align: 'right' },
        { label: 'İl alanına oranı (%)', align: 'right' },
      ],
      rows: transitions.slice(0, 12).map((t) => [`${t.from} (${CLASSES.find((c) => c.key === t.fromKey).range})`, `${t.to} (${CLASSES.find((c) => c.key === t.toKey).range})`, fNum(t.areaKm2, 1), fNum(t.pctOfChanged, 1), fNum(t.pctOfProvince, 2)]),
      note: 'Sınıf geçişleri, her iki yılda da geçerli NDVI değeri bulunan pikseller için ortak ızgarada hesaplanmıştır.',
    });
  }

  // --- 10) Kaynaklar ---
  const usedKeys = [...new Set(series.map((p) => p.source))];
  const sources = usedKeys.map((k) =>
    describeSource(k, k === 'ndvi_modis' ? 'Aylık NDVI (Temmuz) haritası, serisi, sınıf dağılımı ve değişim haritası (2000+)' : 'Yıllık NDVI kompoziti; 2000 öncesi yıllar için harita, seri ve sınıf dağılımı')
  );

  return {
    ok: true,
    typeId: TYPE_ID,
    typeName: type.name,
    title: type.analysis.title,
    color: type.color,
    icon: type.icon,
    requested: { start, end },
    range,
    generatedAt: new Date().toISOString(),
    primary,
    summary,
    findings,
    caveats,
    sources,
    charts,
    tables,
    overlay,
    extras: {
      mixedSources,
      changeSummary,
      transitions: transitions.slice(0, 12),
      areaNote: AREA_NOTE,
    },
  };
}

module.exports = { analyzeNdvi };
