'use strict';
/**
 * Bilimsel rapor üretici.
 *
 * - Deterministik motor: analiz sonucundaki tüm sayıları, bulguları, grafik
 *   verilerini ve tabloları Türkçe Markdown raporuna dönüştürür (her zaman çalışır).
 * - İsteğe bağlı LLM katmanı: ortamda OPENAI_API_KEY tanımlıysa, OpenAI uyumlu
 *   bir chat/completions uç noktasından "Değerlendirme" bölümü için Türkçe
 *   anlatı ister. LLM yalnızca verilen sayıları yorumlar; sayısal bölümler ve
 *   tablolar her durumda deterministik motordan gelir. Anahtar yoksa veya çağrı
 *   başarısız olursa rapor deterministik değerlendirmeyle üretilir ve bu durum
 *   raporda açıkça belirtilir.
 */
const { formatDateTR, fmtTr, signedTr } = require('./util');
const { PROVINCE } = require('./config');

const DETERMINISTIC_ENGINE = 'Şablon tabanlı deterministik istatistiksel rapor motoru (LLM gerektirmez)';

function reportEngineInfo() {
  const key = process.env.OPENAI_API_KEY;
  const model = process.env.OPENAI_MODEL || 'gpt-4o-mini';
  const base = (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
  let provider = null;
  if (key) {
    try {
      provider = new URL(base).host;
    } catch (e) {
      provider = base;
    }
  }
  return {
    llmConfigured: !!key,
    model: key ? model : null,
    provider,
    baseUrl: key ? base : null,
    deterministicEngine: DETERMINISTIC_ENGINE,
  };
}

// ---------- biçimlendirme yardımcıları ----------

function num(v, d = 2) {
  return Number.isFinite(v) ? fmtTr(v, d) : '—';
}
function snum(v, d = 2) {
  return Number.isFinite(v) ? signedTr(v, d) : '—';
}
function mdCell(v) {
  const s = v === null || v === undefined || v === '' ? '—' : String(v);
  return s.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}
function mdTable(columns, rows) {
  const head = '| ' + columns.map((c) => mdCell(c.label)).join(' | ') + ' |';
  const sep = '| ' + columns.map((c) => (c.align === 'right' ? '---:' : ':---')).join(' | ') + ' |';
  const body = (rows || []).map((r) => '| ' + r.map(mdCell).join(' | ') + ' |');
  return [head, sep, ...body].join('\n');
}
function bullets(items) {
  return (items || []).map((t) => `- ${t}`).join('\n');
}

// ---------- grafik → markdown tablo ----------

function chartToMarkdown(chart) {
  const lines = [];
  lines.push(`### ${chart.title}`);
  if (chart.subtitle) lines.push('', `*${chart.subtitle}*`);
  const dec = chart.yDecimals ?? 1;
  const unitSuffix = chart.unit ? ` (${chart.unit})` : '';
  if (chart.kind === 'bar') {
    const cols = [{ label: 'Kategori', align: 'left' }, ...chart.series.map((s) => ({ label: `${s.name}${unitSuffix}`, align: 'right' }))];
    const rows = (chart.categories || []).map((c, i) => [c, ...chart.series.map((s) => num(s.values[i], dec))]);
    lines.push('', mdTable(cols, rows));
  } else {
    const xs = [...new Set(chart.series.flatMap((s) => s.points.map((p) => p.x)))].sort((a, b) => a - b);
    const cols = [{ label: 'Yıl', align: 'left' }, ...chart.series.map((s) => ({ label: `${s.name}${unitSuffix}`, align: 'right' }))];
    const maps = chart.series.map((s) => new Map(s.points.map((p) => [p.x, p.y])));
    const rows = xs.map((x) => [String(x), ...maps.map((m) => (m.has(x) ? num(m.get(x), dec) : '—'))]);
    lines.push('', mdTable(cols, rows));
  }
  if (chart.trend && chart.trend.label) lines.push('', `*Eğilim: ${chart.trend.label}*`);
  return lines.join('\n');
}

// ---------- değişim haritası özeti ----------

const STAT_LABELS = {
  sicaklik: {
    meanDiff: 'Alan ağırlıklı ortalama fark (°C)', warmingPct: 'Isınma gösteren alan payı (%)', coolingPct: 'Serinleme gösteren alan payı (%)',
    validPixels: 'Geçerli piksel sayısı', validPct: 'Geçerli piksel oranı (%)', warmerKm2: 'Isınan alan (km²)', coolerKm2: 'Serinleyen alan (km²)',
  },
  ndvi: {
    meanDiff: 'Ortalama NDVI farkı', increasedPct: 'NDVI artan alan payı (%)', decreasedPct: 'NDVI azalan alan payı (%)',
    validPixels: 'Geçerli piksel sayısı', validPct: 'Geçerli piksel oranı (%)', changedAreaKm2: 'Sınıfı değişen alan (km²)',
    changedPct: 'Sınıfı değişen alanın il alanına oranı (%)',
  },
  yerlesim: {
    meanDiff: 'Alan ağırlıklı ortalama parlaklık farkı (0–255)', brighterPct: 'Belirgin aydınlanan alan payı (fark ≥ +10, %)',
    dimmerPct: 'Belirgin kararan alan payı (fark ≤ −10, %)', litNewKm2: 'Yeni aydınlanan alan (eşik ≥ 60, km²)',
    litLostKm2: 'Kararan alan (eşik ≥ 60 altına düşen, km²)', strongNewKm2: 'Yeni güçlü ışık alanı (eşik ≥ 100, km²)',
    newLightMean: 'Yeni aydınlanan piksellerin ortalama parlaklığı', validPixels: 'Karşılaştırılan piksel sayısı', validPct: 'Geçerli piksel oranı (%)',
  },
  su: {
    gainedKm2: 'Yeni su yüzeyi (km²)', lostKm2: 'Kaybolan su yüzeyi (km²)', netKm2: 'Net değişim (km²)',
    stableWaterKm2: 'Her iki yılda da su (km²)', waterStartKm2: 'Başlangıç yılı su alanı (ortak gözlem, km²)',
    waterEndKm2: 'Bitiş yılı su alanı (ortak gözlem, km²)', comparedKm2: 'Karşılaştırılan alan (km²)', comparedPct: 'Karşılaştırılan alanın il alanına oranı (%)',
    validPixels: 'Karşılaştırılan piksel sayısı',
  },
  arazi: {
    changedKm2: 'Sınıfı değişen alan (km²)', changedPct: 'Değişen alanın karşılaştırılan alana oranı (%)', unchangedPct: 'Değişmeyen alan oranı (%)',
    changedPixels: 'Sınıfı değişen piksel sayısı', validPixels: 'Karşılaştırılan piksel sayısı', validPct: 'Geçerli piksel oranı (%)',
    comparedKm2: 'Karşılaştırılan alan (km²)',
  },
  kar: {
    meanDiff: 'Alan ağırlıklı ortalama fark (puan)', morePct: 'Kar örtüsü artan alan payı (≥ +10 puan, %)', lessPct: 'Kar örtüsü azalan alan payı (≤ −10 puan, %)',
    validPixels: 'Karşılaştırılan piksel sayısı', validPct: 'Geçerli piksel oranı (%)',
  },
  diger: {
    meanDiff: 'Alan ağırlıklı ortalama ExG farkı', greenedPct: 'Belirgin yeşillenen alan payı (≥ +5, %)', brownedPct: 'Belirgin kahverengileşen alan payı (≤ −5, %)',
    clearPixels: 'Bulutsuz karşılaştırılan piksel sayısı', cloudExcludedPct: 'Bulut nedeniyle dışlanan alan payı (%)',
    validPixels: 'Geçerli piksel sayısı', validPct: 'Geçerli piksel oranı (%)',
  },
};

function statLabel(typeId, key) {
  const dict = STAT_LABELS[typeId] || {};
  if (dict[key]) return dict[key];
  switch (key) {
    case 'validPixels': return 'Geçerli piksel sayısı';
    case 'validPct': return 'Geçerli piksel oranı (%)';
    case 'meanDiff': return 'Ortalama fark';
    default: return key;
  }
}

function statValue(v) {
  if (typeof v === 'number') return Number.isInteger(v) ? fmtTr(v, 0) : fmtTr(v, 2);
  return String(v);
}

function overlayToMarkdown(ov, typeId, heading = '###') {
  if (!ov) return '';
  const lines = [];
  lines.push(`${heading} ${ov.title}`, '', ov.description || '');
  const lg = ov.legend;
  if (lg) {
    if (lg.type === 'diverging') {
      lines.push('', `- **Renk ölçeği (ıraksak):** ${lg.negLabel} (${lg.negColor}) ↔ ${lg.posLabel} (${lg.posColor}); birim: ${lg.unit}; renk doygunluğu ±${fmtTr(lg.scale, lg.scale < 1 ? 2 : 0)}${lg.unit && lg.unit !== 'NDVI' && lg.unit !== 'indeks' && lg.unit !== 'ExG' && !lg.unit.includes('puan') ? ' ' + lg.unit : ''}. Fark sıfıra yaklaştıkça renk saydamlaşır.`);
    } else if (lg.type === 'classes' && lg.items) {
      lines.push('', '- **Sınıflar:** ' + lg.items.map((it) => `${it.label} (${it.color})`).join('; '));
    }
  }
  if (ov.stats && Object.keys(ov.stats).length) {
    const cols = [{ label: 'Değişim istatistiği', align: 'left' }, { label: 'Değer', align: 'right' }];
    const rows = Object.entries(ov.stats).filter(([, v]) => v !== null && v !== undefined && !Number.isNaN(v)).map(([k, v]) => [statLabel(typeId, k), statValue(v)]);
    lines.push('', mdTable(cols, rows));
  }
  if (ov.note) lines.push('', `> ${ov.note}`);
  return lines.join('\n');
}

// ---------- değerlendirme (deterministik) ----------

function buildAssessment(result) {
  const p = result.primary;
  const r = result.range;
  const paras = [];
  const nYears = r.analyzedYears.length;
  let trendSentence = '';
  if (p.trend && Number.isFinite(p.trend.perDecade)) {
    if (p.trend.n >= 4) {
      trendSentence = `Birincil göstergenin (${p.title}) Theil–Sen eğilimi ${snum(p.trend.perDecade, 2)} ${p.unit || ''}/10 yıl olup Mann–Kendall testine göre ${p.trend.significant ? 'istatistiksel olarak anlamlıdır' : 'istatistiksel olarak anlamlı değildir'} (p = ${num(p.trend.pValue, 3)}; n = ${p.trend.n}).`;
    } else {
      trendSentence = `Birincil gösterge için seri uzunluğu (n = ${p.trend.n}) eğilim testi için yeterli değildir; değerlendirme başlangıç–bitiş karşılaştırmasına dayanmaktadır.`;
    }
  } else if (r.fallback) {
    trendSentence = 'Seçilen aralıkta yıla özgü veri bulunmadığından inceleme en yakın veri yılı üzerinden tek yıl olarak yapılmıştır; dönemsel değişim veya eğilim çıkarımı yapılamaz.';
  } else if (nYears > 1) {
    trendSentence = 'Birincil gösterge başlangıç ve bitiş yıllarının karşılaştırmasına dayanmaktadır; bu gösterge için istatistiksel eğilim testi uygulanmamıştır.';
  } else {
    trendSentence = 'Tek yıl incelendiği için değişim ve eğilim değerlendirmesi yapılmamıştır.';
  }
  paras.push(
    `Bu raporun nicel çekirdeği, ${result.typeName} veri türü için ${r.start}–${r.end} döneminde yıla özgü veri bulunan ${nYears} yıllık (${r.start === r.end ? 'tek yıl' : 'başlangıç–bitiş karşılaştırmalı'}) analize dayanmaktadır. ${trendSentence} Birincil göstergede dönem başından sonuna değişim ${snum(p.delta, 2)} ${p.unit || ''} (${p.pctChange !== null && p.pctChange !== undefined ? `${snum(p.pctChange, 1)}%` : 'yüzde değişim hesaplanamadı'}) düzeyindedir.`
  );
  const warnFindings = (result.findings || []).filter((f) => f.tone === 'warn');
  const caveats = result.caveats || [];
  paras.push(
    `Sonuçların yorumlanmasında veri kaynağının çözünürlüğü, zaman penceresi ve türetme yöntemi belirleyicidir. ${warnFindings.length ? 'Analizde kapsam veya veri eksikliğine ilişkin uyarılar bulunmaktadır (Bulgular bölümü). ' : ''}Bu rapordaki sayısal değerler, NASA GIBS renk haritaları ve/veya NASA POWER API üzerinden gerçek verilerden türetilmiştir; ancak renk haritası tabanlı çıkarımlar ham bilimsel veri dosyalarına göre yuvarlama ve örnekleme belirsizliği içerir. Bu nedenle mutlak değerlerden çok dönemsel farklar, yön ve mekânsal örüntüler güvenilir göstergelerdir. Resmî istatistik, hukuki veya yatırım kararları için ham uydu verileriyle (HDF/NetCDF/GeoTIFF) doğrulama yapılması önerilir.`
  );
  if (caveats.length) paras.push(`Raporun geçerliliğini sınırlayan ${caveats.length} teknik uyarı "Sınırlılıklar ve Uyarılar" bölümünde listelenmiştir; değerlendirme bu sınırlar dahilinde okunmalıdır.`);
  return paras.join('\n\n');
}

// ---------- LLM anlatısı (isteğe bağlı) ----------

function buildLlmPayload(result) {
  const p = result.primary;
  return {
    gorev: 'Aşağıdaki deterministik uydu verisi analiz sonuçlarını, bilimsel bir Türkçe değerlendirme metnine dönüştür.',
    veriTuru: result.typeName,
    istenenAralik: result.requested,
    analizEdilenAralik: { baslangic: result.range.start, bitis: result.range.end, yilSayisi: result.range.analyzedYears.length, yedekYilKullanildi: result.range.fallback, veriOlmayanYillar: result.range.missingYears, statikReferansYillari: result.range.staticReferenceYears },
    calismaAlani: 'Muş ili, Türkiye (il sınırı içi analiz)',
    birincilGosterge: {
      baslik: p.title, birim: p.unit, aciklama: p.description, yontem: p.method,
      baslangic: p.start, bitis: p.end, degisim: p.delta, yuzdeDegisim: p.pctChange,
      egilim: p.trend ? { yilSayisi: p.trend.n, onYilBasinaEgilim: p.trend.perDecade, mannKendallP: p.trend.pValue, anlamli: p.trend.significant } : null,
      seri: (p.series || []).map((q) => ({ yil: q.year, deger: q.value })),
    },
    ozetKartlari: (result.summary || []).map((s) => ({ etiket: s.label, deger: s.value, birim: s.unit, degisim: s.delta ? s.delta.text : null, aciklama: s.sub })),
    bulgular: (result.findings || []).map((f) => f.text),
    uyarilar: result.caveats || [],
    kaynaklar: (result.sources || []).map((s) => ({ ad: s.label, urun: s.product, cozunurluk: s.resolution, donem: s.periodLabel })),
  };
}

async function llmNarrative(result, info) {
  const key = process.env.OPENAI_API_KEY;
  if (!key) throw new Error('LLM anahtarı tanımlı değil');
  const payload = buildLlmPayload(result);
  const system =
    'Sen kıdemli bir uzaktan algılama ve coğrafi veri bilimcisisin. Görevin, sana JSON olarak verilen deterministik uydu verisi analiz sonuçlarını Türkçe, akademik ama anlaşılır bir "Değerlendirme" metnine dönüştürmektir. Kurallar: (1) Yalnızca JSON içinde verilen sayıları ve ifadeleri kullan; yeni sayı, tarih veya kaynak uydurma. (2) Sayıları Türkçe ondalık virgülle ve JSON içindeki değerlere sadık kalarak aktar. (3) Veri kapsamı, çözünürlük, yöntem ve uyarıları dürüstçe yansıt; kesinlik iddiasında bulunma. (4) 3–5 paragraf yaz, Markdown başlık veya liste kullanma, düz paragraflar halinde döndür. (5) Metin sadece değerlendirme/yorum içermeli; tablo veya sayısal dökümü tekrar etmemeli.';
  const res = await fetch(`${info.baseUrl}/chat/completions`, {
    method: 'POST',
    signal: AbortSignal.timeout(60000),
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model: info.model,
      temperature: 0.2,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: JSON.stringify(payload, null, 1) },
      ],
    }),
  });
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new Error(`LLM API HTTP ${res.status}${t ? `: ${t.slice(0, 160)}` : ''}`);
  }
  const data = await res.json();
  const text = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
  if (!text || !String(text).trim()) throw new Error('LLM boş yanıt döndürdü');
  return String(text).trim();
}

// ---------- ana rapor derleyici ----------

function buildDeterministicReport(result, meta) {
  const { llm, llmError, info } = meta;
  const p = result.primary;
  const r = result.range;
  const unit = p.unit || '';
  const L = [];
  const engineBadge = llm
    ? `Yapay zekâ anlatımı (${info.model}${info.provider ? ` · ${info.provider}` : ''}) + deterministik istatistik motoru`
    : info.llmConfigured && llmError
      ? `Deterministik istatistiksel rapor motoru (LLM çağrısı başarısız olduğu için yedek motor kullanıldı)`
      : 'Deterministik istatistiksel rapor motoru (LLM entegrasyonu yapılandırılmamış)';

  L.push('# MUŞ ZAMAN MAKİNESİ — Bilimsel Araştırma Raporu', '');
  L.push(`> **Araştırma:** ${result.title} (${result.typeName})  `);
  L.push(`> **İstenen dönem:** ${result.requested.start}–${result.requested.end}  `);
  const analyzedYears = r.analyzedYears;
  L.push(`> **Analiz edilen dönem:** ${r.start}–${r.end} · yıla özgü veri bulunan ${analyzedYears.length} yıl${r.fallback ? ' (istediğiniz aralıkta veri bulunmadığı için en yakın veri yılı kullanıldı)' : ''}  `);
  L.push(`> **Rapor tarihi:** ${formatDateTR(new Date(result.generatedAt))}  `);
  L.push(`> **Rapor motoru:** ${engineBadge}  `);
  L.push('');

  // 1. Yönetici Özeti
  L.push('## 1. Yönetici Özeti', '');
  L.push(bullets((result.findings || []).map((f) => f.text)), '');

  // 2. Çalışma Alanı ve Veri Kapsamı
  L.push('## 2. Çalışma Alanı ve Veri Kapsamı', '');
  L.push(`- **Çalışma alanı:** ${PROVINCE.name} ili (Türkiye, TR-49); analizler il sınırı poligonu (geoBoundaries gbOpen TUR ADM1) içinde kalan pikseller üzerinden yapılmıştır.`);
  L.push(`- **İl merkezi referansı:** ${fmtTr(PROVINCE.center.lat, 4)}° K, ${fmtTr(PROVINCE.center.lon, 4)}° D. Sayısal iklim serisi (NASA POWER) bu nokta için alınmıştır.`);
  if (result.extras && result.extras.areaNote) L.push(`- **Alan notu:** ${result.extras.areaNote}`);
  L.push(`- **Seçilen aralıkta yıla özgü veri bulunan yıllar (${r.dataYearsInRange.length}):** ${r.dataYearsInRange.length ? r.dataYearsInRange.join(', ') : 'yok'}`);
  L.push(`- **Statik referans yılları (${r.staticReferenceYears.length}):** ${r.staticReferenceYears.length ? r.staticReferenceYears.join(', ') : 'yok'}`);
  L.push(`- **Veri bulunmayan yıllar (${r.missingYears.length}):** ${r.missingYears.length ? r.missingYears.join(', ') : 'yok'}`);
  L.push(`- **Analize dahil edilen yıllar (${analyzedYears.length}):** ${analyzedYears.join(', ')}`);
  if (r.fallback) L.push(`- **Uyarı:** İstenen ${result.requested.start}–${result.requested.end} aralığında yıla özgü veri bulunmadığından, aralığın ortasına en yakın veri yılı olan ${r.start} tek yıl olarak incelenmiştir.`);
  L.push('');

  // 3. Veri Kaynakları ve Yöntem
  L.push('## 3. Veri Kaynakları ve Yöntem', '');
  L.push(`**Birincil gösterge:** ${p.title} (${unit}). ${p.description || ''}`, '');
  if (p.method) L.push(`**Yöntem:** ${p.method}`, '');
  const srcCols = [{ label: 'Kaynak', align: 'left' }, { label: 'Ürün', align: 'left' }, { label: 'Uydu / sensör', align: 'left' }, { label: 'Çözünürlük', align: 'left' }, { label: 'Dönem / tarih kuralı', align: 'left' }, { label: 'Kullanım amacı', align: 'left' }];
  const srcRows = (result.sources || []).map((s) => [s.label, s.product, `${s.provider} · ${s.sensor}`, s.resolution, s.periodLabel, s.usedFor || '—']);
  L.push(mdTable(srcCols, srcRows), '');
  for (const s of result.sources || []) {
    if (s.note) L.push(`- **${s.shortLabel || s.label} notu:** ${s.note}`);
    if (s.license) L.push(`- **${s.shortLabel || s.label} lisansı:** ${s.license}`);
  }
  L.push('');

  // 4. Temel Bulgular ve Göstergeler
  L.push('## 4. Temel Bulgular ve Göstergeler', '');
  const trendCol = p.trend && Number.isFinite(p.trend.perDecade)
    ? (p.trend.n >= 4
        ? `${snum(p.trend.perDecade, 2)} ${unit}/10 yıl · MK p = ${num(p.trend.pValue, 3)} · ${p.trend.significant ? 'istatistiksel olarak anlamlı (α = 0,05)' : 'istatistiksel olarak anlamlı değil (α = 0,05)'} · n = ${p.trend.n}`
        : `Yetersiz seri (n = ${p.trend.n})`)
    : '—';
  L.push(mdTable(
    [{ label: 'Birincil gösterge', align: 'left' }, { label: `${p.start.year} değeri`, align: 'right' }, { label: `${p.end.year} değeri`, align: 'right' }, { label: 'Değişim', align: 'right' }, { label: 'Yüzde değişim', align: 'right' }, { label: 'Dönem eğilimi (Theil–Sen / Mann–Kendall)', align: 'left' }],
    [[`${p.title} (${unit})`, `${num(p.start.value, 2)} ${unit}`, `${num(p.end.value, 2)} ${unit}`, `${snum(p.delta, 2)} ${unit}`, p.pctChange !== null && p.pctChange !== undefined ? `${snum(p.pctChange, 1)}%` : '—', trendCol]]
  ), '');
  if (p.start.year === p.end.year) L.push('*Tek yıl incelendiği için değişim ve eğilim değerleri hesaplanmamıştır.*', '');
  L.push('### Özet kartları', '');
  L.push(mdTable(
    [{ label: 'Gösterge', align: 'left' }, { label: 'Değer', align: 'right' }, { label: 'Birim', align: 'left' }, { label: 'Değişim', align: 'right' }, { label: 'Açıklama', align: 'left' }],
    (result.summary || []).map((s) => [s.label, s.value, s.unit || '—', s.delta ? s.delta.text : '—', s.sub || ''])
  ), '');
  L.push('### Ayrıntılı bulgular', '');
  (result.findings || []).forEach((f, i) => {
    const tag = f.tone === 'warn' ? '⚠️ **Uyarı:** ' : '';
    L.push(`${i + 1}. ${tag}${f.text}`);
  });
  L.push('');

  // 5. Grafikler
  L.push('## 5. Grafikler (Sayısal Döküm)', '');
  L.push('*Grafiklerin etkileşimli görselleri uygulamanın "Grafikler" sekmesinde yer alır; aşağıda her grafiğin dayandığı sayısal değerler tablo olarak verilmiştir.*', '');
  (result.charts || []).forEach((c) => {
    L.push(chartToMarkdown(c), '');
  });

  // 6. Tablolar
  L.push('## 6. Tablolar', '');
  (result.tables || []).forEach((t, i) => {
    L.push(`### 6.${i + 1}. ${t.title}`, '');
    L.push(mdTable(t.columns, t.rows), '');
    if (t.note) L.push(`*${t.note}*`, '');
  });

  // 7. Değişim haritası
  L.push('## 7. Değişim Haritası Özeti', '');
  if (result.overlay) {
    L.push(overlayToMarkdown(result.overlay, result.typeId, '###'), '');
    L.push('*Değişim haritası, uygulamanın "Değişim Haritası" sekmesinde lejantıyla birlikte etkileşimli harita üzerinde görüntülenebilir; raporun bu bölümünde haritanın sayısal özeti ve açıklaması yer alır.*', '');
    if (result.overlay.changes && result.overlay.changes.length) {
      for (const ch of result.overlay.changes) {
        L.push(overlayToMarkdown({ ...ch, legend: ch.legend, note: ch.note }, result.typeId, '###'), '');
      }
    }
  } else {
    L.push('Bu analiz için değişim haritası üretilmemiştir (tek yıl seçildi veya karşılaştırılabilir iki yıl bulunmuyor).', '');
  }

  // 8. Değerlendirme
  L.push('## 8. Değerlendirme', '');
  if (llm) {
    L.push(llm, '');
    L.push(`*Bu değerlendirme metni ${info.model} dil modeli tarafından, raporun önceki bölümlerindeki deterministik istatistiklerden üretilmiştir. Sayısal tablolar, hesaplamalar ve bulgular deterministik motordan gelir; dil modeli yeni veri üretmez.*`, '');
  } else {
    L.push(buildAssessment(result), '');
    if (info.llmConfigured && llmError) L.push(`*Not: Yapay zekâ anlatımı denenmiş ancak başarısız olmuştur (${llmError}); yukarıdaki değerlendirme deterministik şablon motoruyla üretilmiştir.*`, '');
    else L.push('*Bu değerlendirme, deterministik şablon motoruyla analiz sonuçlarından üretilmiştir. Ortamda OPENAI_API_KEY tanımlanırsa bu bölüm için isteğe bağlı yapay zekâ anlatımı devreye girer; sayısal içerik değişmez.*', '');
    L.push('');
  }

  // 9. Sınırlılıklar
  L.push('## 9. Sınırlılıklar ve Uyarılar', '');
  L.push(bullets(result.caveats || []), '');

  // 10. Kaynakça
  L.push('## 10. Kaynakça ve Veri Erişimi', '');
  L.push(mdTable(
    [{ label: 'Veri kaynağı', align: 'left' }, { label: 'Katman / ürün', align: 'left' }, { label: 'Sağlayıcı', align: 'left' }, { label: 'Lisans', align: 'left' }],
    (result.sources || []).map((s) => [s.label, s.layer ? `GIBS: ${s.layer}` : s.product, s.provider, s.license || '—'])
  ), '');
  L.push('- NASA EOSDIS GIBS (Global Imagery Browse Services), WMTS EPSG:3857: https://gibs.earthdata.nasa.gov/');
  L.push('- NASA POWER (MERRA-2 yeniden analizi), aylık T2M API: https://power.larc.nasa.gov/');
  L.push(`- İl sınırı: geoBoundaries gbOpen, Türkiye ADM1 (${PROVINCE.name}, TR-49): https://www.geoboundaries.org/`);
  L.push('- İstatistiksel yöntemler: Theil–Sen eğim kestiricisi, Mann–Kendall eğilim testi (bağlantı ve süreklilik düzeltmeli normal yaklaşımı), alan ağırlıklı betimsel istatistikler.', '');

  // Rapor hakkında
  L.push('---', '');
  L.push('### Rapor Hakkında', '');
  L.push(`- **Rapor motoru:** ${engineBadge}.`);
  L.push(`- Deterministik motor: ${DETERMINISTIC_ENGINE}. Tüm sayısal değerler analiz motoru tarafından gerçek uydu ve iklim verilerinden hesaplanmıştır; örnek veya temsili veri kullanılmamıştır.`);
  L.push('- Renk haritası tabanlı uydu istatistikleri (GIBS karoları) yaklaşık değerlerdir; ham bilimsel veri dosyalarından türetilmiş resmî istatistiklerin yerine geçmez.');
  if (meta.llmError) L.push(`- LLM çağrısı hatası: ${meta.llmError}`);
  L.push('');
  return L.join('\n');
}

/**
 * Rapor üret.
 * @param {object} result Analiz sonucu
 * @returns {Promise<{markdown:string, engine:'llm+deterministik'|'deterministik', model:string|null, llmConfigured:boolean, llmError:string|null, badge:string, generatedAt:string}>}
 */
async function generateReport(result) {
  const info = reportEngineInfo();
  let llm = null;
  let llmError = null;
  if (info.llmConfigured) {
    try {
      llm = await llmNarrative(result, info);
    } catch (e) {
      llmError = e && e.message ? e.message : String(e);
    }
  }
  const markdown = buildDeterministicReport(result, { llm, llmError, info });
  const engine = llm ? 'llm+deterministik' : 'deterministik';
  const badge = llm
    ? `Yapay zekâ anlatımı: ${info.model}${info.provider ? ` (${info.provider})` : ''} + deterministik istatistik motoru`
    : info.llmConfigured && llmError
      ? `Deterministik istatistiksel motor (LLM çağrısı başarısız: ${llmError})`
      : 'Deterministik istatistiksel rapor motoru (LLM yapılandırılmamış; şablon tabanlı)';
  return { markdown, engine, model: llm ? info.model : null, llmConfigured: info.llmConfigured, llmError, badge, generatedAt: new Date().toISOString() };
}

module.exports = { generateReport, reportEngineInfo, buildAssessment, reportEngineBadge: reportEngineInfo };
