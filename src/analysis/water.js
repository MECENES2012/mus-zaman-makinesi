'use strict';
/**
 * Su kaynakları analizi
 *  - 2016+ : OPERA Dinamik Yüzey Suyu (HLS) — her yıl için yaz döneminin (15 Haz–28 Eyl)
 *            en yüksek açık gözlem kapsamına sahip tarihi seçilir (src/opera.js).
 *  - 2000–2015: MODIS kara/su maskesi (statik) referans olarak raporlanır.
 *  - Değişim haritası: başlangıç → bitiş yılı su / su değil durumu (piksel bazlı).
 */
const geom = require('../geomath');
const {
  typeOf, pickDataYears, rangeInfo, compactYears, classValues, continuousValues, tileRequestsForYears,
  prefetchWithProgress, renderOverlay, overlayMeta, fNum, fSigned, fDeltaPp, deltaText, describeSource, AREA_NOTE,
} = require('./common');
const { getGrid } = require('../raster');
const { timeForSource } = require('../gibs');
const { getColormap } = require('../colormaps');
const { getOperaDates } = require('../opera');

const TYPE_ID = 'su';

function trDate(iso) {
  if (!iso || iso === 'default') return 'statik';
  return `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(0, 4)}`;
}

/** OPERA sınıf kodları (isimden) */
function operaCodeMap() {
  const lut = getColormap('OPERA_Dynamic_Surface_Water_Extent');
  const find = (cls) => {
    const e = lut.entries.find((x) => x.cls === cls);
    return e ? e.code : -1;
  };
  return { notWater: find('Not Water'), open: find('Open Water'), partial: find('Partial Surface Water'), snow: find('Snow/Ice'), cloud: find('Cloud') };
}

function operaStats(grid, codes, cm) {
  let openA = 0, partialA = 0, notWaterA = 0, snowA = 0, cloudA = 0;
  for (let i = 0; i < grid.count; i++) {
    const c = codes[i];
    if (c < 0) continue;
    const a = grid.area[i];
    if (c === cm.open) openA += a;
    else if (c === cm.partial) partialA += a;
    else if (c === cm.notWater) notWaterA += a;
    else if (c === cm.snow) snowA += a;
    else if (c === cm.cloud) cloudA += a;
  }
  const total = grid.areaKm2;
  const waterA = openA + partialA;
  const observedA = waterA + notWaterA + snowA;
  return {
    openKm2: openA,
    partialKm2: partialA,
    waterKm2: waterA,
    notWaterKm2: notWaterA,
    snowKm2: snowA,
    cloudKm2: cloudA,
    observedKm2: observedA,
    coveragePct: (100 * observedA) / total,
    cloudPct: (100 * cloudA) / total,
    waterSharePct: observedA > 0 ? (100 * waterA) / observedA : NaN, // gözlenen (bulutsuz) alana göre su payı
    provincePct: (100 * waterA) / total,
  };
}

function waterState(c, cm) {
  if (c < 0) return -1;
  if (c === cm.open || c === cm.partial) return 1;
  if (c === cm.notWater || c === cm.snow) return 0;
  return -1;
}

async function analyzeWater({ start, end, progress = () => {} }) {
  const type = typeOf(TYPE_ID);

  // 0) OPERA gözlem tarihleri (önbellekli tarama)
  progress(0.015, 'OPERA yaz dönemi gözlem tarihleri denetleniyor…');
  let operaDates = null;
  try {
    operaDates = await getOperaDates({
      onProgress: (d, t, y) => progress(0.015 + 0.1 * (d / Math.max(1, t)), `OPERA uygun gözlem tarihleri taranıyor (${y})…`),
    });
  } catch (e) {
    operaDates = null;
  }

  const pick = pickDataYears(TYPE_ID, start, end);
  const range = rangeInfo(TYPE_ID, { start, end }, pick);
  const years = pick.years;
  const s0 = pick.effStart;
  const s1 = pick.effEnd;
  const single = s0 === s1;
  const g8 = getGrid(8);

  // 1) Karoları indir
  const reqs = tileRequestsForYears(TYPE_ID, years);
  for (const t of g8.tiles) reqs.push({ key: 'watermask', time: 'default', z: 8, x: t.tx, y: t.ty });
  progress(0.13, `Su verisi karoları hazırlanıyor (${years.length} yıl)…`);
  await prefetchWithProgress(reqs, {
    concurrency: 6,
    onProgress: (p) => progress(0.13 + 0.48 * p, 'Uydu karoları indiriliyor / önbellekten okunuyor…'),
  });

  // 2) Yıllık OPERA istatistikleri
  const cm = operaCodeMap();
  const perYear = new Map();
  const series = [];
  for (let i = 0; i < years.length; i++) {
    const y = years[i];
    const r = await classValues('opera', y, 8);
    const st = operaStats(r.grid, r.codes, cm);
    const time = timeForSource('opera', y);
    const rec = {
      year: y,
      date: time,
      value: geom.round(st.waterKm2, 1),
      openKm2: geom.round(st.openKm2, 1),
      partialKm2: geom.round(st.partialKm2, 1),
      observedKm2: geom.round(st.observedKm2, 1),
      coveragePct: geom.round(st.coveragePct, 1),
      cloudPct: geom.round(st.cloudPct, 1),
      waterSharePct: geom.round(st.waterSharePct, 2),
      provincePct: geom.round(st.provincePct, 2),
      snowKm2: geom.round(st.snowKm2, 1),
    };
    perYear.set(y, { ...st, codes: r.codes, rec });
    series.push(rec);
    progress(0.63 + 0.22 * ((i + 1) / years.length), `${y} OPERA su sınıfları işleniyor (${i + 1}/${years.length})…`);
  }

  // 3) Statik MODIS su maskesi (referans)
  progress(0.87, 'MODIS kara/su maskesi (statik referans) işleniyor…');
  const wm = await classValues('watermask', 2010, 8);
  const wmLut = getColormap('MODIS_Land_Water_Mask');
  const waterEntry = wmLut.entries.find((e) => e.cls === 'Water');
  let wmWaterA = 0;
  if (waterEntry) {
    for (let i = 0; i < wm.grid.count; i++) if (wm.codes[i] === waterEntry.code) wmWaterA += wm.grid.area[i];
  }
  const watermaskStats = {
    waterKm2: geom.round(wmWaterA, 1),
    pct: geom.round((100 * wmWaterA) / wm.grid.areaKm2, 2),
  };

  const first = series[0];
  const last = series[series.length - 1];
  const delta = last.value - first.value;
  const pctChange = first.value !== 0 ? (100 * delta) / Math.abs(first.value) : null;
  const shareDelta = last.waterSharePct - first.waterSharePct;
  const peak = series.reduce((a, b) => (b.value > a.value ? b : a));
  const trough = series.reduce((a, b) => (b.value < a.value ? b : a));

  // 4) Değişim haritası
  let overlay = null;
  let change = null;
  if (!single && perYear.has(s0) && perYear.has(s1)) {
    progress(0.92, 'Su yüzeyi değişim haritası hesaplanıyor…');
    const A = perYear.get(s0).codes;
    const B = perYear.get(s1).codes;
    let gained = 0, lost = 0, stable = 0, both = 0, comparedArea = 0, dryBoth = 0;
    const img = renderOverlay(g8, (i) => {
      const a = waterState(A[i], cm);
      const b = waterState(B[i], cm);
      if (a < 0 || b < 0) return null;
      both++;
      const ar = g8.area[i];
      comparedArea += ar;
      if (a === 0 && b === 1) { gained += ar; return [56, 189, 248, 235]; }
      if (a === 1 && b === 0) { lost += ar; return [245, 158, 11, 235]; }
      if (a === 1 && b === 1) { stable += ar; return [2, 132, 199, 190]; }
      dryBoth += ar;
      return null;
    });
    change = {
      gainedKm2: geom.round(gained, 1),
      lostKm2: geom.round(lost, 1),
      netKm2: geom.round(gained - lost, 1),
      stableWaterKm2: geom.round(stable, 1),
      // Su durumu her iki yılda geçerli olan pikseller üzerinden başlangıç/bitiş su alanı
      waterStartKm2: geom.round(stable + lost, 1),
      waterEndKm2: geom.round(stable + gained, 1),
      comparedKm2: geom.round(comparedArea, 1),
      comparedPct: geom.round((100 * comparedArea) / g8.areaKm2, 1),
      validPixels: both,
    };
    overlay = {
      dataUrl: img.dataUrl,
      ...overlayMeta(g8, {
        title: `Yüzey suyu değişimi: ${s0} → ${s1} (OPERA)`,
        description: 'Her iki yılda da açık (bulutsuz) gözlenen pikseller karşılaştırılmıştır. Açık mavi: su yüzeyine dönüşen alanlar; turuncu: su yüzeyi iken kuruyan/kapanan alanlar; koyu mavi: her iki yılda da su.',
        legend: {
          type: 'classes',
          items: [
            { label: `Yeni su yüzeyi (${s0} su değil → ${s1} su)`, color: '#38bdf8' },
            { label: `Kaybolan su yüzeyi (${s0} su → ${s1} su değil)`, color: '#f59e0b' },
            { label: 'Her iki yılda da su', color: '#0284c7' },
          ],
        },
        stats: change,
        note: `Gözlem tarihleri: ${s0} → ${trDate(timeForSource('opera', s0))}, ${s1} → ${trDate(timeForSource('opera', s1))}. Farklı tarihler (mevsimsel su seviyesi) ve bulutlu piksellerin dışlanması sonucu etkileyebilir.`,
      }),
    };
  }

  // 5) Birincil
  const primary = {
    key: 'opera_water',
    title: 'Yaz dönemi yüzey suyu alanı (OPERA)',
    unit: 'km²',
    description: 'Muş il sınırı içinde, yılın en yüksek açık gözlem kapsamına sahip yaz tarihinde OPERA dinamik yüzey suyu sınıflarından (Açık su + Kısmi yüzey suyu) hesaplanan su alanı.',
    method: 'OPERA L3 DSWE (HLS) günlük ürünü; 15 Haziran–28 Eylül arasında 5 günlük aralıkla 22 aday tarih z6 karosuyla taranır, açık gözlem kapsamı en yüksek tarih seçilir. Su alanı z8 ızgarasında (≈ 0,475 km/piksel) alan ağırlıklı hesaplanır; bulut ve kar/buz sınıfları su alanına dahil edilmez.',
    series: series.map(({ openKm2, partialKm2, ...rest }) => rest),
    start: { year: first.year, value: first.value, date: first.date },
    end: { year: last.year, value: last.value, date: last.date },
    delta: geom.round(delta, 1),
    pctChange: geom.round(pctChange, 1),
    trend: null,
  };

  // 6) Özet kartları
  const summary = [
    {
      label: `${s1} su yüzeyi alanı`,
      value: fNum(last.value, 1),
      unit: 'km²',
      delta: single ? null : { text: `${deltaText(delta, 1)} km²`, tone: delta > 0 ? 'cool' : delta < 0 ? 'warm' : 'neutral' },
      sub: single ? `Gözlem: ${trDate(last.date)} · il alanının %${fNum(last.provincePct, 2)}’i` : `${s0}: ${fNum(first.value, 1)} km² → ${s1}: ${fNum(last.value, 1)} km² · il alanının %${fNum(last.provincePct, 2)}’i`,
    },
    {
      label: `Su payı (gözlenen alan) · ${s1}`,
      value: fNum(last.waterSharePct, 2),
      unit: '%',
      delta: single ? null : { text: fDeltaPp(shareDelta, 2), tone: shareDelta > 0 ? 'cool' : shareDelta < 0 ? 'warm' : 'neutral' },
      sub: single ? 'Bulutsuz gözlenen alana göre' : `${s0}: %${fNum(first.waterSharePct, 2)} → ${s1}: %${fNum(last.waterSharePct, 2)}`,
    },
    {
      label: `Gözlem kapsamı · ${s1}`,
      value: fNum(last.coveragePct, 1),
      unit: '%',
      delta: single ? null : { text: fDeltaPp(last.coveragePct - first.coveragePct, 1), tone: 'neutral' },
      sub: `Gözlem tarihi ${trDate(last.date)} · bulut %${fNum(last.cloudPct, 1)}${last.coveragePct < 85 ? ' · kısmi kapsama' : ''}`,
    },
    {
      label: 'MODIS su maskesi (statik)',
      value: fNum(watermaskStats.waterKm2, 1),
      unit: 'km²',
      delta: null,
      sub: `İl alanının %${fNum(watermaskStats.pct, 2)}’i · 2000–2015 için sabit referans, farklı ürün`,
    },
  ];

  // 7) Bulgular
  const findings = [];
  if (single) {
    findings.push({
      text: `${s1} yılı için ${trDate(last.date)} tarihli OPERA gözleminde su yüzeyi ${fNum(last.value, 1)} km² (il alanının %${fNum(last.provincePct, 2)}’i; gözlenen alanın %${fNum(last.waterSharePct, 2)}’i) hesaplandı. Açık su ${fNum(last.openKm2, 1)} km², kısmi yüzey suyu ${fNum(last.partialKm2, 1)} km²’dir. Bulut/kısmi kapsama dışındaki gözlem oranı %${fNum(last.coveragePct, 1)}’dir. Tek yıl seçildiği için değişim analizi yapılmadı.`,
      tone: 'neutral',
    });
  } else {
    findings.push({
      text: `${s0} → ${s1} döneminde yaz dönemi su yüzeyi alanı ${fNum(first.value, 1)} km²’den ${fNum(last.value, 1)} km²’ye ${delta >= 0 ? 'yükseldi' : 'azaldı'} (${deltaText(delta, 1)} km²; ${fSigned(pctChange, 1)}%). Gözlenen alana göre su payı %${fNum(first.waterSharePct, 2)} → %${fNum(last.waterSharePct, 2)} (${fDeltaPp(shareDelta, 2)}).`,
      tone: delta > 0 ? 'cool' : delta < 0 ? 'warm' : 'neutral',
    });
    findings.push({
      text: `Gözlem tarihleri farklıdır: ${s0} → ${trDate(first.date)} (kapsam %${fNum(first.coveragePct, 1)}), ${s1} → ${trDate(last.date)} (kapsam %${fNum(last.coveragePct, 1)}). Mevsim içi su seviyesi değişimleri (kar erimesi, sulama sezonu, buharlaşma) yıllar arası farkın bir bölümünü açıklayabilir.`,
      tone: 'neutral',
    });
    findings.push({
      text: `Seride en yüksek su alanı ${peak.year} yılında ${fNum(peak.value, 1)} km² (${trDate(peak.date)}), en düşük ${trough.year} yılında ${fNum(trough.value, 1)} km² (${trDate(trough.date)}) olarak hesaplandı.`,
      tone: 'neutral',
    });
    if (change) {
      findings.push({
        text: `Piksel bazlı karşılaştırmada (${s0} → ${s1}, her iki yılda açık gözlenen ${fNum(change.comparedKm2, 0)} km² alan) ${fNum(change.gainedKm2, 1)} km² yeni su yüzeyi oluştu, ${fNum(change.lostKm2, 1)} km² su yüzeyi kayboldu; net değişim ${deltaText(change.netKm2, 1)} km², iki yılda da su olan alan ${fNum(change.stableWaterKm2, 1)} km²’dir.`,
        tone: change.netKm2 > 0 ? 'cool' : change.netKm2 < 0 ? 'warm' : 'neutral',
      });
    }
    if (range.missingYears.length) {
      findings.push({ text: `Seçilen aralıkta ${compactYears(range.missingYears)} yılları için su verisi bulunmamaktadır (2021 ve 2022 yaz döneminde GIBS’te açık OPERA gözlemi yoktur); bu yıllar analize dahil edilmemiştir.`, tone: 'warn' });
    }
    if (range.fallback) {
      findings.push({ text: `Seçilen aralıkta yıla özgü OPERA verisi olmadığından en yakın veri yılı (${s1}) tek yıl olarak incelenmiş, statik MODIS su maskesi referans olarak eklenmiştir.`, tone: 'warn' });
    }
  }
  findings.push({
    text: `Statik MODIS kara/su maskesine göre Muş sınırı içindeki su yüzeyi ${fNum(watermaskStats.waterKm2, 1)} km²’dir (il alanının %${fNum(watermaskStats.pct, 2)}’i). Bu katman yıla özgü değildir ve OPERA’nın dinamik su sınıflarıyla aynı tanıma dayanmaz.`,
    tone: 'neutral',
  });

  // 8) Uyarılar
  const caveats = [
    'OPERA günlük bir üründür; yaz aylarında birçok gün bulutludur ya da ilin yalnızca bir bölümünü kapsar. Analizde 15 Haziran–28 Eylül arasındaki 22 aday tarih taranır ve açık gözlem kapsamı en yüksek tarih seçilir. Yıllar arasında gözlem tarihleri farklıdır (ör. Haziran sonu ile Eylül ortası), bu nedenle sonuçlar "yaz dönemi su seviyesi" olarak yorumlanmalıdır.',
    'Su alanı hesabına "Kısmi yüzey suyu" sınıfı dahil edilmiştir (su + kara karışımı pikseller); yalnızca açık su için tablodaki "Açık su" sütununa bakınız.',
    'GIBS karoları OPERA’nın 30 m’lik ürününün z8’de (≈ 0,475 km/piksel) örneklenmiş hâlidir. İnce akarsu ve küçük göletler bu çözünürlükte tek piksel genişliğinde görünebildiğinden toplam su alanı olduğundan yüksek hesaplanabilir; yıllar arası karşılaştırma mutlak değerden daha güvenilirdir.',
    'Bulut, gölge ve kar/buz sınıfları su alanına dahil edilmez. Kapsama oranı düşük yıllarda (özellikle 2025) sonuç ilin tamamını değil yalnızca açık gözlenen bölümünü temsil eder; bu nedenle gözlenen alana göre normalize edilmiş "su payı" da raporlanmıştır.',
    '2021 ve 2022 yıllarında yaz dönemine ait açık OPERA gözlemi GIBS’te bulunmadığından bu yıllar seride yoktur; eksik yıllar enterpole edilmemiştir. Seride yıllar arası boşluklar bulunduğundan istatistiksel eğilim testi uygulanmamıştır.',
    'MODIS kara/su maskesi (MOD44W) statik bir referanstır; farklı çözünürlük, dönem ve sınıflandırma tanımına sahiptir, OPERA değerleriyle doğrudan karşılaştırılmamalıdır.',
  ];

  // 9) Grafikler
  const charts = [
    {
      id: 'water-area',
      kind: 'line',
      title: 'Yaz dönemi yüzey suyu alanı (OPERA)',
      subtitle: 'Yılın en açık yaz gözleminden hesaplanan su alanı (km²); farklı gözlem tarihleri',
      unit: 'km²',
      yDecimals: 1,
      series: [
        { name: 'Toplam su (açık + kısmi)', color: '#38bdf8', points: series.map((p) => ({ x: p.year, y: p.value })) },
        { name: 'Açık su', color: '#0ea5e9', dashed: true, points: series.map((p) => ({ x: p.year, y: p.openKm2 })) },
      ],
      trend: null,
      markers: !single ? [
        { x: first.year, y: first.value, label: String(first.year), color: '#94a3b8' },
        { x: last.year, y: last.value, label: String(last.year), color: '#38bdf8' },
      ] : [],
    },
    {
      id: 'water-coverage',
      kind: 'bar',
      title: 'Gözlem kapsamı ve bulutluluk',
      subtitle: 'Seçilen gözlem tarihinde il alanının yüzdesi',
      unit: '%',
      yDecimals: 0,
      categories: series.map((p) => String(p.year)),
      series: [
        { name: 'Açık gözlem kapsamı', color: '#38bdf8', values: series.map((p) => p.coveragePct) },
        { name: 'Bulut', color: '#94a3b8', values: series.map((p) => p.cloudPct) },
      ],
    },
  ];
  if (!single) {
    charts.push({
      id: 'water-compare',
      kind: 'bar',
      title: `Su alanı bileşenleri: ${s0} ve ${s1}`,
      subtitle: 'Açık su ve kısmi yüzey suyu (km²)',
      unit: 'km²',
      yDecimals: 1,
      categories: ['Açık su', 'Kısmi yüzey suyu', 'Toplam su'],
      series: [
        { name: String(s0), color: '#94a3b8', values: [first.openKm2, first.partialKm2, first.value] },
        { name: String(s1), color: '#38bdf8', values: [last.openKm2, last.partialKm2, last.value] },
      ],
    });
  }

  // 10) Tablolar
  const tables = [
    {
      id: 'water-series-table',
      title: 'Yıllara göre OPERA yaz dönemi su alanı',
      columns: [
        { label: 'Yıl', align: 'left' },
        { label: 'Gözlem tarihi', align: 'left' },
        { label: 'Gözlenen alan (km²)', align: 'right' },
        { label: 'Kapsam (%)', align: 'right' },
        { label: 'Su alanı (km²)', align: 'right' },
        { label: 'Açık su (km²)', align: 'right' },
        { label: 'Kısmi su (km²)', align: 'right' },
        { label: 'Su payı, gözlenen (%)', align: 'right' },
        { label: 'Bulut (%)', align: 'right' },
      ],
      rows: series.map((p) => [
        String(p.year), trDate(p.date), fNum(p.observedKm2, 1), fNum(p.coveragePct, 1), fNum(p.value, 1),
        fNum(p.openKm2, 1), fNum(p.partialKm2, 1), fNum(p.waterSharePct, 2), fNum(p.cloudPct, 1),
      ]),
      note: 'Su alanı = Açık su + Kısmi yüzey suyu. Su payı, bulut ve veri boşlukları hariç tutulan gözlenen alana göre hesaplanmıştır. Kapsam, il alanının açık gözlenen yüzdesidir.',
    },
  ];
  if (change) {
    tables.push({
      id: 'water-change-table',
      title: `Su yüzeyi değişimi: ${s0} → ${s1}`,
      columns: [
        { label: 'Değişim bileşeni', align: 'left' },
        { label: 'Alan (km²)', align: 'right' },
        { label: 'İl alanına oranı (%)', align: 'right' },
      ],
      rows: [
        [`Yeni su yüzeyi (${s0} su değil → ${s1} su)`, fNum(change.gainedKm2, 1), fNum((100 * change.gainedKm2) / g8.areaKm2, 2)],
        [`Kaybolan su yüzeyi (${s0} su → ${s1} su değil)`, fNum(change.lostKm2, 1), fNum((100 * change.lostKm2) / g8.areaKm2, 2)],
        ['Net değişim', fSigned(change.netKm2, 1), fNum((100 * change.netKm2) / g8.areaKm2, 2)],
        ['Her iki yılda da su', fNum(change.stableWaterKm2, 1), fNum((100 * change.stableWaterKm2) / g8.areaKm2, 2)],
        ['Karşılaştırılan alan (her iki yılda açık)', fNum(change.comparedKm2, 1), fNum(change.comparedPct, 1)],
      ],
      note: `Karşılaştırma yalnızca her iki yılda da bulutsuz/kar müdahalesi olmadan gözlenen pikseller üzerinden yapılmıştır. Gözlem tarihleri: ${trDate(first.date)} ve ${trDate(last.date)}.`,
    });
  }
  tables.push({
    id: 'water-static-table',
    title: 'MODIS kara/su maskesi (statik referans, yıla özgü değil)',
    columns: [
      { label: 'Veri', align: 'left' },
      { label: 'Su alanı (km²)', align: 'right' },
      { label: 'İl alanına oranı (%)', align: 'right' },
    ],
    rows: [['MOD44W kara/su maskesi (GIBS, z8)', fNum(watermaskStats.waterKm2, 1), fNum(watermaskStats.pct, 2)]],
    note: 'Statik maske 2000–2015 yılları için harita katmanı olarak da kullanılır; farklı ürün ve çözünürlük nedeniyle OPERA değerleriyle doğrudan karşılaştırılmamalıdır.',
  });

  // 11) Kaynaklar
  const sources = [
    describeSource('opera', 'Yaz dönemi yüzey suyu alanı, gözlem kapsamı ve değişim haritası (2016+; 2021–2022 hariç)'),
    describeSource('watermask', 'Statik kara/su maskesi referansı (tüm yıllar)'),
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
      watermask: watermaskStats,
      operaScan: operaDates ? { scannedAt: operaDates.scannedAt, fromCache: operaDates.fromCache } : null,
      observedNote: 'Gözlenen alan = su + su değil + kar/buz sınıfları (bulut hariç).',
      areaNote: AREA_NOTE,
    },
  };
}

module.exports = { analyzeWater };
