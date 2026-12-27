'use strict';
/**
 * Yerleşim alanları analizi
 *  - Birincil: VIIRS Black Marble yıllık gece ışığı kompozitleri (2012 ve 2016; GIBS, z8)
 *    Piksel parlaklığı (luminans, 0–255) ışık göstergesi olarak kullanılır.
 *  - Değişim haritası: 2012 → 2016 parlaklık farkı (piksel bazlı).
 *  - Statik referans: Landsat HBASE insan yapımı yerleşim / yol envanteri (yıla özgü değil).
 *
 * Not: Günlük VIIRS Day/Night Band katmanı ay ışığı, bulut ve sensör gürültüsü nedeniyle
 * yıl bazlı karşılaştırmalarda güvenilir bulunmadığından (ön testlerde karanlık bölgelerde
 * bile yüksek parlaklık) analizde kullanılmaz.
 */
const geom = require('../geomath');
const {
  typeOf, pickDataYears, rangeInfo, compactYears, rgbValues, classValues, tileRequestsForYears,
  prefetchWithProgress, renderOverlay, rampColor, overlayMeta, fNum, fSigned, fPct, deltaText, describeSource, AREA_NOTE,
} = require('./common');
const { getGrid } = require('../raster');
const { timeForSource } = require('../gibs');
const { getColormap } = require('../colormaps');

const TYPE_ID = 'yerlesim';
const THRESHOLDS = [
  { value: 40, label: '≥ 40 (zayıf ışık)' },
  { value: 60, label: '≥ 60 (belirgin ışık)' },
  { value: 100, label: '≥ 100 (güçlü ışık)' },
  { value: 150, label: '≥ 150 (çok güçlü)' },
  { value: 200, label: '≥ 200 (doygun)' },
];

function quantile(sorted, f) {
  if (!sorted.length) return NaN;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.round(f * (sorted.length - 1))));
  return sorted[idx];
}

function luminanceStats(grid, values) {
  const n = grid.count;
  const vals = [];
  let areaSum = 0;
  let sumW = 0;
  const thArea = THRESHOLDS.map(() => 0);
  for (let i = 0; i < n; i++) {
    const v = values[i];
    if (Number.isNaN(v)) continue;
    const a = grid.area[i];
    vals.push(v);
    areaSum += a;
    sumW += v * a;
    for (let k = 0; k < THRESHOLDS.length; k++) if (v >= THRESHOLDS[k].value) thArea[k] += a;
  }
  vals.sort((a, b) => a - b);
  const totalArea = grid.areaKm2;
  return {
    valid: vals.length,
    validPct: geom.round((100 * vals.length) / n, 1),
    mean: sumW / areaSum,
    median: quantile(vals, 0.5),
    p75: quantile(vals, 0.75),
    p90: quantile(vals, 0.9),
    p95: quantile(vals, 0.95),
    p99: quantile(vals, 0.99),
    max: vals[vals.length - 1],
    thresholds: THRESHOLDS.map((t, k) => ({
      value: t.value,
      label: t.label,
      areaKm2: geom.round(thArea[k], 1),
      pct: geom.round((100 * thArea[k]) / totalArea, 2),
    })),
  };
}

async function analyzeSettlement({ start, end, progress = () => {} }) {
  const type = typeOf(TYPE_ID);
  const pick = pickDataYears(TYPE_ID, start, end);
  const range = rangeInfo(TYPE_ID, { start, end }, pick);
  const years = pick.years;
  const s0 = pick.effStart;
  const s1 = pick.effEnd;
  const single = s0 === s1;

  // --- 1) Karoları indir ---
  const reqs = tileRequestsForYears(TYPE_ID, years);
  const g8 = getGrid(8);
  for (const t of g8.tiles) reqs.push({ key: 'hbase', time: 'default', z: 8, x: t.tx, y: t.ty });
  progress(0.02, `VIIRS Black Marble ve HBASE karoları hazırlanıyor (${years.length} ışık kompoziti)…`);
  await prefetchWithProgress(reqs, {
    concurrency: 6,
    onProgress: (p) => progress(0.02 + 0.58 * p, 'Uydu karoları indiriliyor / önbellekten okunuyor…'),
  });

  // --- 2) Yıllık parlaklık istatistikleri ---
  const statsByYear = new Map();
  const lumByYear = new Map();
  for (let i = 0; i < years.length; i++) {
    const y = years[i];
    const r = await rgbValues('bmarble', y, 8);
    const st = luminanceStats(r.grid, r.luminance);
    lumByYear.set(y, r.luminance);
    statsByYear.set(y, st);
    progress(0.62 + 0.2 * ((i + 1) / years.length), `${y} gece ışığı kompoziti işleniyor (${i + 1}/${years.length})…`);
  }
  const stA = statsByYear.get(s0);
  const stB = statsByYear.get(s1);

  // --- 3) HBASE statik envanteri ---
  progress(0.84, 'Landsat HBASE statik yerleşim envanteri işleniyor…');
  const hb = await classValues('hbase', s1, 8);
  const hbLut = getColormap('Landsat_Human_Built-up_And_Settlement_Extent');
  const hbArea = new Map();
  for (let i = 0; i < hb.grid.count; i++) {
    const c = hb.codes[i];
    if (c < 0) continue;
    hbArea.set(c, (hbArea.get(c) || 0) + hb.grid.area[i]);
  }
  const builtEntry = hbLut.entries.find((e) => e.cls === 'HBASE');
  const roadEntry = hbLut.entries.find((e) => e.cls === 'Road');
  const notBuiltEntry = hbLut.entries.find((e) => e.cls === 'Not HBASE');
  const hbAreaOf = (e) => (e ? hbArea.get(e.code) || 0 : 0);
  const hbaseStats = {
    builtKm2: geom.round(hbAreaOf(builtEntry), 1),
    roadKm2: geom.round(hbAreaOf(roadEntry), 1),
    notBuiltKm2: geom.round(hbAreaOf(notBuiltEntry), 1),
    builtPct: geom.round((100 * hbAreaOf(builtEntry)) / hb.grid.areaKm2, 2),
    roadPct: geom.round((100 * hbAreaOf(roadEntry)) / hb.grid.areaKm2, 2),
    validPct: geom.round((100 * hb.valid) / hb.grid.count, 1),
  };

  // --- 4) Değişim haritası (piksel bazlı parlaklık farkı) ---
  let overlay = null;
  let change = null;
  if (!single && lumByYear.has(s0) && lumByYear.has(s1)) {
    progress(0.9, 'Gece ışığı değişim haritası ve istatistikleri hesaplanıyor…');
    const a = lumByYear.get(s0);
    const b = lumByYear.get(s1);
    const scale = 30;
    const T_LIT = 60;
    const T_STRONG = 100;
    let both = 0, sumW = 0, areaW = 0, brighter = 0, dimmer = 0;
    let litNewArea = 0, litLostArea = 0, strongNewArea = 0, newLightMean = 0, newLightN = 0;
    const img = renderOverlay(g8, (i) => {
      const va = a[i];
      const vb = b[i];
      if (Number.isNaN(va) || Number.isNaN(vb)) return null;
      const d = vb - va;
      const ar = g8.area[i];
      both++;
      sumW += d * ar;
      areaW += ar;
      if (d >= 10) brighter++;
      else if (d <= -10) dimmer++;
      if (va < T_LIT && vb >= T_LIT) {
        litNewArea += ar;
        newLightMean += vb;
        newLightN++;
      }
      if (va >= T_LIT && vb < T_LIT) litLostArea += ar;
      if (va < T_STRONG && vb >= T_STRONG) strongNewArea += ar;
      return rampColor(d, scale, [56, 132, 255], [251, 146, 60]);
    });
    change = {
      meanDiff: geom.round(areaW ? sumW / areaW : NaN, 2),
      brighterPct: geom.round((100 * brighter) / Math.max(1, both), 1),
      dimmerPct: geom.round((100 * dimmer) / Math.max(1, both), 1),
      litNewKm2: geom.round(litNewArea, 1),
      litLostKm2: geom.round(litLostArea, 1),
      strongNewKm2: geom.round(strongNewArea, 1),
      newLightMean: newLightN ? geom.round(newLightMean / newLightN, 1) : null,
      validPixels: both,
      validPct: geom.round((100 * both) / g8.count, 1),
    };
    overlay = {
      dataUrl: img.dataUrl,
      ...overlayMeta(g8, {
        title: `Gece ışığı parlaklığı değişimi: ${s0} → ${s1} (VIIRS Black Marble)`,
        description: 'Her piksel için bitiş yılı parlaklığından başlangıç yılı parlaklığı çıkarılmıştır. Mavi: ışığın azaldığı, turuncu: arttığı alanlar; soluk tonlar küçük farkları gösterir.',
        legend: { type: 'diverging', unit: 'parlaklık (0–255)', scale, negColor: '#3884ff', posColor: '#fb923c', negLabel: '−30 (kararan)', posLabel: '+30 (aydınlanan)' },
        stats: change,
        note: 'Parlaklık, GIBS Black Marble renkli kompozitinin luminansıdır (0–255). Yeni yol, kamu tesisi ve yapılaşma alanları ile mevsimsel ışık farkları bu haritada birlikte görünür.',
      }),
    };
  }

  // --- 5) Birincil özet ---
  const series = years.map((y) => {
    const st = statsByYear.get(y);
    return {
      year: y,
      value: geom.round(st.mean, 2),
      median: geom.round(st.median, 1),
      p90: geom.round(st.p90, 1),
      p95: geom.round(st.p95, 1),
      p99: geom.round(st.p99, 1),
      litAreaKm2: st.thresholds[1].areaKm2,
      strongAreaKm2: st.thresholds[2].areaKm2,
      validPct: st.validPct,
    };
  });
  const first = series[0];
  const last = series[series.length - 1];
  const delta = last.value - first.value;
  const pctChange = first.value !== 0 ? (100 * delta) / Math.abs(first.value) : null;
  const primary = {
    key: 'black_marble',
    title: 'Ortalama gece ışığı parlaklığı (VIIRS Black Marble)',
    unit: 'parlaklık (0–255)',
    description: 'Muş il sınırı içindeki piksellerin alan ağırlıklı ortalama luminansı (0–255). Yalnızca VIIRS Black Marble yıllık kompozitlerinin bulunduğu 2012 ve 2016 yılları için hesaplanır.',
    method: 'GIBS VIIRS_Black_Marble yıllık kompozit karoları (z8) RGB → luminans (0,299R + 0,587G + 0,114B). Işık eşikleri için alan ağırlıklı piksel sayımı; değişim haritası piksel bazlı fark (2012 → 2016).',
    series,
    start: { year: first.year, value: first.value },
    end: { year: last.year, value: last.value },
    delta: geom.round(delta, 2),
    pctChange: geom.round(pctChange, 1),
    trend: null,
  };

  // --- 6) Özet kartları ---
  const thB = stB ? stB.thresholds : stA.thresholds;
  const thA = stA.thresholds;
  const litDiff = thB[1].areaKm2 - thA[1].areaKm2;
  const strongDiff = thB[2].areaKm2 - thA[2].areaKm2;
  const summary = [
    {
      label: `${s1} ortalama parlaklık`,
      value: fNum(stB.mean, 1),
      unit: '/ 255',
      delta: single ? null : { text: deltaText(delta, 1), tone: delta > 0 ? 'warm' : delta < 0 ? 'cool' : 'neutral' },
      sub: single ? `VIIRS Black Marble ${s1} kompoziti` : `${s0}: ${fNum(stA.mean, 1)} → ${s1}: ${fNum(stB.mean, 1)}`,
    },
    {
      label: `Aydınlanan alan (≥ 60) · ${s1}`,
      value: fNum(thB[1].areaKm2, 1),
      unit: 'km²',
      delta: single ? null : { text: `${deltaText(litDiff, 1)} km²`, tone: litDiff > 0 ? 'warm' : litDiff < 0 ? 'cool' : 'neutral' },
      sub: single ? `İl alanının %${fNum(thB[1].pct, 2)}’i` : `${s0}: ${fNum(thA[1].areaKm2, 1)} km² → il alanının %${fNum(thB[1].pct, 2)}’i`,
    },
    {
      label: `Güçlü ışık alanı (≥ 100) · ${s1}`,
      value: fNum(thB[2].areaKm2, 1),
      unit: 'km²',
      delta: single ? null : { text: `${deltaText(strongDiff, 1)} km²`, tone: strongDiff > 0 ? 'warm' : strongDiff < 0 ? 'cool' : 'neutral' },
      sub: single ? `İl alanının %${fNum(thB[2].pct, 2)}’i` : `${s0}: ${fNum(thA[2].areaKm2, 1)} km² · il alanının %${fNum(thB[2].pct, 2)}’i`,
    },
    {
      label: 'Yerleşim alanı (HBASE, statik)',
      value: fNum(hbaseStats.builtKm2, 1),
      unit: 'km²',
      delta: null,
      sub: `İl alanının %${fNum(hbaseStats.builtPct, 2)}’i · yollar ${fNum(hbaseStats.roadKm2, 1)} km² · yıla özgü değil`,
    },
  ];

  // --- 7) Bulgular ---
  const findings = [];
  if (single) {
    findings.push({
      text: `${s1} VIIRS Black Marble kompozitinde Muş sınırı içi ortalama gece ışığı parlaklığı ${fNum(stB.mean, 1)}/255, aydınlanan alan (parlaklık ≥ 60) ${fNum(thB[1].areaKm2, 1)} km² (il alanının %${fNum(thB[1].pct, 2)}’i) olarak hesaplandı. Tek yıl seçildiği için değişim analizi yapılmadı.`,
      tone: 'neutral',
    });
  } else {
    findings.push({
      text: `${s0} → ${s1} döneminde ortalama gece ışığı parlaklığı ${fNum(stA.mean, 1)} değerinden ${fNum(stB.mean, 1)} değerine ${delta >= 0 ? 'yükseldi' : 'düştü'} (${deltaText(delta, 1)}; ${fSigned(pctChange, 1)}%).`,
      tone: delta > 0 ? 'warm' : 'cool',
    });
    findings.push({
      text: `Aydınlanan alan (parlaklık ≥ 60) ${fNum(thA[1].areaKm2, 1)} km²’den ${fNum(thB[1].areaKm2, 1)} km²’ye ${litDiff >= 0 ? 'genişledi' : 'daraldı'} (${deltaText(litDiff, 1)} km²; il alanının %${fNum(thA[1].pct, 2)}’inden %${fNum(thB[1].pct, 2)}’ine). Güçlü ışık alanı (≥ 100) ${fNum(thA[2].areaKm2, 1)} km²’den ${fNum(thB[2].areaKm2, 1)} km²’ye ulaştı (${deltaText(strongDiff, 1)} km²).`,
      tone: litDiff > 0 ? 'warm' : 'cool',
    });
    if (change) {
      findings.push({
        text: `Piksel bazlı değişim haritasında il alanının %${fNum(change.brighterPct, 1)}’i belirgin biçimde aydınlanmış (fark ≥ +10), %${fNum(change.dimmerPct, 1)}’i kararmıştır (fark ≤ −10); alan ağırlıklı ortalama parlaklık farkı ${deltaText(change.meanDiff, 1)}’dir.`,
        tone: change.meanDiff > 0 ? 'warm' : 'cool',
      });
      findings.push({
        text: `Önceki kompozitte eşiğin altında olup ${s1}’de aydınlanan (≥ 60) alan ${fNum(change.litNewKm2, 1)} km², tersine kararan alan ${fNum(change.litLostKm2, 1)} km²’dir. Yeni güçlü ışık alanı (≥ 100) ${fNum(change.strongNewKm2, 1)} km²’dir.`,
        tone: 'warm',
      });
    }
  }
  findings.push({
    text: `Landsat HBASE statik envanterine göre Muş sınırı içinde insan yapımı yerleşim (HBASE) sınıfı ${fNum(hbaseStats.builtKm2, 1)} km² (%${fNum(hbaseStats.builtPct, 2)}), yollar ${fNum(hbaseStats.roadKm2, 1)} km² (%${fNum(hbaseStats.roadPct, 2)}) kaplamaktadır. Bu katman yıla özgü değildir ve gece ışığı kompozitleriyle doğrudan karşılaştırılamaz.`,
    tone: 'neutral',
  });
  if (!single && !(years.includes(2012) && years.includes(2016))) {
    findings.push({ text: `Seçilen aralıkta VIIRS Black Marble yıllık kompozitleri yalnızca sınırlı yıllarda bulunduğundan karşılaştırma ${compactYears(years)} yılları arasında yapılmıştır.`, tone: 'warn' });
  }
  if (range.staticReferenceYears.length) {
    findings.push({
      text: `Seçilen aralıkta ${compactYears(range.staticReferenceYears)} yılları için yıla özgü gece ışığı kompoziti yoktur; bu yıllar için haritada Landsat HBASE statik yerleşim envanteri referans olarak gösterilir.`,
      tone: 'warn',
    });
  }
  if (range.fallback) {
    findings.push({ text: `Seçilen aralıkta yıla özgü gece ışığı kompoziti bulunmadığından en yakın veri yılı (${s1}) tek yıl olarak incelenmiştir; HBASE statik envanteri ek referanstır.`, tone: 'warn' });
  }

  // --- 8) Uyarılar ---
  const caveats = [
    'VIIRS Black Marble yıllık kompozitleri GIBS’te yalnızca 2012 ve 2016 yılları için yayımlanmıştır; ara yıllar ve 2016 sonrası bu kaynakla değerlendirilemez. Daha uzun seriler için ham VIIRS Nighttime Lights (VNP46) verilerinin ayrıca işlenmesi gerekir.',
    'GIBS’teki günlük VIIRS Day/Night Band katmanı ay ışığı, bulut ve sensör gürültüsünden yoğun biçimde etkilendiği için (ön incelemede yeni ay tarihlerinde bile il alanının büyük bölümü yapay olarak parlak çıkmıştır) yıl bazlı karşılaştırmada kullanılmamıştır.',
    'Black Marble katmanı GIBS’te renklendirilmiş RGB PNG olarak sunulur; parlaklık bu görüntünün luminansıdır (0–255), kalibre edilmiş fiziksel radyans (nW·cm⁻²·sr⁻¹) değildir. Renk dönüşümü doygunluğu nedeniyle çok parlak alanlarda farklar sıkışabilir.',
    'Aydınlanan alan eşiği (≥ 60) ve değişim eşikleri (≥ +10 / ≤ −10) analist tarafından belirlenmiş göreli eşiklerdir; farklı eşikler farklı alan değerleri verir (eşik tablosuna bakınız).',
    'Gece ışıkları yerleşim yoğunluğunun yalnızca bir göstergesidir: yol aydınlatması, sanayi tesisleri, kamu binaları ve mevsimsel etkinlikler de ışık üretir; nüfus veya bina sayısı doğrudan ölçülmez.',
    'Landsat HBASE 30 m çözünürlüklü statik bir envanterdir (GIBS karoları ≈ 500 m’ye örneklenmiş); gece ışığı kompozitleriyle farklı tarih, sensör ve yönteme dayanır. HBASE yerleşim alanı 2012/2016 kompozitleriyle orantılı olmak zorunda değildir.',
  ];

  // --- 9) Grafikler ---
  const thresholdChart = {
    id: 'settlement-thresholds',
    kind: 'bar',
    title: 'Eşik üstü ışık alanları (VIIRS Black Marble)',
    subtitle: 'Parlaklık eşiğini aşan piksel alanı (km²)',
    unit: 'km²',
    yDecimals: 1,
    categories: THRESHOLDS.map((t) => `≥ ${t.value}`),
    series: single
      ? [{ name: String(s1), color: '#fbbf24', values: stB.thresholds.map((t) => t.areaKm2) }]
      : [
          { name: String(s0), color: '#94a3b8', values: stA.thresholds.map((t) => t.areaKm2) },
          { name: String(s1), color: '#fbbf24', values: stB.thresholds.map((t) => t.areaKm2) },
        ],
  };
  const metricChart = {
    id: 'settlement-metrics',
    kind: 'bar',
    title: 'Gece ışığı göstergeleri',
    subtitle: 'Ortalama parlaklık (0–255) ve 95. yüzdelik (0–255)',
    unit: 'parlaklık',
    yDecimals: 1,
    categories: ['Ortalama parlaklık', 'Medyan', '95. yüzdelik', '99. yüzdelik'],
    series: single
      ? [{ name: String(s1), color: '#fbbf24', values: [stB.mean, stB.median, stB.p95, stB.p99].map((v) => geom.round(v, 1)) }]
      : [
          { name: String(s0), color: '#94a3b8', values: [stA.mean, stA.median, stA.p95, stA.p99].map((v) => geom.round(v, 1)) },
          { name: String(s1), color: '#fbbf24', values: [stB.mean, stB.median, stB.p95, stB.p99].map((v) => geom.round(v, 1)) },
        ],
  };
  const charts = [thresholdChart, metricChart];

  // --- 10) Tablolar ---
  const tables = [
    {
      id: 'settlement-series-table',
      title: 'VIIRS Black Marble gece ışığı istatistikleri',
      columns: [
        { label: 'Yıl', align: 'left' },
        { label: 'Ort. parlaklık', align: 'right' },
        { label: 'Medyan', align: 'right' },
        { label: '90. yüzdelik', align: 'right' },
        { label: '95. yüzdelik', align: 'right' },
        { label: '99. yüzdelik', align: 'right' },
        { label: 'Aydınlanan alan ≥ 60 (km²)', align: 'right' },
        { label: 'Güçlü ışık ≥ 100 (km²)', align: 'right' },
        { label: 'İl alanına oranı ≥ 60 (%)', align: 'right' },
      ],
      rows: series.map((p) => {
        const st = statsByYear.get(p.year);
        return [String(p.year), fNum(p.value, 2), fNum(st.median, 1), fNum(st.p90, 1), fNum(st.p95, 1), fNum(st.p99, 1), fNum(st.thresholds[1].areaKm2, 1), fNum(st.thresholds[2].areaKm2, 1), fNum(st.thresholds[1].pct, 2)];
      }),
      note: 'Değerler Muş il sınırı içindeki piksellerden alan ağırlıklı olarak hesaplanmıştır. Parlaklık, Black Marble renkli kompozitinin luminansıdır (0–255).',
    },
    {
      id: 'settlement-threshold-table',
      title: 'Parlaklık eşiklerine göre alanlar',
      columns: [
        { label: 'Eşik', align: 'left' },
        { label: `${s0} alan (km²)`, align: 'right' },
        { label: `${s0} il alanına oranı (%)`, align: 'right' },
        ...(single ? [] : [{ label: `${s1} alan (km²)`, align: 'right' }, { label: `${s1} il alanına oranı (%)`, align: 'right' }, { label: 'Değişim (km²)', align: 'right' }]),
      ],
      rows: THRESHOLDS.map((t, k) => {
        const a = stA.thresholds[k];
        const b = stB.thresholds[k];
        const row = [t.label, fNum(a.areaKm2, 1), fNum(a.pct, 2)];
        if (!single) row.push(fNum(b.areaKm2, 1), fNum(b.pct, 2), fSigned(b.areaKm2 - a.areaKm2, 1));
        return row;
      }),
      note: 'Eşikler analist tarafından seçilmiştir; arka plan (karanlık) parlaklığı çoğunlukla 25–31 aralığındadır.',
    },
    {
      id: 'settlement-hbase-table',
      title: 'Landsat HBASE statik yerleşim envanteri (yıla özgü değil)',
      columns: [
        { label: 'Sınıf', align: 'left' },
        { label: 'Alan (km²)', align: 'right' },
        { label: 'İl alanına oranı (%)', align: 'right' },
      ],
      rows: [
        ['İnsan yapımı yerleşim (HBASE)', fNum(hbaseStats.builtKm2, 1), fNum(hbaseStats.builtPct, 2)],
        ['Yol', fNum(hbaseStats.roadKm2, 1), fNum(hbaseStats.roadPct, 2)],
        ['Yerleşim / yol dışı', fNum(hbaseStats.notBuiltKm2, 1), fNum((100 * hbaseStats.notBuiltKm2) / 8794.3, 2)],
      ],
      note: 'HBASE katmanı tek bir statik envanterdir; 2012 ve 2016 gece ışığı kompozitlerinden bağımsızdır.',
    },
  ];

  // --- 11) Kaynaklar ---
  const sources = [
    describeSource('bmarble', 'Yıllık gece ışığı kompozitleri, parlaklık istatistikleri ve değişim haritası (yalnızca 2012 ve 2016)'),
    describeSource('hbase', 'Statik insan yapımı yerleşim ve yol envanteri (tüm yıllar için referans)'),
  ];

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
      change,
      thresholds: THRESHOLDS,
      hbase: hbaseStats,
      areaNote: AREA_NOTE,
      excludedDailyDnb: 'VIIRS_SNPP_DayNightBand günlük katmanı ay ışığı/bulut etkisi nedeniyle kullanılmadı.',
    },
  };
}

module.exports = { analyzeSettlement };
