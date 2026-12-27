'use strict';
/**
 * Kar örtüsü analizi — MODIS Terra MOD10CM aylık ortalama kar örtüsü yüzdesi (Ocak, 2001–2026)
 *  - Yıllık (Ocak) ortalama kar örtüsü (%) ve alan ağırlıklı istatistikler
 *  - Eşik üstü kar alanları (≥ %50, ≥ %25)
 *  - Değişim haritası: başlangıç → bitiş yılı Ocak ortalaması farkı (puan)
 */
const geom = require('../geomath');
const {
  typeOf, pickDataYears, rangeInfo, compactYears, continuousValues, tileRequestsForYears,
  prefetchWithProgress, renderOverlay, rampColor, overlayMeta, fNum, fSigned, fDeltaPp, deltaText, describeSource, AREA_NOTE,
} = require('./common');
const { getGrid } = require('../raster');

const TYPE_ID = 'kar';
const THRESHOLDS = [10, 25, 50, 75];

function statsOf(grid, values) {
  let sumW = 0, areaSum = 0, valid = 0;
  const thArea = THRESHOLDS.map(() => 0);
  for (let i = 0; i < grid.count; i++) {
    const v = values[i];
    if (Number.isNaN(v)) continue;
    valid++;
    const a = grid.area[i];
    sumW += v * a;
    areaSum += a;
    for (let k = 0; k < THRESHOLDS.length; k++) if (v >= THRESHOLDS[k]) thArea[k] += a;
  }
  const total = grid.areaKm2;
  return {
    mean: areaSum > 0 ? sumW / areaSum : NaN,
    valid,
    validPct: (100 * valid) / grid.count,
    validAreaKm2: areaSum,
    thresholds: THRESHOLDS.map((t, k) => ({ value: t, areaKm2: thArea[k], pct: (100 * thArea[k]) / total, shareOfValid: areaSum > 0 ? (100 * thArea[k]) / areaSum : NaN })),
  };
}

function trendObj(points) {
  const t = geom.trend(points);
  return {
    n: t.n,
    senSlope: geom.round(t.senSlope, 4),
    perDecade: geom.round(t.perDecade, 2),
    linSlope: geom.round(t.linSlope, 4),
    linIntercept: geom.round(t.linIntercept, 2),
    r2: geom.round(t.r2, 3),
    mkS: t.mkS,
    mkZ: geom.round(t.mkZ, 3),
    pValue: geom.round(t.pValue, 4),
    significant: t.significant,
    totalChange: geom.round(t.totalChange, 2),
  };
}

async function analyzeSnow({ start, end, progress = () => {} }) {
  const type = typeOf(TYPE_ID);
  const pick = pickDataYears(TYPE_ID, start, end);
  const range = rangeInfo(TYPE_ID, { start, end }, pick);
  const years = pick.years;
  const s0 = pick.effStart;
  const s1 = pick.effEnd;
  const single = s0 === s1;

  progress(0.02, 'MODIS kar örtüsü karoları hazırlanıyor…');
  await prefetchWithProgress(tileRequestsForYears(TYPE_ID, years), {
    concurrency: 6,
    onProgress: (p) => progress(0.02 + 0.56 * p, 'Uydu karoları indiriliyor / önbellekten okunuyor…'),
  });

  const grid = getGrid(6);
  const perYear = new Map();
  const series = [];
  for (let i = 0; i < years.length; i++) {
    const y = years[i];
    const r = await continuousValues('snow', y, 6, { alphaZeroValue: 0 });
    const st = statsOf(grid, r.values);
    perYear.set(y, { st, values: r.values });
    series.push({
      year: y,
      value: geom.round(st.mean, 1),
      area50Km2: geom.round(st.thresholds[2].areaKm2, 1),
      area25Km2: geom.round(st.thresholds[1].areaKm2, 1),
      pct50: geom.round(st.thresholds[2].pct, 1),
      validPct: geom.round(st.validPct, 1),
    });
    progress(0.6 + 0.24 * ((i + 1) / years.length), `${y} Ocak kar örtüsü işleniyor (${i + 1}/${years.length})…`);
  }
  const first = series[0];
  const last = series[series.length - 1];
  const delta = last.value - first.value;
  const pctChange = first.value !== 0 ? (100 * delta) / Math.abs(first.value) : null;
  const pts = series.map((p) => ({ x: p.year, y: p.value }));
  const trend = trendObj(pts);
  const maxP = series.reduce((a, b) => (b.value > a.value ? b : a));
  const minP = series.reduce((a, b) => (b.value < a.value ? b : a));

  // Değişim haritası
  let overlay = null;
  let change = null;
  if (!single && perYear.has(s0) && perYear.has(s1)) {
    progress(0.88, 'Kar örtüsü değişim haritası hesaplanıyor…');
    const A = perYear.get(s0).values;
    const B = perYear.get(s1).values;
    const scale = 40;
    let both = 0, sumW = 0, areaW = 0, more = 0, less = 0;
    const img = renderOverlay(grid, (i) => {
      const a = A[i];
      const b = B[i];
      if (Number.isNaN(a) || Number.isNaN(b)) return null;
      const d = b - a;
      both++;
      sumW += d * grid.area[i];
      areaW += grid.area[i];
      if (d >= 10) more++;
      else if (d <= -10) less++;
      return rampColor(d, scale, [194, 65, 12], [56, 189, 248]);
    });
    change = {
      meanDiff: geom.round(areaW ? sumW / areaW : NaN, 1),
      morePct: geom.round((100 * more) / Math.max(1, both), 1),
      lessPct: geom.round((100 * less) / Math.max(1, both), 1),
      validPixels: both,
      validPct: geom.round((100 * both) / grid.count, 1),
    };
    overlay = {
      dataUrl: img.dataUrl,
      ...overlayMeta(grid, {
        title: `Ocak ayı ortalama kar örtüsü değişimi: ${s0} → ${s1} (MODIS)`,
        description: 'Her piksel için bitiş yılı Ocak ortalama kar örtüsü yüzdesinden başlangıç yılı değeri çıkarılmıştır. Turuncu/kahverengi: kar örtüsünün azaldığı, mavi: arttığı alanlar (yüzde puanı).',
        legend: { type: 'diverging', unit: 'puan (%)', scale, negColor: '#c2410c', posColor: '#38bdf8', negLabel: '−40 puan (daha az kar)', posLabel: '+40 puan (daha çok kar)' },
        stats: change,
        note: 'Değişim, iki yılın Ocak ayları ortalamasının farkıdır (yüzde puanı). Tek bir kış mevsiminin kar yağışı rejimine bağlı yıllar arası dalgalanmalar içerir; eğilim için zaman serisine bakınız.',
      }),
    };
  }

  const primary = {
    key: 'snow_january',
    title: 'Ocak ayı ortalama kar örtüsü',
    unit: '%',
    description: 'Muş il sınırı içindeki piksellerin Ocak ayı ortalama kar örtüsü yüzdesinin alan ağırlıklı ortalaması (MODIS MOD10CM).',
    method: 'MODIS Terra MOD10CM aylık ortalama kar örtüsü yüzdesi (GIBS, z6, Ocak). Renk haritasından okunan %0–100 değerleri; saydam pikseller %0 kabul edilir. Eğilim: Theil–Sen eğimi ve Mann–Kendall testi (bağlantı ve süreklilik düzeltmeli normal yaklaşımı).',
    series,
    start: { year: s0, value: first.value },
    end: { year: s1, value: last.value },
    delta: geom.round(delta, 1),
    pctChange: geom.round(pctChange, 1),
    trend,
  };

  const stA = perYear.get(s0).st;
  const stB = perYear.get(s1).st;
  const a50 = stB.thresholds[2];
  const summary = [
    {
      label: `${s1} Ocak ortalama kar örtüsü`,
      value: fNum(last.value, 1),
      unit: '%',
      delta: single ? null : { text: fDeltaPp(delta, 1), tone: delta > 0 ? 'cool' : delta < 0 ? 'warm' : 'neutral' },
      sub: single ? 'MODIS MOD10CM aylık ortalama' : `${s0}: %${fNum(first.value, 1)} → ${s1}: %${fNum(last.value, 1)}${pctChange !== null ? ` (${fSigned(pctChange, 1)}%)` : ''}`,
    },
    {
      label: 'Eğilim (Theil–Sen)',
      value: trend.n >= 2 ? fSigned(trend.perDecade, 2) : '—',
      unit: '% / 10 yıl',
      delta: trend.n >= 4 ? { text: `MK p = ${fNum(trend.pValue, 3)}`, tone: trend.significant ? (trend.perDecade > 0 ? 'cool' : 'warm') : 'neutral' } : null,
      sub: trend.n >= 4 ? `${trend.n} yıl · ${trend.significant ? 'İstatistiksel olarak anlamlı (α = 0,05)' : 'İstatistiksel olarak anlamlı değil (α = 0,05)'}` : `${trend.n} yıl · eğilim için yetersiz veri`,
    },
    {
      label: `Yoğun kar alanı (≥ %50) · ${s1}`,
      value: fNum(a50.areaKm2, 1),
      unit: 'km²',
      delta: single ? null : { text: `${deltaText(a50.areaKm2 - stA.thresholds[2].areaKm2, 1)} km²`, tone: a50.areaKm2 > stA.thresholds[2].areaKm2 ? 'cool' : a50.areaKm2 < stA.thresholds[2].areaKm2 ? 'warm' : 'neutral' },
      sub: `İl alanının %${fNum(a50.pct, 1)}’i${single ? '' : ` · ${s0}: ${fNum(stA.thresholds[2].areaKm2, 1)} km² (%${fNum(stA.thresholds[2].pct, 1)})`}`,
    },
    {
      label: `En yüksek / en düşük Ocak (${s0}–${s1})`,
      value: fNum(maxP.value, 1),
      unit: `% (${maxP.year})`,
      delta: null,
      sub: `En düşük: ${minP.year} · %${fNum(minP.value, 1)} · seri ortalaması %${fNum(geom.mean(series.map((p) => p.value)), 1)}`,
    },
  ];

  const findings = [];
  if (single) {
    findings.push({
      text: `${s1} yılı Ocak ayında Muş il sınırı içi ortalama kar örtüsü %${fNum(last.value, 1)}, yoğun kar alanı (≥ %50) ${fNum(last.area50Km2, 1)} km² (il alanının %${fNum(last.pct50, 1)}’i) olarak hesaplandı. Tek yıl seçildiği için değişim ve eğilim analizi yapılmadı.`,
      tone: 'neutral',
    });
  } else {
    findings.push({
      text: `${s0} → ${s1} Ocak ortalaması %${fNum(first.value, 1)} düzeyinden %${fNum(last.value, 1)} düzeyine ${delta >= 0 ? 'yükseldi' : 'düştü'} (${fDeltaPp(delta, 1)}).`,
      tone: delta > 0 ? 'cool' : delta < 0 ? 'warm' : 'neutral',
    });
    findings.push({
      text: `${first.year}–${last.year} Ocak serisinde (n = ${trend.n}) Theil–Sen eğimi ${fSigned(trend.perDecade, 2)} puan/on yıl, Mann–Kendall p = ${fNum(trend.pValue, 3)} olarak hesaplandı; eğilim istatistiksel olarak ${trend.significant ? 'anlamlıdır (α = 0,05)' : 'anlamlı değildir (α = 0,05)'}.`,
      tone: trend.significant ? (trend.perDecade > 0 ? 'cool' : 'warm') : 'neutral',
    });
    findings.push({
      text: `Serinin en yüksek Ocak kar örtüsü ${maxP.year} (%${fNum(maxP.value, 1)}), en düşük ${minP.year} (%${fNum(minP.value, 1)}) yılında görüldü. Yıllar arası dalgalanma kış yağış rejimindeki doğal değişkenliği yansıtır.`,
      tone: 'neutral',
    });
    findings.push({
      text: `Yoğun kar alanı (≥ %50) ${s0} yılında ${fNum(stA.thresholds[2].areaKm2, 1)} km² (%${fNum(stA.thresholds[2].pct, 1)}) iken ${s1} yılında ${fNum(a50.areaKm2, 1)} km² (%${fNum(a50.pct, 1)}) oldu (${deltaText(a50.areaKm2 - stA.thresholds[2].areaKm2, 1)} km²).`,
      tone: a50.areaKm2 >= stA.thresholds[2].areaKm2 ? 'cool' : 'warm',
    });
    if (change) {
      findings.push({
        text: `Değişim haritasında il alanının %${fNum(change.lessPct, 1)}’inde kar örtüsü belirgin biçimde azalmış (≥ −10 puan), %${fNum(change.morePct, 1)}’inde artmıştır (≥ +10 puan); alan ağırlıklı ortalama fark ${deltaText(change.meanDiff, 1)} puandır.`,
        tone: change.meanDiff < 0 ? 'warm' : 'cool',
      });
    }
    if (range.missingYears.length) findings.push({ text: `Seçilen aralıkta ${compactYears(range.missingYears)} yılları için Ocak ayı kar örtüsü verisi yoktur (MOD10CM Ocak serisi 2001’de başlar); bu yıllar analize dahil edilmemiştir.`, tone: 'warn' });
    if (range.fallback) findings.push({ text: `Seçilen aralıkta kar örtüsü verisi bulunmadığından en yakın veri yılı (${s1}) tek yıl olarak incelenmiştir.`, tone: 'warn' });
  }

  const caveats = [
    'MODIS MOD10CM 0,05° (≈ 5,6 km) çözünürlüklü bir iklim modelleme ızgarası (CMG) ürünüdür; vadi tabanları, güneye bakan yamaçlar ve yüksek zirveler arasındaki kar dağılımı tek pikselde ortalanır.',
    'Seri yalnızca Ocak ayı ortalamasını temsil eder; Aralık, Şubat veya Mart karlanması farklı eğilimler gösterebilir. Ocak ortalaması tek bir kar fırtınasının etkisini yumuşatır ancak kışlar arası doğal dalgalanma büyüktür.',
    'NDSI (Normalize Edilmiş Kar İndeksi) yoğun orman altındaki karı ve ince kar örtüsünü zayıf algılar; bulut gölgeleri ve karanlık yüzeyler yanlış sınıflandırmaya yol açabilir. MOD10CM bu etkileri kısmen düzeltilmiş aylık ortalamadır.',
    'GIBS kar örtüsü katmanında saydam pikseller analizde %0 kar olarak kabul edilmiştir; bu durum özellikle veri boşluğu bulunan piksellerde ortalamayı bir miktar düşürebilir. Geçerli gözlem oranı tabloda raporlanmıştır.',
    'Kar örtüsü yüzdesi kar kalınlığı veya kar su eşdeğeri (SWE) değildir; su kaynakları açısından yorumlanırken ayrı kar-su eşdeğeri verileri kullanılmalıdır.',
    'Değerler GIBS renk haritasından okunmuştur; %10’luk basamaklara yuvarlanmış olabilir (renk haritası aralıkları).',
  ];

  const charts = [
    {
      id: 'snow-series',
      kind: 'line',
      title: 'Ocak ayı ortalama kar örtüsü',
      subtitle: 'Muş il sınırı içi alan ağırlıklı ortalama · MODIS MOD10CM',
      unit: '%',
      yDecimals: 1,
      series: [{ name: 'Ocak ortalaması (%)', color: '#93c5fd', points: pts }],
      trend: trend.n >= 4 ? { slope: trend.linSlope, intercept: trend.linIntercept, color: '#fbbf24', label: `Doğrusal eğilim (${fSigned(trend.perDecade, 2)} puan/10 yıl)` } : null,
      markers: !single ? [
        { x: s0, y: first.value, label: String(s0), color: '#94a3b8' },
        { x: s1, y: last.value, label: String(s1), color: '#93c5fd' },
      ] : [],
    },
  ];
  if (!single) {
    charts.push({
      id: 'snow-compare',
      kind: 'bar',
      title: `Kar örtüsü göstergeleri: ${s0} ve ${s1}`,
      subtitle: 'Ortalama kar örtüsü (%) ve eşik üstü alan payları (%)',
      unit: '%',
      yDecimals: 1,
      categories: ['Ortalama kar örtüsü', 'Alan payı ≥ %10', 'Alan payı ≥ %25', 'Yoğun kar alanı ≥ %50'],
      series: [
        { name: String(s0), color: '#94a3b8', values: [geom.round(stA.mean, 1), ...stA.thresholds.map((t) => geom.round(t.pct, 1))] },
        { name: String(s1), color: '#93c5fd', values: [geom.round(stB.mean, 1), ...stB.thresholds.map((t) => geom.round(t.pct, 1))] },
      ],
    });
  }

  const tables = [
    {
      id: 'snow-series-table',
      title: 'Ocak ayı kar örtüsü serisi (MODIS MOD10CM)',
      columns: [
        { label: 'Yıl', align: 'left' },
        { label: 'Ortalama kar örtüsü (%)', align: 'right' },
        { label: 'Yoğun kar alanı ≥ %50 (km²)', align: 'right' },
        { label: 'İl alanına oranı (%)', align: 'right' },
        { label: '≥ %50 alan payı, geçerli alan (%)', align: 'right' },
        { label: 'Geçerli gözlem (%)', align: 'right' },
        { label: 'Not', align: 'left' },
      ],
      rows: series.map((p) => {
        const st = perYear.get(p.year).st;
        return [String(p.year), fNum(p.value, 1), fNum(p.area50Km2, 1), fNum(p.pct50, 1), fNum(st.thresholds[2].shareOfValid, 1), fNum(p.validPct, 1), p.year === s0 ? 'Başlangıç' : p.year === s1 ? 'Bitiş' : ''];
      }),
      note: 'Ortalama kar örtüsü, Ocak ayı ortalama kar örtüsü yüzdesinin il sınırı içi alan ağırlıklı ortalamasıdır. Saydam pikseller %0 kabul edilir.',
    },
    {
      id: 'snow-threshold-table',
      title: `Eşik üstü kar alanları: ${s0}${single ? '' : ` ve ${s1}`}`,
      columns: [
        { label: 'Eşik', align: 'left' },
        { label: `${s0} alan (km²)`, align: 'right' },
        { label: `${s0} il alanına oranı (%)`, align: 'right' },
        ...(single ? [] : [{ label: `${s1} alan (km²)`, align: 'right' }, { label: `${s1} il alanına oranı (%)`, align: 'right' }, { label: 'Değişim (km²)', align: 'right' }]),
      ],
      rows: THRESHOLDS.map((t, k) => {
        const a = stA.thresholds[k];
        const b = stB.thresholds[k];
        const row = [`≥ %${t}`, fNum(a.areaKm2, 1), fNum(a.pct, 1)];
        if (!single) row.push(fNum(b.areaKm2, 1), fNum(b.pct, 1), fSigned(b.areaKm2 - a.areaKm2, 1));
        return row;
      }),
      note: 'Piksel değeri, o pikselde Ocak ayı boyunca ortalama kar örtüsü yüzdesidir; eşik üstü alan, eşiği aşan piksellerin toplam alanıdır.',
    },
  ];

  const sources = [describeSource('snow', 'Ocak ayı ortalama kar örtüsü, eşik analizleri, zaman serisi ve değişim haritası (2001+)')];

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
      extremes: { max: { year: maxP.year, value: maxP.value }, min: { year: minP.year, value: minP.value }, mean: geom.round(geom.mean(series.map((p) => p.value)), 1) },
      areaNote: AREA_NOTE,
    },
  };
}

module.exports = { analyzeSnow };
