'use strict';
/**
 * Arazi kullanımı / arazi örtüsü değişimi analizi (MODIS MCD12Q1 — IGBP, yıllık 2001–2024)
 *  - Yıllık sınıf alanları ve payları (alan ağırlıklı, z8)
 *  - Sınıf eğilimleri (Theil–Sen + Mann–Kendall)
 *  - Başlangıç → bitiş yılı sınıf geçişleri ve değişim haritası (piksel bazlı)
 */
const geom = require('../geomath');
const {
  typeOf, pickDataYears, rangeInfo, compactYears, classValues, tileRequestsForYears,
  prefetchWithProgress, renderOverlay, overlayMeta, fNum, fSigned, fDeltaPp, describeSource, AREA_NOTE,
} = require('./common');
const { getGrid } = require('../raster');
const { getColormap } = require('../colormaps');

const TYPE_ID = 'arazi';
const KEY_CLASSES = ['Croplands', 'Grasslands', 'Urban and Built-up Lands', 'Water Bodies'];

function trendObj(points) {
  const t = geom.trend(points);
  return {
    n: t.n,
    senSlope: geom.round(t.senSlope, 4),
    perDecade: geom.round(t.perDecade, 2),
    linSlope: geom.round(t.linSlope, 4),
    linIntercept: geom.round(t.linIntercept, 3),
    r2: geom.round(t.r2, 3),
    pValue: geom.round(t.pValue, 4),
    significant: t.significant,
    totalChange: geom.round(t.totalChange, 2),
  };
}

async function analyzeLandcover({ start, end, progress = () => {} }) {
  const type = typeOf(TYPE_ID);
  const pick = pickDataYears(TYPE_ID, start, end);
  const range = rangeInfo(TYPE_ID, { start, end }, pick);
  let years = pick.years;
  const single = years.length === 1;
  const g8 = getGrid(8);
  const lut = getColormap('MODIS_IGBP_Land_Cover_Type');
  const meta = lut.entries.map((e) => ({ code: e.code, cls: e.cls, label: e.label, hex: e.hex, rgb: e.rgb }));

  // 1) Karoları indir
  progress(0.02, `IGBP arazi örtüsü karoları hazırlanıyor (${years.length} yıl)…`);
  await prefetchWithProgress(tileRequestsForYears(TYPE_ID, years), {
    concurrency: 6,
    onProgress: (p) => progress(0.02 + 0.56 * p, 'Uydu karoları indiriliyor / önbellekten okunuyor…'),
  });

  // 2) Yıllık sınıf alanları
  const codesByYear = new Map();
  const areaByYear = new Map();
  for (let i = 0; i < years.length; i++) {
    const y = years[i];
    const r = await classValues('igbp', y, 8);
    const arr = new Float64Array(meta.length);
    for (let p = 0; p < r.grid.count; p++) {
      const c = r.codes[p];
      if (c >= 0 && c < arr.length) arr[c] += r.grid.area[p];
    }
    codesByYear.set(y, r.codes);
    areaByYear.set(y, arr);
    progress(0.6 + 0.22 * ((i + 1) / years.length), `${y} arazi örtüsü sınıfları işleniyor (${i + 1}/${years.length})…`);
  }
  const s0 = years[0];
  const s1 = years[years.length - 1];

  const totalArea = g8.areaKm2;
  const classSeries = years.map((y) => {
    const arr = areaByYear.get(y);
    let sumValid = 0;
    for (let k = 0; k < arr.length; k++) sumValid += arr[k];
    const classes = meta
      .map((m, k) => ({ ...m, areaKm2: arr[k], pct: sumValid > 0 ? (100 * arr[k]) / sumValid : 0 }))
      .filter((c) => c.areaKm2 > 0)
      .sort((a, b) => b.areaKm2 - a.areaKm2);
    return { year: y, validAreaKm2: sumValid, dominant: classes[0], classes };
  });
  const first = classSeries[0];
  const last = classSeries[classSeries.length - 1];
  const areaAt = (y, cls) => {
    const c = classSeries.find((p) => p.year === y).classes.find((k) => k.cls === cls);
    return c || { areaKm2: 0, pct: 0, label: cls, hex: '#94a3b8' };
  };
  const clsOf = (y, cls) => areaAt(y, cls);

  // 3) Yukarıdan aşağı sıralı önemli sınıflar (en az bir yılda ≥ %0,5)
  const maxShare = new Map();
  for (const cs of classSeries) for (const c of cs.classes) maxShare.set(c.cls, Math.max(maxShare.get(c.cls) || 0, c.pct));
  const majorClasses = meta.filter((m) => (maxShare.get(m.cls) || 0) >= 0.5).map((m) => m.cls);
  const topChartClasses = meta
    .map((m) => ({ cls: m.cls, label: m.label, hex: m.hex, max: maxShare.get(m.cls) || 0 }))
    .filter((m) => m.max >= 1)
    .sort((a, b) => b.max - a.max)
    .slice(0, 6);

  // 4) Sınıf eğilimleri (tüm yıllar)
  const classTrends = [];
  for (const m of meta) {
    if ((maxShare.get(m.cls) || 0) < 0.5) continue;
    const pts = classSeries.map((cs) => ({ x: cs.year, y: +(cs.classes.find((c) => c.cls === m.cls)?.pct || 0).toFixed(3) }));
    const t = trendObj(pts);
    classTrends.push({ cls: m.cls, label: m.label, hex: m.hex, perDecade: t.perDecade, pValue: t.pValue, significant: t.significant, n: t.n, totalChange: t.totalChange });
  }

  // 5) Değişim ve geçişler (piksel bazlı)
  let overlay = null;
  let change = null;
  let transitions = [];
  if (!single) {
    progress(0.85, `Arazi örtüsü değişimi hesaplanıyor (${s0} → ${s1})…`);
    const A = codesByYear.get(s0);
    const B = codesByYear.get(s1);
    let both = 0, bothArea = 0, changed = 0, changedArea = 0;
    const trans = new Map();
    const destArea = new Map();
    const img = renderOverlay(g8, (i) => {
      const a = A[i];
      const b = B[i];
      if (a < 0 || b < 0) return null;
      both++;
      bothArea += g8.area[i];
      if (a === b) return null;
      changed++;
      changedArea += g8.area[i];
      const key = `${a}>${b}`;
      trans.set(key, (trans.get(key) || 0) + g8.area[i]);
      destArea.set(b, (destArea.get(b) || 0) + g8.area[i]);
      const c = meta[b];
      return c ? [c.rgb[0], c.rgb[1], c.rgb[2], 235] : null;
    });
    transitions = [...trans.entries()]
      .map(([k, area]) => {
        const [ca, cb] = k.split('>').map(Number);
        return {
          fromCls: meta[ca].cls, fromLabel: meta[ca].label, fromColor: meta[ca].hex,
          toCls: meta[cb].cls, toLabel: meta[cb].label, toColor: meta[cb].hex,
          areaKm2: geom.round(area, 1),
          pctOfChanged: geom.round((100 * area) / Math.max(1, changedArea), 1),
          pctOfProvince: geom.round((100 * area) / totalArea, 2),
        };
      })
      .sort((a, b) => b.areaKm2 - a.areaKm2);

    change = {
      validPixels: both,
      validPct: geom.round((100 * both) / g8.count, 1),
      comparedKm2: geom.round(bothArea, 1),
      changedPixels: changed,
      changedKm2: geom.round(changedArea, 1),
      changedPct: geom.round((100 * changedArea) / Math.max(1, bothArea), 1),
      unchangedPct: geom.round(100 - (100 * changedArea) / Math.max(1, bothArea), 1),
    };
    const legendItems = [...destArea.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([code, area]) => ({ label: `${meta[code].label} dönüşen alan (${fNum(area, 0)} km²)`, color: meta[code].hex }));

    overlay = {
      dataUrl: img.dataUrl,
      ...overlayMeta(g8, {
        title: `Arazi örtüsü değişimi: ${s0} → ${s1} (IGBP)`,
        description: 'Yalnızca sınıfı değişen pikseller renklendirilmiştir; renk, bitiş yılındaki (yeni) arazi örtüsü sınıfını gösterir. Değişmeyen alanlar saydamdır.',
        legend: { type: 'classes', items: legendItems.length ? legendItems : [{ label: 'Sınıf değişimi yok', color: '#64748b' }] },
        stats: change,
        note: `Sınıf geçişleri her iki yılda da geçerli sınıfı bulunan ${fNum(bothArea, 0)} km² alan üzerinden hesaplanmıştır. IGBP sınıflandırması yıllar arasında piksel düzeyinde oynayabilir; tek piksel değişimleri sınıflandırma belirsizliği içerebilir.`,
      }),
    };
  }

  // 6) Birincil seri: baskın sınıfın payı
  const sameDominant = first.dominant.cls === last.dominant.cls;
  const domSeries = classSeries.map((cs) => ({ year: cs.year, value: geom.round(cs.dominant.pct, 1), dominant: cs.dominant.label, dominantCls: cs.dominant.cls, dominantKm2: geom.round(cs.dominant.areaKm2, 1) }));
  const domTrend = classTrends.find((t) => t.cls === last.dominant.cls);
  const domDelta = domSeries[domSeries.length - 1].value - domSeries[0].value;
  const primary = {
    key: 'dominant_igbp',
    title: 'Baskın arazi örtüsü sınıfı ve il alanındaki payı',
    unit: '%',
    description: 'Muş il sınırı içinde yıllık IGBP sınıflandırmasında en geniş alanı kaplayan sınıfın il alanına oranı.',
    method: 'MODIS MCD12Q1 IGBP yıllık arazi örtüsü (GIBS, z8 ≈ 475 m). Sınıf alanları enlem düzeltmeli piksel alanlarıyla ağırlıklandırılır. Eğilim: Theil–Sen eğimi ve Mann–Kendall testi.',
    series: domSeries,
    start: { year: s0, value: domSeries[0].value, dominant: first.dominant.label, dominantCls: first.dominant.cls },
    end: { year: s1, value: domSeries[domSeries.length - 1].value, dominant: last.dominant.label, dominantCls: last.dominant.cls },
    delta: geom.round(domDelta, 1),
    pctChange: first.dominant.pct ? geom.round((100 * domDelta) / first.dominant.pct, 1) : null,
    trend: sameDominant && domTrend ? { n: domTrend.n, perDecade: domTrend.perDecade, pValue: domTrend.pValue, significant: domTrend.significant, linSlope: null } : null,
  };

  // 7) Özet kartları
  const cropA = clsOf(s0, 'Croplands');
  const cropB = clsOf(s1, 'Croplands');
  const grassA = clsOf(s0, 'Grasslands');
  const grassB = clsOf(s1, 'Grasslands');
  const urbanA = clsOf(s0, 'Urban and Built-up Lands');
  const urbanB = clsOf(s1, 'Urban and Built-up Lands');
  const waterA = clsOf(s0, 'Water Bodies');
  const waterB = clsOf(s1, 'Water Bodies');
  const summary = [
    {
      label: `${s1} baskın sınıf`,
      value: last.dominant.label,
      unit: '',
      delta: null,
      sub: `İl alanının %${fNum(last.dominant.pct, 1)}’i (${fNum(last.dominant.areaKm2, 0)} km²)${single ? '' : sameDominant ? ` · ${s0}: ${first.dominant.label} (%${fNum(first.dominant.pct, 1)})` : ` · ${s0}: ${first.dominant.label}`}`,
    },
    {
      label: `Tarım alanları (Croplands) · ${s1}`,
      value: fNum(cropB.pct, 1),
      unit: '%',
      delta: single ? null : { text: fDeltaPp(cropB.pct - cropA.pct, 1), tone: cropB.pct > cropA.pct ? 'warm' : cropB.pct < cropA.pct ? 'cool' : 'neutral' },
      sub: single ? `${fNum(cropB.areaKm2, 1)} km²` : `${s0}: %${fNum(cropA.pct, 1)} (${fNum(cropA.areaKm2, 0)} km²) → ${s1}: ${fNum(cropB.areaKm2, 1)} km²`,
    },
    {
      label: `Meralar (otlaklar) · ${s1}`,
      value: fNum(grassB.pct, 1),
      unit: '%',
      delta: single ? null : { text: fDeltaPp(grassB.pct - grassA.pct, 1), tone: grassB.pct > grassA.pct ? 'positive' : grassB.pct < grassA.pct ? 'negative' : 'neutral' },
      sub: single ? `${fNum(grassB.areaKm2, 1)} km²` : `${s0}: %${fNum(grassA.pct, 1)} (${fNum(grassA.areaKm2, 0)} km²) → ${s1}: ${fNum(grassB.areaKm2, 1)} km²`,
    },
    single
      ? {
          label: 'Kentsel ve yapılaşmış alanlar',
          value: fNum(urbanB.areaKm2, 1),
          unit: 'km²',
          delta: null,
          sub: `İl alanının %${fNum(urbanB.pct, 2)}’i · su kütleleri ${fNum(waterB.areaKm2, 1)} km²`,
        }
      : {
          label: `Değişen alan (${s0} → ${s1})`,
          value: fNum(change.changedKm2, 1),
          unit: 'km²',
          delta: null,
          sub: `İl alanının %${fNum(change.changedPct, 1)}’i · kentsel alan ${fDeltaPp(urbanB.pct - urbanA.pct, 2)} puan (${fNum(urbanB.areaKm2, 1)} km²)`,
        },
  ];

  // 8) Bulgular
  const findings = [];
  if (single) {
    const top3 = last.classes.slice(0, 3).map((c) => `${c.label} (%${fNum(c.pct, 1)})`).join(', ');
    findings.push({ text: `${s1} yılı IGBP arazi örtüsü sınıflandırmasında Muş il alanının %${fNum(last.dominant.pct, 1)}’ini ${last.dominant.label} oluşturur (${fNum(last.dominant.areaKm2, 0)} km²). En geniş üç sınıf: ${top3}. Tek yıl seçildiği için değişim analizi yapılmadı.`, tone: 'neutral' });
  } else {
    if (sameDominant) {
      findings.push({
        text: `${s0}–${s1} döneminde de ilin baskın arazi örtüsü sınıfı ${last.dominant.label} olmuştur; il alanındaki payı %${fNum(first.dominant.pct, 1)} düzeyinden %${fNum(last.dominant.pct, 1)} düzeyine ${domDelta >= 0 ? 'çıkmıştır' : 'gerilemiştir'} (${fDeltaPp(domDelta, 1)}).`,
        tone: domDelta > 0 ? 'positive' : domDelta < 0 ? 'negative' : 'neutral',
      });
    } else {
      findings.push({
        text: `${s0} yılında ilin baskın arazi örtüsü sınıfı ${first.dominant.label} (%${fNum(first.dominant.pct, 1)}) iken ${s1} yılında ${last.dominant.label} (%${fNum(last.dominant.pct, 1)}) olmuştur.`,
        tone: 'neutral',
      });
    }
    findings.push({
      text: `Tarım alanları (Croplands) ${s0} yılında il alanının %${fNum(cropA.pct, 1)}’ini (${fNum(cropA.areaKm2, 0)} km²) kaplarken ${s1} yılında %${fNum(cropB.pct, 1)}’ine (${fNum(cropB.areaKm2, 0)} km²) ${cropB.pct >= cropA.pct ? 'çıktı' : 'geriledi'} (${fDeltaPp(cropB.pct - cropA.pct, 1)}). Meralar (otlaklar) %${fNum(grassA.pct, 1)} → %${fNum(grassB.pct, 1)} (${fDeltaPp(grassB.pct - grassA.pct, 1)}) düzeyindedir.`,
      tone: cropB.pct > cropA.pct ? 'warm' : cropB.pct < cropA.pct ? 'cool' : 'neutral',
    });
    const cropTrend = classTrends.find((t) => t.cls === 'Croplands');
    const grassTrend = classTrends.find((t) => t.cls === 'Grasslands');
    if (cropTrend && grassTrend) {
      findings.push({
        text: `Yıllık seride (${years[0]}–${years[years.length - 1]}, n = ${cropTrend.n}) tarım alanı payının eğilimi ${fSigned(cropTrend.perDecade, 2)} puan/on yıl (Mann–Kendall p = ${fNum(cropTrend.pValue, 3)}; ${cropTrend.significant ? 'anlamlı' : 'anlamlı değil'}), meraların eğilimi ${fSigned(grassTrend.perDecade, 2)} puan/on yıl (p = ${fNum(grassTrend.pValue, 3)}; ${grassTrend.significant ? 'anlamlı' : 'anlamlı değil'}) olarak hesaplandı.`,
        tone: 'neutral',
      });
    }
    findings.push({
      text: `Kentsel ve yapılaşmış alanlar ${fNum(urbanA.areaKm2, 1)} km²’den ${fNum(urbanB.areaKm2, 1)} km²’ye (${fDeltaPp(urbanB.pct - urbanA.pct, 2)} puan), su kütleleri ${fNum(waterA.areaKm2, 1)} km²’den ${fNum(waterB.areaKm2, 1)} km²’ye (${fDeltaPp(waterB.pct - waterA.pct, 2)} puan) değişti.`,
      tone: 'neutral',
    });
    if (change) {
      const top = transitions.slice(0, 3).map((t) => `${t.fromLabel} → ${t.toLabel} (${fNum(t.areaKm2, 1)} km²)`).join('; ');
      findings.push({
        text: `Piksel bazlı karşılaştırmada il alanının %${fNum(change.changedPct, 1)}’inde (${fNum(change.changedKm2, 1)} km²) sınıf değişimi görüldü. En büyük üç dönüşüm: ${top}.`,
        tone: 'warm',
      });
    }
    if (range.missingYears.length) findings.push({ text: `Seçilen aralıkta ${compactYears(range.missingYears)} yılları için IGBP arazi örtüsü verisi yoktur (yayım 2001–2024); bu yıllar analize dahil edilmemiştir.`, tone: 'warn' });
    if (range.fallback) findings.push({ text: `Seçilen aralıkta IGBP verisi bulunmadığından en yakın veri yılı (${s1}) tek yıl olarak incelenmiştir.`, tone: 'warn' });
  }

  // 9) Uyarılar
  const caveats = [
    'MODIS MCD12Q1 IGBP ürünü 500 m çözünürlüklü yıllık bir sınıflandırmadır (GIBS z8 karoları ≈ 475 m). Muş’taki küçük tarım parselleri, köy yerleşimleri ve dar vadi tabanları tek bir baskın sınıfla temsil edilir.',
    'Piksel düzeyindeki yıllık sınıf değişimleri gerçek arazi kullanımı dönüşümünün yanı sıra sınıflandırma belirsizliği (özellikle mera–tarım ve seyrek bitki örtüsü ayrımı) içerir. Bu nedenle dönüşüm tablosu ve değişim haritası "potansiyel değişim" göstergesi olarak okunmalıdır; yüksek güvenilirlikli alan değişimi analizi için ham MCD12Q1 güven katmanı ve daha yüksek çözünürlüklü veriler gerekir.',
    'Sınıf adları IGBP sınıflandırmasının resmî tanımlarıdır; Türkçe karşılıklar rapor okunabilirliği için verilmiştir (ör. Grasslands → meralar/otlaklar; Croplands → ekili alanlar).',
    'IGBP yıllık serisi 2001–2024 yıllarını kapsar; 2025 ve 2026 için bu ürün GIBS’te yayımlanmamıştır.',
    'Yüzdeler, sınıfı geçerli olan (saydam olmayan) piksel alanına göre hesaplanmıştır; IGBP katmanında saydam piksel oranı önemsizdir.',
  ];

  // 10) Grafikler
  const charts = [
    {
      id: 'landcover-shares',
      kind: 'line',
      title: 'Arazi örtüsü sınıflarının payı (IGBP)',
      subtitle: `İl alanına göre yüzde · ${years[0]}–${years[years.length - 1]}`,
      unit: '%',
      yDecimals: 1,
      series: topChartClasses.map((m) => ({
        name: m.label,
        color: m.hex,
        points: classSeries.map((cs) => ({ x: cs.year, y: geom.round(cs.classes.find((c) => c.cls === m.cls)?.pct || 0, 2) })),
      })),
      trend: null,
      markers: [],
    },
  ];
  if (!single) {
    charts.push({
      id: 'landcover-compare',
      kind: 'bar',
      title: `Arazi örtüsü sınıfları: ${s0} ve ${s1}`,
      subtitle: 'İl alanına göre yüzde pay (en geniş 6 sınıf)',
      unit: '%',
      yDecimals: 1,
      categories: topChartClasses.map((m) => m.label),
      series: [
        { name: String(s0), color: '#94a3b8', values: topChartClasses.map((m) => geom.round(clsOf(s0, m.cls).pct, 2)) },
        { name: String(s1), color: '#c084fc', values: topChartClasses.map((m) => geom.round(clsOf(s1, m.cls).pct, 2)) },
      ],
    });
  }

  // 11) Tablolar
  const tableClasses = meta.filter((m) => (maxShare.get(m.cls) || 0) > 0).sort((a, b) => (maxShare.get(b.cls) || 0) - (maxShare.get(a.cls) || 0));
  const classTableCols = [
    { label: 'Arazi örtüsü sınıfı (IGBP)', align: 'left' },
    { label: `${s0} alan (km²)`, align: 'right' },
    { label: `${s0} pay (%)`, align: 'right' },
  ];
  if (!single) classTableCols.push({ label: `${s1} alan (km²)`, align: 'right' }, { label: `${s1} pay (%)`, align: 'right' }, { label: 'Pay değişimi (puan)', align: 'right' }, { label: 'Alan değişimi (km²)', align: 'right' });
  else classTableCols.push({ label: `${s1} alan (km²)`, align: 'right' }, { label: `${s1} pay (%)`, align: 'right' });
  const tables = [
    {
      id: 'landcover-class-table',
      title: `Arazi örtüsü sınıf dağılımı${single ? ` (${s1})` : `: ${s0} ve ${s1}`}`,
      columns: classTableCols,
      rows: tableClasses.map((m) => {
        const a = clsOf(s0, m.cls);
        const b = clsOf(s1, m.cls);
        const row = [m.label, fNum(a.areaKm2, 1), fNum(a.pct, 2)];
        if (!single) row.push(fNum(b.areaKm2, 1), fNum(b.pct, 2), fSigned(b.pct - a.pct, 2), fSigned(b.areaKm2 - a.areaKm2, 1));
        else row.push(fNum(b.areaKm2, 1), fNum(b.pct, 2));
        return row;
      }),
      note: 'Alanlar piksel alanlarının enlem düzeltmeli toplamıdır; yüzdeler il sınırı içindeki geçerli sınıf alanına göredir. Küçük yüzdeler 0,00 görünebilir.',
    },
  ];
  if (!single && transitions.length) {
    tables.push({
      id: 'landcover-transitions-table',
      title: `Arazi örtüsü geçişleri: ${s0} → ${s1}`,
      columns: [
        { label: 'Başlangıç sınıfı', align: 'left' },
        { label: 'Bitiş sınıfı', align: 'left' },
        { label: 'Alan (km²)', align: 'right' },
        { label: 'Değişen alan içindeki pay (%)', align: 'right' },
        { label: 'İl alanına oranı (%)', align: 'right' },
      ],
      rows: transitions.slice(0, 15).map((t) => [t.fromLabel, t.toLabel, fNum(t.areaKm2, 1), fNum(t.pctOfChanged, 1), fNum(t.pctOfProvince, 2)]),
      note: 'Sınıf geçişleri, her iki yılda da geçerli sınıfı bulunan pikseller için ortak ızgarada hesaplanmıştır. Değişimin bir bölümü sınıflandırma belirsizliğinden kaynaklanabilir.',
    });
    tables.push({
      id: 'landcover-net-table',
      title: `Sınıf bazında net alan değişimi: ${s0} → ${s1}`,
      columns: [
        { label: 'Sınıf', align: 'left' },
        { label: `${s0} (km²)`, align: 'right' },
        { label: `${s1} (km²)`, align: 'right' },
        { label: 'Net değişim (km²)', align: 'right' },
      ],
      rows: (change ? meta.map((m, k) => ({ m, a: areaByYear.get(s0)[k], b: areaByYear.get(s1)[k] })).filter((x) => x.a >= 0.5 || x.b >= 0.5).sort((x, y) => Math.abs(y.b - y.a) - Math.abs(x.b - x.a)).slice(0, 12).map((x) => [x.m.label, fNum(x.a, 1), fNum(x.b, 1), fSigned(x.b - x.a, 1)]) : []),
      note: 'Net değişim, sınıfın toplam alanındaki farktır; karşılıklı geçişler (aynı sınıfa giren ve çıkan alanlar) net değerde birbirini kısmen götürür.',
    });
  }
  tables.push({
    id: 'landcover-trends-table',
    title: 'Arazi örtüsü sınıf payı eğilimleri (Theil–Sen ve Mann–Kendall)',
    columns: [
      { label: 'Sınıf', align: 'left' },
      { label: 'Dönem eğilimi (puan / on yıl)', align: 'right' },
      { label: 'Mann–Kendall p', align: 'right' },
      { label: 'Yorum', align: 'left' },
    ],
    rows: classTrends.map((t) => [t.label, fSigned(t.perDecade, 2), fNum(t.pValue, 3), t.significant ? 'İstatistiksel olarak anlamlı (α = 0,05)' : 'Anlamlı değil (α = 0,05)']),
    note: `Eğilim, ${years[0]}–${years[years.length - 1]} yıllarındaki yıllık pay serisi üzerinden hesaplanmıştır (n = ${years.length}).`,
  });

  // 12) Kaynaklar
  const sources = [describeSource('igbp', 'Yıllık arazi örtüsü sınıfları, sınıf alanları, geçişler ve değişim haritası (2001–2024)')];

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
      transitions: transitions.slice(0, 15),
      classTrends,
      classSeries: classSeries.map((cs) => ({ year: cs.year, dominant: cs.dominant.label, classes: cs.classes.map((c) => ({ cls: c.cls, label: c.label, hex: c.hex, areaKm2: geom.round(c.areaKm2, 1), pct: geom.round(c.pct, 2) })) })),
      areaNote: AREA_NOTE,
    },
  };
}

module.exports = { analyzeLandcover };
