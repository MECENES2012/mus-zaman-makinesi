'use strict';
/**
 * Doğal renk (RGB) görüntü analizi
 *  - 2000+ : MODIS Terra günlük doğal renk (15 Temmuz)
 *  - 1984–1999: Landsat WELD yıllık doğal renk kompozitleri (mevcut yıllar)
 *  - Göstergeler: açık gökyüzü oranı (bulut/beyaz örtü hariç), ortalama parlaklık,
 *    fazla yeşil indeksi (ExG = G − 0,5R − 0,5B), piksel bazlı yeşillik değişim haritası.
 *  - Bulut tespiti sezgisel bir parlaklık+renksizlik kuralıdır; sonuçlar yaklaşıktır.
 */
const geom = require('../geomath');
const {
  typeOf, resolveSourceKey, pickDataYears, rangeInfo, compactYears, rgbValues, tileRequestsForYears,
  prefetchWithProgress, renderOverlay, rampColor, overlayMeta, fNum, fSigned, fDeltaPp, deltaText, describeSource, AREA_NOTE,
} = require('./common');
const { getGrid } = require('../raster');

const TYPE_ID = 'diger';
const SOURCE_NAMES = { tc_modis: 'MODIS Doğal Renk (15 Temmuz)', tc_weld: 'Landsat WELD (yıllık kompozit)' };

function statsFrom(grid, px) {
  let n = 0, white = 0, dark = 0, sumL = 0, sumG = 0, sumW = 0;
  for (let i = 0; i < grid.count; i++) {
    const l = px.luminance[i];
    if (Number.isNaN(l)) continue;
    n++;
    sumL += l;
    sumG += px.greenness[i];
    let w = 0;
    if (px.white[i]) { white++; w = 1; }
    if (l < 30) dark++;
    sumW += w * grid.area[i];
  }
  let areaAll = 0;
  for (let i = 0; i < grid.count; i++) areaAll += grid.area[i];
  return {
    n,
    validPct: (100 * n) / grid.count,
    whiteFraction: n ? white / n : NaN,
    darkFraction: n ? dark / n : NaN,
    brightness: n ? sumL / n : NaN,
    greenness: n ? sumG / n : NaN,
  };
}

async function analyzeRgb({ start, end, progress = () => {} }) {
  const type = typeOf(TYPE_ID);
  const pick = pickDataYears(TYPE_ID, start, end);
  const range = rangeInfo(TYPE_ID, { start, end }, pick);
  const years = pick.years;
  const s0 = pick.effStart;
  const s1 = pick.effEnd;
  const single = s0 === s1;
  const keyOf = (y) => resolveSourceKey(TYPE_ID, y);

  progress(0.02, `Doğal renk karoları hazırlanıyor (${years.length} yıl)…`);
  await prefetchWithProgress(tileRequestsForYears(TYPE_ID, years), {
    concurrency: 6,
    onProgress: (p) => progress(0.02 + 0.58 * p, 'Uydu karoları indiriliyor / önbellekten okunuyor…'),
  });

  const perYear = new Map();
  const series = [];
  for (let i = 0; i < years.length; i++) {
    const y = years[i];
    const key = keyOf(y);
    const r = await rgbValues(key, y, 8);
    const st = statsFrom(r.grid, r);
    perYear.set(y, { key, st, px: r });
    series.push({
      year: y,
      source: key,
      sourceLabel: SOURCE_NAMES[key],
      value: geom.round(100 - 100 * st.whiteFraction, 1), // açık gökyüzü oranı (%)
      clearPct: geom.round(100 - 100 * st.whiteFraction, 1),
      whitePct: geom.round(100 * st.whiteFraction, 1),
      brightness: geom.round(st.brightness, 1),
      greenness: geom.round(st.greenness, 2),
      validPct: geom.round(st.validPct, 1),
    });
    progress(0.62 + 0.22 * ((i + 1) / years.length), `${y} doğal renk görüntüsü işleniyor (${i + 1}/${years.length})…`);
  }
  const first = series[0];
  const last = series[series.length - 1];
  const delta = last.value - first.value;
  const mixedSources = first.source !== last.source;
  const peakClear = series.reduce((a, b) => (b.value > a.value ? b : a));
  const lowClear = series.reduce((a, b) => (b.value < a.value ? b : a));

  // Değişim haritası: yeşillik (ExG) farkı; bulutlu pikseller dışlanır
  let overlay = null;
  let change = null;
  if (!single && perYear.has(s0) && perYear.has(s1)) {
    progress(0.88, 'Yeşillik değişim haritası hesaplanıyor…');
    const g8 = getGrid(8);
    const A = perYear.get(s0).px;
    const B = perYear.get(s1).px;
    const scale = 20;
    let both = 0, clearBoth = 0, sumG = 0, areaW = 0, greened = 0, browned = 0, cloudExcluded = 0;
    const img = renderOverlay(g8, (i) => {
      const la = A.luminance[i];
      const lb = B.luminance[i];
      if (Number.isNaN(la) || Number.isNaN(lb)) return null;
      both++;
      if (A.white[i] || B.white[i]) { cloudExcluded++; return null; }
      const d = B.greenness[i] - A.greenness[i];
      clearBoth++;
      const ar = g8.area[i];
      sumG += d * ar;
      areaW += ar;
      if (d >= 5) greened++;
      else if (d <= -5) browned++;
      return rampColor(d, scale, [180, 83, 9], [22, 163, 74]);
    });
    change = {
      meanDiff: geom.round(areaW ? sumG / areaW : NaN, 2),
      greenedPct: geom.round((100 * greened) / Math.max(1, clearBoth), 1),
      brownedPct: geom.round((100 * browned) / Math.max(1, clearBoth), 1),
      clearPixels: clearBoth,
      cloudExcludedPct: geom.round((100 * cloudExcluded) / Math.max(1, both), 1),
      validPixels: both,
      validPct: geom.round((100 * both) / g8.count, 1),
    };
    overlay = {
      dataUrl: img.dataUrl,
      ...overlayMeta(g8, {
        title: `Yeşillik göstergesi değişimi (ExG): ${s0} → ${s1}`,
        description: 'Fazla yeşil indeksi (ExG = G − 0,5R − 0,5B) farkı. Yeşil: bitki örtüsünün yeşillik göstergesinin arttığı, kahverengi: azaldığı alanlar. Her iki görüntüde de bulut/beyaz örtü tespit edilen pikseller dışlanmıştır.',
        legend: { type: 'diverging', unit: 'ExG indeksi', scale, negColor: '#b45309', posColor: '#16a34a', negLabel: '−20 (kahverengileşme)', posLabel: '+20 (yeşillenme)' },
        stats: change,
        note: mixedSources
          ? `Dikkat: ${s0} görüntüsü ${SOURCE_NAMES[A.key || keyOf(s0)]}, ${s1} görüntüsü ${SOURCE_NAMES[B.key || keyOf(s1)]} kaynağındandır. Farklı sensör, çözünürlük, mevsim (yıllık kompozit / Temmuz günü) ve atmosferik düzeltme nedeniyle farkın bir bölümü gerçek değişim değil yöntem farkıdır.`
          : 'Her iki yıl da MODIS 15 Temmuz görüntüsüdür; yine de günlük bulutluluk, gölge ve atmosferik koşullar farkı etkileyebilir.',
      }),
    };
  }

  const primary = {
    key: 'rgb_clear_sky',
    title: 'Açık gökyüzü oranı (bulutsuz görünürlük)',
    unit: '%',
    description: '%100 − bulut/beyaz örtü olarak sınıflandırılan piksel oranı. Görüntüde yüzeyin ne kadarının bulutsuz görülebildiğini gösterir.',
    method: 'Doğal renk (RGB) karoları z8’de ≈ 475 m/piksel örneklenir. Bulut/beyaz örtü kuralı: min(R,G,B) ≥ 180 ve max−min ≤ 32. Yeşillik göstergesi: ExG = G − 0,5R − 0,5B. Açık gökyüzü oranı = 100 × (1 − beyaz piksel oranı).',
    series: series.map(({ sourceLabel, ...rest }) => rest),
    start: { year: s0, value: first.value, source: first.source },
    end: { year: s1, value: last.value, source: last.source },
    delta: geom.round(delta, 1),
    pctChange: first.value !== 0 ? geom.round((100 * delta) / first.value, 1) : null,
    trend: null,
  };

  const summary = [
    {
      label: `${s1} açık gökyüzü oranı`,
      value: fNum(last.value, 1),
      unit: '%',
      delta: single ? null : { text: fDeltaPp(delta, 1), tone: delta > 0 ? 'positive' : delta < 0 ? 'negative' : 'neutral' },
      sub: single ? `${SOURCE_NAMES[last.source]} · bulut/beyaz örtü %${fNum(last.whitePct, 1)}` : `${s0}: %${fNum(first.value, 1)} → ${s1}: %${fNum(last.value, 1)} · bulut/beyaz örtü %${fNum(last.whitePct, 1)}`,
    },
    {
      label: `Yeşillik göstergesi (ExG) · ${s1}`,
      value: fSigned(last.greenness, 2),
      unit: 'indeks',
      delta: single ? null : { text: deltaText(last.greenness - first.greenness, 2), tone: last.greenness > first.greenness ? 'positive' : last.greenness < first.greenness ? 'negative' : 'neutral' },
      sub: single ? 'ExG = G − 0,5R − 0,5B' : `${s0}: ${fSigned(first.greenness, 2)} → ${s1}: ${fSigned(last.greenness, 2)}${mixedSources ? ' · farklı sensör' : ''}`,
    },
    {
      label: `Ortalama parlaklık · ${s1}`,
      value: fNum(last.brightness, 1),
      unit: '/ 255',
      delta: single ? null : { text: deltaText(last.brightness - first.brightness, 1), tone: 'neutral' },
      sub: single ? SOURCE_NAMES[last.source] : `${s0}: ${fNum(first.brightness, 1)} → ${s1}: ${fNum(last.brightness, 1)}`,
    },
    {
      label: `Görüntü kaynağı · ${s1}`,
      value: last.source === 'tc_modis' ? 'MODIS 15 Temmuz' : 'Landsat WELD',
      unit: '',
      delta: null,
      sub: last.source === 'tc_modis' ? 'Günlük görüntü; bulutluluk güne bağlıdır' : 'Yıllık bulutsuz kompozit; günlük bulut etkisi büyük ölçüde giderilmiş',
    },
  ];

  const findings = [];
  if (single) {
    findings.push({
      text: `${s1} yılı ${SOURCE_NAMES[last.source]} görüntüsünde Muş sınırı içi açık gökyüzü oranı %${fNum(last.value, 1)} (bulut/beyaz örtü %${fNum(last.whitePct, 1)}), ortalama parlaklık ${fNum(last.brightness, 1)}/255, yeşillik göstergesi ExG ${fSigned(last.greenness, 2)} olarak hesaplandı. Tek yıl seçildiği için değişim analizi yapılmadı.`,
      tone: 'neutral',
    });
  } else {
    findings.push({
      text: `${s0} → ${s1} döneminde açık gökyüzü oranı %${fNum(first.value, 1)} düzeyinden %${fNum(last.value, 1)} düzeyine ${delta >= 0 ? 'çıktı' : 'düştü'} (${fDeltaPp(delta, 1)}). ${s1} görüntüsünde bulut/beyaz örtü il alanının %${fNum(last.whitePct, 1)}’ini kaplamaktadır.`,
      tone: delta >= 0 ? 'positive' : 'negative',
    });
    if (first.greenness === last.greenness) {
      findings.push({ text: `Ortalama yeşillik göstergesi (ExG) her iki yılda da ${fSigned(last.greenness, 2)} düzeyindedir.`, tone: 'neutral' });
    } else {
      findings.push({
        text: `Ortalama yeşillik göstergesi (ExG) ${fSigned(first.greenness, 2)} değerinden ${fSigned(last.greenness, 2)} değerine ${last.greenness > first.greenness ? 'yükseldi' : 'düştü'} (${deltaText(last.greenness - first.greenness, 2)}).${mixedSources ? ' Başlangıç ve bitiş görüntüleri farklı sensör/kompozit türünden (Landsat WELD yıllık kompozit ↔ MODIS günlük görüntü) geldiği için bu fark sensör, mevsim ve atmosferik düzeltme farklarını da içerir.' : ''}`,
        tone: last.greenness > first.greenness ? 'positive' : 'negative',
      });
    }
    if (change) {
      findings.push({
        text: `Piksel bazlı yeşillik değişim haritasında (bulutlu pikseller hariç) il alanının %${fNum(change.greenedPct, 1)}’inde belirgin yeşillenme (ExG farkı ≥ +5), %${fNum(change.brownedPct, 1)}’inde kahverengileşme (≤ −5) görüldü; alan ağırlıklı ortalama ExG farkı ${deltaText(change.meanDiff, 2)}’dir.`,
        tone: change.meanDiff >= 0 ? 'positive' : 'negative',
      });
    }
    findings.push({
      text: `Dönemin en açık görüntüsü ${peakClear.year} (%${fNum(peakClear.value, 1)} açık gökyüzü), en bulutlusu ${lowClear.year} (%${fNum(lowClear.value, 1)}) yılına aittir.${years.some((y) => keyOf(y) === 'tc_modis') ? ' MODIS görüntüleri tek bir güne (15 Temmuz) ait olduğundan bulutluluk yıldan yıla büyük dalgalanma gösterir; bu fark iklim eğilimi olarak yorumlanmamalıdır.' : ''}`,
      tone: 'neutral',
    });
    if (range.missingYears.length) findings.push({ text: `Seçilen aralıkta ${compactYears(range.missingYears)} yılları için doğal renk görüntüsü yoktur (Landsat WELD yalnızca 1984, 1985, 1988, 1989, 1990, 1998, 1999, 2000 yıllarında mevcuttur); bu yıllar analize dahil edilmemiştir.`, tone: 'warn' });
    if (range.fallback) findings.push({ text: `Seçilen aralıkta yıla özgü doğal renk görüntüsü bulunmadığından en yakın veri yılı (${s1}) tek yıl olarak incelenmiştir.`, tone: 'warn' });
  }

  const caveats = [
    'MODIS doğal renk katmanı 15 Temmuz gününe ait tek bir günlük görüntüdür; bulutluluk ve atmosferik koşullar yıldan yıla değişir. Bu nedenle açık gökyüzü oranı ve ExG serisi iklim eğilimi göstergesi değildir ve istatistiksel eğilim testi uygulanmamıştır.',
    'Landsat WELD doğal renk katmanı yıllık kompozittir (farklı sensör: Landsat 5/7, farklı çözünürlük ve mevsim penceresi). WELD ile MODIS arasındaki farklar gerçek değişim kadar yöntem farkı da içerir; anlamlı değişim analizi için aynı sensör dönemi içindeki yıllar tercih edilmelidir.',
    'Bulut/beyaz örtü tespiti sezgisel bir kuraldır (min RGB ≥ 180 ve max−min ≤ 32); ince bulutları, kar örtüsünü (Temmuz görüntülerinde yüksek zirvelerde görülebilir) ve parlak kireçli/çıplak yüzeyleri ayırt edemez. "Açık gökyüzü oranı" bu nedenle yaklaşık bir göstergedir.',
    'ExG (G − 0,5R − 0,5B) yakın kızılötesi bant kullanmayan bir yeşillik göstergesidir; NDVI’ın yerini tutmaz ve toprak/atmosfer karışımından etkilenir. Gerçek bitki örtüsü değerlendirmesi için NDVI analizine bakınız.',
    'GIBS doğal renk karoları JPEG olarak sıkıştırılmıştır; renk değerleri kaynak yansıma verisinin birebir kopyası değildir.',
    'Değişim haritasında bulut/beyaz örtü tespit edilen pikseller dışlanmıştır; kalan alan ilin tamamını temsil etmeyebilir.',
  ];

  const weldBranch = series.filter((p) => p.source === 'tc_weld');
  const modisBranch = series.filter((p) => p.source === 'tc_modis');
  const branchSeries = (field) => {
    const out = [];
    if (weldBranch.length) out.push({ name: 'Landsat WELD (yıllık kompozit)', color: '#f59e0b', points: weldBranch.map((p) => ({ x: p.year, y: p[field] })) });
    if (modisBranch.length) out.push({ name: 'MODIS (15 Temmuz görüntüsü)', color: '#38bdf8', points: modisBranch.map((p) => ({ x: p.year, y: p[field] })) });
    if (!out.length) out.push({ name: 'Seri', color: '#38bdf8', points: series.map((p) => ({ x: p.year, y: p[field] })) });
    return out;
  };

  const charts = [
    {
      id: 'rgb-clear',
      kind: 'line',
      title: 'Açık gökyüzü oranı (bulutsuz görünürlük)',
      subtitle: 'Görüntüde bulut/beyaz örtü dışındaki alan yüzdesi · WELD yıllık kompozit ve MODIS günlük görüntü',
      unit: '%',
      yDecimals: 0,
      series: branchSeries('clearPct'),
      trend: null,
      markers: !single ? [
        { x: s0, y: first.value, label: String(s0), color: '#94a3b8' },
        { x: s1, y: last.value, label: String(s1), color: '#38bdf8' },
      ] : [],
    },
    {
      id: 'rgb-greenness',
      kind: 'line',
      title: 'Yeşillik göstergesi (ExG)',
      subtitle: 'ExG = G − 0,5R − 0,5B (piksel ortalaması) · MODIS ve WELD farklı sensör/mevsimdir',
      unit: 'ExG',
      yDecimals: 1,
      series: branchSeries('greenness'),
      trend: null,
      markers: [],
    },
  ];
  if (!single) {
    charts.push({
      id: 'rgb-compare',
      kind: 'bar',
      title: `Görüntü göstergeleri: ${s0} ve ${s1}`,
      subtitle: 'Ortalama parlaklık (0–255) ve yeşillik göstergesi (ExG)',
      unit: 'indeks',
      yDecimals: 1,
      categories: ['Ortalama parlaklık', 'ExG yeşillik göstergesi', 'Bulut/beyaz örtü payı (%)'],
      series: [
        { name: String(s0), color: '#94a3b8', values: [first.brightness, first.greenness, first.whitePct] },
        { name: String(s1), color: '#38bdf8', values: [last.brightness, last.greenness, last.whitePct] },
      ],
    });
  }

  const tables = [
    {
      id: 'rgb-series-table',
      title: 'Doğal renk görüntüsü göstergeleri',
      columns: [
        { label: 'Yıl', align: 'left' },
        { label: 'Kaynak', align: 'left' },
        { label: 'Açık gökyüzü (%)', align: 'right' },
        { label: 'Bulut/beyaz örtü (%)', align: 'right' },
        { label: 'Yeşillik (ExG)', align: 'right' },
        { label: 'Ort. parlaklık (0–255)', align: 'right' },
        { label: 'Geçerli piksel (%)', align: 'right' },
        { label: 'Not', align: 'left' },
      ],
      rows: series.map((p) => [String(p.year), SOURCE_NAMES[p.source], fNum(p.clearPct, 1), fNum(p.whitePct, 1), fSigned(p.greenness, 2), fNum(p.brightness, 1), fNum(p.validPct, 1), p.year === s0 ? 'Başlangıç' : p.year === s1 ? 'Bitiş' : '']),
      note: 'Açık gökyüzü oranı = 100 × (1 − bulut/beyaz örtü piksel oranı). WELD satırları yıllık kompozit, MODIS satırları 15 Temmuz günlük görüntüsüdür; iki grup farklı sensör ve mevsim yapısına sahiptir.',
    },
  ];
  if (weldBranch.length && modisBranch.length) {
    const avg = (arr, f) => geom.mean(arr.map((p) => p[f]));
    tables.push({
      id: 'rgb-sensor-table',
      title: 'Kaynak gruplarına göre ortalamalar (karşılaştırılabilirlik notu)',
      columns: [
        { label: 'Kaynak grubu', align: 'left' },
        { label: 'Yıl sayısı', align: 'right' },
        { label: 'Açık gökyüzü ort. (%)', align: 'right' },
        { label: 'Yeşillik ort. (ExG)', align: 'right' },
        { label: 'Parlaklık ort. (0–255)', align: 'right' },
      ],
      rows: [
        ['Landsat WELD — yıllık kompozit', String(weldBranch.length), fNum(avg(weldBranch, 'clearPct'), 1), fSigned(avg(weldBranch, 'greenness'), 2), fNum(avg(weldBranch, 'brightness'), 1)],
        ['MODIS — 15 Temmuz günlük görüntü', String(modisBranch.length), fNum(avg(modisBranch, 'clearPct'), 1), fSigned(avg(modisBranch, 'greenness'), 2), fNum(avg(modisBranch, 'brightness'), 1)],
      ],
      note: 'Bu iki grup farklı sensör, çözünürlük, mevsim ve bulut işleme yöntemine sahiptir; ortalamalar arasındaki farklar arazi değişimine atfedilemez.',
    });
  }
  if (change) {
    tables.push({
      id: 'rgb-change-table',
      title: `Yeşillik göstergesi değişimi: ${s0} → ${s1}`,
      columns: [
        { label: 'Değişim bileşeni', align: 'left' },
        { label: 'Değer', align: 'right' },
      ],
      rows: [
        ['Alan ağırlıklı ortalama ExG farkı', fSigned(change.meanDiff, 2)],
        ['Belirgin yeşillenme (≥ +5) alan payı', `%${fNum(change.greenedPct, 1)}`],
        ['Belirgin kahverengileşme (≤ −5) alan payı', `%${fNum(change.brownedPct, 1)}`],
        ['Bulut nedeniyle dışlanan alan payı', `%${fNum(change.cloudExcludedPct, 1)}`],
        ['Karşılaştırılan geçerli piksel oranı', `%${fNum(change.validPct, 1)}`],
      ],
      note: 'Değişim yalnızca her iki görüntüde de geçerli ve bulutsuz sayılan pikseller üzerinden hesaplanmıştır. Farklı sensör dönemleri arasında karşılaştırma yapıldıysa sonuç yöntem farkı içerir.',
    });
  }

  const usedKeys = [...new Set(series.map((p) => p.source))];
  const sources = usedKeys.map((k) =>
    describeSource(k, k === 'tc_modis' ? 'Günlük doğal renk görüntüsü (15 Temmuz), açık gökyüzü/yeşillik göstergeleri ve değişim haritası (2000+)' : 'Yıllık doğal renk kompoziti; 2000 öncesi yıllar için harita ve göstergeler')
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
      change,
      sensorMeans: weldBranch.length && modisBranch.length
        ? {
            weld: { n: weldBranch.length, clearPct: geom.round(geom.mean(weldBranch.map((p) => p.clearPct)), 1), greenness: geom.round(geom.mean(weldBranch.map((p) => p.greenness)), 2) },
            modis: { n: modisBranch.length, clearPct: geom.round(geom.mean(modisBranch.map((p) => p.clearPct)), 1), greenness: geom.round(geom.mean(modisBranch.map((p) => p.greenness)), 2) },
          }
        : null,
      areaNote: AREA_NOTE,
    },
  };
}

module.exports = { analyzeRgb };
