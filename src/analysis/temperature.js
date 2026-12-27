'use strict';
/**
 * Sıcaklık analizi
 *  - Birincil seri: NASA POWER aylık T2M → yıllık ortalama 2 m hava sıcaklığı (1984–2026, gerçek API)
 *  - Mekânsal / ikincil seriler: GIBS üzerinden MERRA-2 Temmuz ortalama 2 m sıcaklığı (1984+)
 *    ve MODIS Terra Temmuz gündüz arazi yüzey sıcaklığı (LST, 2000+)
 *  - Değişim haritaları: MERRA-2 Temmuz (başlangıç → bitiş) ve MODIS LST Temmuz (2000 → bitiş)
 */
const { getPowerT2M } = require('../power');
const geom = require('../geomath');
const { SOURCES } = require('../config');
const {
  typeOf, pickDataYears, rangeInfo, compactYears, continuousValues, tileRequestsForYears,
  prefetchWithProgress, renderOverlay, rampColor, overlayMeta, fNum, fSigned, fPct, deltaText, describeSource, AREA_NOTE,
} = require('./common');
const { getGrid } = require('../raster');

const TYPE_ID = 'sicaklik';

function meanStats(values) {
  let sum = 0;
  let n = 0;
  let mn = Infinity;
  let mx = -Infinity;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (Number.isNaN(v)) continue;
    sum += v;
    n++;
    if (v < mn) mn = v;
    if (v > mx) mx = v;
  }
  return { mean: n ? sum / n : NaN, n, min: mn, max: mx };
}

function pearson(a, b) {
  const n = Math.min(a.length, b.length);
  if (n < 2) return NaN;
  const ma = a.reduce((s, v) => s + v, 0) / n;
  const mb = b.reduce((s, v) => s + v, 0) / n;
  let sab = 0;
  let saa = 0;
  let sbb = 0;
  for (let i = 0; i < n; i++) {
    sab += (a[i] - ma) * (b[i] - mb);
    saa += (a[i] - ma) ** 2;
    sbb += (b[i] - mb) ** 2;
  }
  return saa && sbb ? sab / Math.sqrt(saa * sbb) : NaN;
}

function trendObj(points) {
  const t = geom.trend(points);
  return {
    n: t.n,
    senSlope: geom.round(t.senSlope, 4),
    perDecade: geom.round(t.perDecade, 3),
    linSlope: geom.round(t.linSlope, 4),
    linIntercept: geom.round(t.linIntercept, 4),
    r2: geom.round(t.r2, 3),
    mkS: t.mkS,
    mkZ: geom.round(t.mkZ, 3),
    pValue: geom.round(t.pValue, 4),
    significant: t.significant,
    totalChange: geom.round(t.totalChange, 3),
  };
}

function changeOverlay(grid, valuesA, valuesB, scale, opts = {}) {
  const neg = opts.neg || [59, 130, 246];
  const pos = opts.pos || [239, 68, 68];
  let nValid = 0;
  let sum = 0;
  let posN = 0;
  let negN = 0;
  const img = renderOverlay(grid, (i) => {
    const a = valuesA[i];
    const b = valuesB[i];
    if (Number.isNaN(a) || Number.isNaN(b)) return null;
    const d = b - a;
    nValid++;
    sum += d;
    if (d > 0) posN++;
    else if (d < 0) negN++;
    return rampColor(d, scale, neg, pos);
  });
  return {
    dataUrl: img.dataUrl,
    stats: {
      meanDiff: geom.round(nValid ? sum / nValid : NaN, 2),
      warmingPct: geom.round(100 * posN / Math.max(1, nValid), 1),
      coolingPct: geom.round(100 * negN / Math.max(1, nValid), 1),
      validPixels: nValid,
      validPct: geom.round(100 * nValid / grid.count, 1),
    },
  };
}

async function analyzeTemperature({ start, end, progress = () => {} }) {
  const type = typeOf(TYPE_ID);
  const pick = pickDataYears(TYPE_ID, start, end);
  const range = rangeInfo(TYPE_ID, { start, end }, pick);
  const s0 = pick.effStart;
  const s1 = pick.effEnd;
  const span = [];
  for (let y = s0; y <= s1; y++) span.push(y);
  const lstYears = span.filter((y) => y >= 2000);
  const single = s0 === s1;

  // --- 1) NASA POWER ---
  progress(0.03, 'NASA POWER aylık sıcaklık serisi alınıyor…');
  const power = await getPowerT2M();
  const powerSeries = [];
  for (let y = s0; y <= s1; y++) {
    const py = power && power.years ? power.years[y] : null;
    if (!py) continue;
    powerSeries.push({ year: y, value: py.annual, july: py.july, complete: py.complete, monthCount: py.monthCount });
  }
  if (powerSeries.length < 2) throw new Error('NASA POWER verisi alınamadı; internet bağlantısını kontrol edip tekrar deneyin.');

  // --- 2) Karoları önceden indir ---
  const reqs = [
    ...tileRequestsForYears(TYPE_ID, span, 6).filter((r) => r.key === 'merra'),
    ...lstYears.map((y) => {
      const g = getGrid(6);
      return g.tiles.map((t) => ({ key: 'lst', time: `${y}-07-01`, z: 6, x: t.tx, y: t.ty }));
    }).flat(),
  ];
  progress(0.06, `Uydu karoları hazırlanıyor (${reqs.length} karo)…`);
  await prefetchWithProgress(reqs, { concurrency: 6, onProgress: (p) => progress(0.06 + 0.6 * p, 'Uydu karoları indiriliyor / önbellekten okunuyor…'), to: 1 });

  // --- 3) MERRA-2 Temmuz ve MODIS LST Temmuz örneklemesi ---
  const merraVals = new Map();
  const lstVals = new Map();
  const merraSeries = [];
  const lstSeries = [];
  const totalSteps = span.length + lstYears.length;
  let step = 0;
  for (const y of span) {
    const r = await continuousValues('merra', y, 6);
    merraVals.set(y, r.values);
    const st = meanStats(r.values);
    merraSeries.push({ year: y, value: geom.round(st.mean, 2), validPct: geom.round(100 * r.valid / r.grid.count, 1) });
    step++;
    progress(0.66 + 0.22 * (step / totalSteps), `MERRA-2 Temmuz ${y} işleniyor…`);
  }
  for (const y of lstYears) {
    const r = await continuousValues('lst', y, 6);
    lstVals.set(y, r.values);
    const st = meanStats(r.values);
    lstSeries.push({ year: y, value: geom.round(st.mean, 2), validPct: geom.round(100 * r.valid / r.grid.count, 1) });
    step++;
    progress(0.66 + 0.22 * (step / totalSteps), `MODIS arazi yüzeyi sıcaklığı ${y} işleniyor…`);
  }
  progress(0.9, 'Değişim haritaları ve istatistikler hesaplanıyor…');

  // --- 4) Birincil seri istatistikleri ---
  const pts = powerSeries.map((p) => ({ x: p.year, y: p.value }));
  const trend = trendObj(pts);
  const first = powerSeries[0];
  const last = powerSeries[powerSeries.length - 1];
  const delta = last.value - first.value;
  const pctChange = first.value !== 0 ? (100 * delta) / Math.abs(first.value) : null;
  const primary = {
    key: 'power_t2m',
    title: 'Yıllık ortalama 2 m hava sıcaklığı',
    unit: '°C',
    description: 'Muş il merkezi (41,9085° D, 39,0106° K) için NASA POWER aylık T2M verisinden hesaplanan 12 aylık ortalama.',
    method: 'NASA POWER (MERRA-2) aylık ortalama 2 m sıcaklık; yıllık değer 12 aylık ortalamadır. Eğilim: Theil–Sen eğimi ve Mann–Kendall testi (bağlantı ve süreklilik düzeltmeli normal yaklaşımı).',
    series: powerSeries,
    start: { year: first.year, value: first.value },
    end: { year: last.year, value: last.value },
    delta: geom.round(delta, 2),
    pctChange: geom.round(pctChange, 1),
    trend,
  };

  // --- 5) Doğrulama: POWER Temmuz vs MERRA-2 karo Temmuz ---
  const valA = [];
  const valB = [];
  for (const m of merraSeries) {
    const p = powerSeries.find((q) => q.year === m.year && q.july !== null && q.july !== undefined);
    if (p) {
      valA.push(p.july);
      valB.push(m.value);
    }
  }
  const validation = valA.length >= 2 ? {
    n: valA.length,
    powerJulyMean: geom.round(geom.mean(valA), 2),
    merraTileJulyMean: geom.round(geom.mean(valB), 2),
    bias: geom.round(geom.mean(valB) - geom.mean(valA), 2),
    mae: geom.round(geom.mean(valA.map((v, i) => Math.abs(valB[i] - v))), 2),
    r: geom.round(pearson(valA, valB), 3),
    note: 'POWER Temmuz ortalaması ile GIBS MERRA-2 Temmuz karo ortalamasının karşılaştırması (aynı yeniden analiz ürünü; renk haritası yuvarlaması ve uzamsal ortalamadaki farklar beklenir).',
  } : null;

  // --- 6) Değişim haritaları ---
  let overlay = null;
  if (!single && merraVals.has(s0) && merraVals.has(s1)) {
    const g6 = getGrid(6);
    const ch = changeOverlay(g6, merraVals.get(s0), merraVals.get(s1), 4, { neg: [59, 130, 246], pos: [239, 68, 68] });
    overlay = overlayMeta(g6, {
      title: `Temmuz ortalama sıcaklık değişimi: ${s0} → ${s1} (MERRA-2)`,
      description: 'Her piksel için bitiş yılı Temmuz ortalama 2 m sıcaklığından başlangıç yılı değeri çıkarılmıştır. Mavi: serinleme, kırmızı: ısınma.',
      legend: { type: 'diverging', unit: '°C', scale: 4, negColor: '#3b82f6', posColor: '#ef4444', negLabel: '−4 °C (serinleme)', posLabel: '+4 °C (ısınma)' },
      stats: ch.stats,
      note: 'MERRA-2 ızgarası ≈ 50 km olduğundan harita il genelindeki bölgesel deseni gösterir; ilçe ölçeğinde ayrıntı beklenmemelidir.',
    });
    overlay.dataUrl = ch.dataUrl;
    overlay.sourceKey = 'merra';
    // MODIS LST değişim haritası (2000 → bitiş)
    const lstStart = lstYears[0];
    let lstChange = null;
    if (!single && lstYears.length >= 2 && lstStart < s1 && lstVals.has(lstStart) && lstVals.has(s1)) {
      const chL = changeOverlay(g6, lstVals.get(lstStart), lstVals.get(s1), 6, { neg: [56, 189, 248], pos: [251, 113, 133] });
      lstChange = {
        dataUrl: chL.dataUrl,
        ...overlayMeta(g6, {
          title: `Temmuz gündüz arazi yüzeyi sıcaklığı değişimi: ${lstStart} → ${s1} (MODIS LST)`,
          description: 'MODIS Terra MOD11C3 Temmuz gündüz arazi yüzeyi sıcaklığı (LST) farkı. Mavi: serinleme, pembe/kırmızı: ısınma.',
          legend: { type: 'diverging', unit: '°C', scale: 6, negColor: '#38bdf8', posColor: '#fb7185', negLabel: '−6 °C', posLabel: '+6 °C' },
          stats: chL.stats,
          note: 'LST, toprak/yüzey sıcaklığıdır; 2 m hava sıcaklığından farklıdır ve bulut örtüsüne duyarlıdır.',
        }),
        sourceKey: 'lst',
      };
    }
    overlay.changes = lstChange ? [lstChange] : [];
  }

  // --- 7) Karşılaştırma değerleri ---
  const merraStart = merraSeries[0];
  const merraEnd = merraSeries[merraSeries.length - 1];
  const lstStartP = lstSeries[0];
  const lstEndP = lstSeries[lstSeries.length - 1];
  const merraDelta = merraStart && merraEnd ? merraEnd.value - merraStart.value : null;
  const lstDelta = lstStartP && lstEndP ? lstEndP.value - lstStartP.value : null;
  const trendLine =
    trend.n >= 3
      ? `Sen eğimi ${fSigned(trend.perDecade, 2)} °C/on yıl · Mann–Kendall p = ${fNum(trend.pValue, 3)} (${trend.significant ? 'istatistiksel olarak anlamlı' : 'istatistiksel olarak anlamlı değil'})`
      : 'Eğilim için en az 3 yıl gerekir';

  // --- 8) Özet kartları ---
  const summary = [
    {
      label: `${last.year} yıllık ortalama sıcaklık`,
      value: fNum(last.value, 2),
      unit: '°C',
      delta: single ? null : { text: deltaText(delta, 2, '°C'), tone: delta > 0 ? 'warm' : delta < 0 ? 'cool' : 'neutral' },
      sub: single ? 'Tek yıl seçildi' : `${first.year}: ${fNum(first.value, 2)} °C → ${last.year}: ${fNum(last.value, 2)} °C`,
    },
    {
      label: 'Eğilim (Theil–Sen)',
      value: trend.n >= 2 ? fSigned(trend.perDecade, 2) : '—',
      unit: '°C / 10 yıl',
      delta: trend.n >= 4 ? { text: `MK p = ${fNum(trend.pValue, 3)}`, tone: trend.significant ? 'warn' : 'neutral' } : null,
      sub: trend.n >= 2 ? `${trend.significant ? 'Anlamlı eğilim (α = 0,05)' : 'İstatistiksel olarak anlamlı değil (α = 0,05)'} · ${trend.n} yıl` : 'Yetersiz veri',
    },
    {
      label: `Temmuz ort. (MERRA-2, ${merraEnd ? merraEnd.year : '—'})`,
      value: merraEnd ? fNum(merraEnd.value, 2) : '—',
      unit: '°C',
      delta: merraDelta !== null && !single ? { text: deltaText(merraDelta, 2, '°C'), tone: merraDelta > 0 ? 'warm' : merraDelta < 0 ? 'cool' : 'neutral' } : null,
      sub: merraStart && !single ? `${merraStart.year}: ${fNum(merraStart.value, 2)} °C · GIBS karo ortalaması` : 'GIBS karo ortalaması',
    },
    lstEndP
      ? {
          label: `Temmuz LST (MODIS, ${lstEndP.year})`,
          value: fNum(lstEndP.value, 2),
          unit: '°C',
          delta: lstDelta !== null && !single ? { text: deltaText(lstDelta, 2, '°C'), tone: lstDelta > 0 ? 'warm' : lstDelta < 0 ? 'cool' : 'neutral' } : null,
          sub: lstStartP && !single ? `${lstStartP.year}: ${fNum(lstStartP.value, 2)} °C · gündüz arazi yüzeyi` : 'Gündüz arazi yüzeyi sıcaklığı',
        }
      : {
          label: 'Temmuz LST (MODIS)',
          value: '—',
          unit: '',
          delta: null,
          sub: 'MODIS LST 2000’den itibaren mevcut',
        },
  ];

  // --- 9) Bulgular ---
  const findings = [];
  if (single) {
    findings.push({ text: `${last.year} yılı için yıllık ortalama 2 m hava sıcaklığı ${fNum(last.value, 2)} °C, Temmuz ortalaması ${fNum(last.july, 2)} °C’dir. Tek yıl seçildiği için değişim ve eğilim analizi yapılmadı.`, tone: 'neutral' });
  } else {
    findings.push({
      text: `${first.year}–${last.year} döneminde yıllık ortalama 2 m hava sıcaklığı ${fNum(first.value, 2)} °C’den ${fNum(last.value, 2)} °C’ye ${delta >= 0 ? 'yükseldi' : 'düştü'} (${deltaText(delta, 2, '°C')}${pctChange !== null ? `; ${fSigned(pctChange, 1)}%` : ''}).`,
      tone: delta > 0 ? 'warm' : 'cool',
    });
    findings.push({
      text: `Theil–Sen eğimi ${fSigned(trend.perDecade, 2)} °C/on yıldır; Mann–Kendall testi (n = ${trend.n}) p = ${fNum(trend.pValue, 3)} değeriyle eğilimin ${trend.significant ? 'istatistiksel olarak anlamlı olduğunu (α = 0,05)' : 'istatistiksel olarak anlamlı olmadığını (α = 0,05)'} gösterir.`,
      tone: 'neutral',
    });
    const yMin = powerSeries.reduce((a, b) => (b.value < a.value ? b : a));
    const yMax = powerSeries.reduce((a, b) => (b.value > a.value ? b : a));
    findings.push({ text: `Dönemin en soğuk yılı ${yMin.year} (${fNum(yMin.value, 2)} °C), en sıcak yılı ${yMax.year} (${fNum(yMax.value, 2)} °C) olarak hesaplandı.`, tone: 'neutral' });
    if (merraStart && merraEnd) {
      findings.push({
        text: `Uydu tabanlı MERRA-2 Temmuz ortalama sıcaklığı ${merraStart.year}’de ${fNum(merraStart.value, 2)} °C, ${merraEnd.year}’de ${fNum(merraEnd.value, 2)} °C’dir (${deltaText(merraDelta, 2, '°C')}). Değişim haritasında il alanının %${fNum(overlay.stats.warmingPct, 1)}’i ısınma, %${fNum(overlay.stats.coolingPct, 1)}’i serinleme göstermektedir (ortalama fark ${deltaText(overlay.stats.meanDiff, 2, '°C')}).`,
        tone: merraDelta > 0 ? 'warm' : 'cool',
      });
    }
    if (lstStartP && lstEndP && lstStartP.year < lstEndP.year) {
      findings.push({
        text: `MODIS gündüz arazi yüzeyi sıcaklığı Temmuz ortalaması ${lstStartP.year}’de ${fNum(lstStartP.value, 2)} °C iken ${lstEndP.year}’de ${fNum(lstEndP.value, 2)} °C olmuştur (${deltaText(lstDelta, 2, '°C')}). Yüzey sıcaklığı, nem ve bulutluluktan güçlü biçimde etkilendiği için 2 m hava sıcaklığından ayrı değerlendirilmelidir.`,
        tone: lstDelta > 0 ? 'warm' : 'cool',
      });
    }
    if (validation) {
      findings.push({
        text: `Yöntem doğrulaması: POWER Temmuz ortalaması (${fNum(validation.powerJulyMean, 2)} °C) ile GIBS MERRA-2 karo ortalaması (${fNum(validation.merraTileJulyMean, 2)} °C) arasındaki ortalama fark ${deltaText(validation.bias, 2, '°C')}, korelasyon r = ${fNum(validation.r, 3)} (n = ${validation.n}).`,
        tone: 'neutral',
      });
    }
  }
  const incompleteYears = powerSeries.filter((p) => !p.complete).map((p) => p.year);
  if (incompleteYears.length) {
    findings.push({ text: `${compactYears(incompleteYears)} yılı için NASA POWER verisi yılın tamamını kapsamıyor (12 aydan az); yıllık ortalama mevcut aylar üzerinden hesaplandı.`, tone: 'warn' });
  }

  // --- 10) Uyarılar ---
  const caveats = [
    'NASA POWER / MERRA-2 yeniden analiz ürünü ≈ 50 km ızgara çözünürlüğündedir; sonuçlar Muş ili geneli için bölgesel ortalamayı temsil eder, ilçe veya vadi ölçeğindeki yerel farkları çözmez.',
    'GIBS katmanlarından elde edilen değerler, resmî renk haritaları (colormap) üzerinden karolardan türetilmiş yaklaşık değerlerdir; ham bilimsel veri dosyalarındaki (HDF/NetCDF) tam duyarlılığa sahip değildir. Renk basamakları (MERRA-2’de 1 °C, LST’de 0,6 °C) yuvarlama etkisi yaratır.',
    'MODIS LST gündüz arazi yüzeyi (toprak/örtü) sıcaklığıdır; 2 m hava sıcaklığı ile aynı büyüklük değildir ve doğrudan karşılaştırılmamalıdır.',
    'Mann–Kendall testi burada normal dağılım yaklaşımıyla hesaplanmıştır; küçük örneklemlerde (n < 10) sonuçlar temkinli yorumlanmalıdır.',
    'Temmuz ayı seçilmesi, Türkiye’de yaz kuraklığının ve sıcak hava dalgalarının en belirgin olduğu dönemdir; diğer mevsimlerde farklı eğilimler görülebilir.',
  ];

  // --- 11) Grafikler ---
  const charts = [
    {
      id: 'temp-annual',
      kind: 'line',
      title: 'Yıllık ortalama 2 m hava sıcaklığı',
      subtitle: 'NASA POWER (MERRA-2) · Muş il merkezi konumu',
      unit: '°C',
      yDecimals: 1,
      series: [{ name: 'Yıllık ortalama', color: '#fb7185', points: powerSeries.map((p) => ({ x: p.year, y: p.value, note: p.complete ? undefined : 'Kısmi yıl' })) }],
      trend: trend.n >= 3 ? { slope: trend.linSlope, intercept: trend.linIntercept, color: '#fbbf24', label: 'Doğrusal eğilim' } : null,
      markers: [
        { x: first.year, y: first.value, label: `${first.year}`, color: '#38bdf8' },
        { x: last.year, y: last.value, label: `${last.year}`, color: '#fb7185' },
      ],
    },
    {
      id: 'temp-july',
      kind: 'line',
      title: 'Temmuz ortalama sıcaklıkları',
      subtitle: 'MERRA-2 ve MODIS LST: GIBS karolarından; POWER: API aylık Temmuz değeri',
      unit: '°C',
      yDecimals: 1,
      series: [
        { name: 'MERRA-2 Temmuz (karo)', color: '#f59e0b', points: merraSeries.map((p) => ({ x: p.year, y: p.value })) },
        { name: 'MODIS LST Temmuz (karo)', color: '#fb7185', points: lstSeries.map((p) => ({ x: p.year, y: p.value })) },
        { name: 'POWER Temmuz ort.', color: '#38bdf8', dashed: true, points: powerSeries.filter((p) => p.july !== null && p.july !== undefined).map((p) => ({ x: p.year, y: p.july })) },
      ],
    },
  ];

  // --- 12) Tablolar ---
  const baseVal = first.value;
  const tables = [
    {
      id: 'temp-annual-table',
      title: 'Yıllık ortalama sıcaklık serisi (NASA POWER)',
      columns: [
        { label: 'Yıl', align: 'left' },
        { label: 'Yıllık ort. (°C)', align: 'right' },
        { label: 'Temmuz ort. (°C)', align: 'right' },
        { label: `${first.year}’e göre fark (°C)`, align: 'right' },
        { label: 'Not', align: 'left' },
      ],
      rows: powerSeries.map((p) => [
        String(p.year),
        fNum(p.value, 2),
        p.july !== null && p.july !== undefined ? fNum(p.july, 2) : '—',
        p.year === first.year ? '—' : fSigned(p.value - baseVal, 2),
        p.complete ? '' : `Kısmi yıl (${p.monthCount} ay)`,
      ]),
      note: 'Yıllık ortalama, aylık ortalama T2M değerlerinin aritmetik ortalamasıdır.',
    },
    {
      id: 'temp-july-table',
      title: 'Temmuz sıcaklıkları: uydu karoları ve POWER',
      columns: [
        { label: 'Yıl', align: 'left' },
        { label: 'MERRA-2 Temmuz (°C)', align: 'right' },
        { label: 'MODIS LST Temmuz (°C)', align: 'right' },
        { label: 'POWER Temmuz (°C)', align: 'right' },
      ],
      rows: span.map((y) => {
        const m = merraSeries.find((p) => p.year === y);
        const l = lstSeries.find((p) => p.year === y);
        const p = powerSeries.find((q) => q.year === y);
        return [String(y), m ? fNum(m.value, 2) : '—', l ? fNum(l.value, 2) : '—', p && p.july != null ? fNum(p.july, 2) : '—'];
      }),
      note: 'MERRA-2 ve MODIS LST değerleri, Muş sınırı içindeki piksellerin renk haritasından okunan ortalamalarıdır.',
    },
  ];

  const sources = [
    describeSource('merra', 'Temmuz ortalama 2 m hava sıcaklığı haritası, serisi ve değişim haritası (1984+)'),
    describeSource('lst', 'Temmuz gündüz arazi yüzeyi sıcaklığı haritası, serisi ve değişim haritası (2000+)'),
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
      power: power ? { source: power.source, fromCache: power.fromCache, stale: power.stale, fetchedAt: power.fetchedAt, lon: power.lon, lat: power.lat, warning: power.warning || null } : null,
      merraSeries,
      lstSeries,
      validation,
      areaNote: AREA_NOTE,
    },
  };
}

module.exports = { analyzeTemperature };
