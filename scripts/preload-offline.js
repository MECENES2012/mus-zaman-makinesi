'use strict';
/**
 * Çevrimdışı karo ön indirmesi (sunucu disk önbelleğini ısıtma).
 *
 * Sunucu çalışırken plandaki karoları arka arkaya indirir; uygulama
 * sunucunun data/cache/tiles/ disk önbelleğinden yararlanmaya devam eder.
 * (Tarayıcı deposuna paket indirme, arayüzdeki Çevrimdışı sekmesinde yapılır.)
 *
 * Kullanım:
 *   npm start   (ayrı terminalde)
 *   node scripts/preload-offline.js --type ndvi --start 1985 --end 2025
 *   node scripts/preload-offline.js --type kar --start 2020 --end 2025 --z 6
 *   node scripts/preload-offline.js --type su --start 2016 --end 2020 --dry-run
 *   --base http://localhost:8090  (varsayılan)
 */
const { TYPES_BY_ID } = require('../src/config');

function parseArgs(argv) {
  const out = { base: process.env.MUS_BASE || 'http://localhost:8090', dryRun: false };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') out.dryRun = true;
    else if (a === '--start') out.start = Number(argv[++i]);
    else if (a === '--end') out.end = Number(argv[++i]);
    else if (a === '--type') out.typeId = argv[++i];
    else if (a === '--z') out.z = Number(argv[++i]);
    else if (a === '--base') out.base = argv[++i];
    else if (a.startsWith('--')) throw new Error(`Bilinmeyen seçenek: ${a}`);
  }
  return out;
}

(async () => {
  let args;
  try { args = parseArgs(process.argv); } catch (e) { console.error(e.message); process.exit(2); }
  if (!args.typeId || !TYPES_BY_ID[args.typeId]) {
    console.error('Geçerli bir --type gerekli:', Object.keys(TYPES_BY_ID).join(', '));
    process.exit(2);
  }
  if (!Number.isInteger(args.start) || !Number.isInteger(args.end) || args.start > args.end) {
    console.error('--start ve --end geçerli yıllar olmalı (başlangıç ≤ bitiş).');
    process.exit(2);
  }
  const q = new URLSearchParams({ typeId: args.typeId, start: String(args.start), end: String(args.end) });
  if (args.z) q.set('z', String(args.z));
  const planUrl = `${args.base}/api/offline/plan?${q.toString()}`;
  let plan;
  try {
    const res = await fetch(planUrl);
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new Error((data && data.error) || `HTTP ${res.status}`);
    plan = data;
  } catch (e) {
    console.error(`Sunucuya ulaşılamadı (${args.base}). Önce "npm start" ile sunucuyu başlatın. Ayrıntı: ${e.message}`);
    process.exit(1);
  }
  console.log(`Plan: ${plan.typeName} · ${plan.start}–${plan.end} · ${plan.count} karo · kaynaklar: ${Object.keys(plan.bySource || {}).join(', ')}`);
  if (args.dryRun) {
    console.log('(--dry-run: indirme yapılmadı)');
    return;
  }
  let done = 0; let failed = 0; let bytes = 0;
  let cursor = 0;
  const tiles = plan.tiles || [];
  const worker = async () => {
    while (cursor < tiles.length) {
      const t = tiles[cursor++];
      try {
        const res = await fetch(args.base + t.url);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const buf = Buffer.from(await res.arrayBuffer());
        bytes += buf.length;
        done++;
      } catch (e) { failed++; }
      if ((done + failed) % 20 === 0 || done + failed === tiles.length) {
        console.log(`  ${done + failed}/${tiles.length} karo (${done} başarılı, ${failed} başarısız)`);
      }
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  console.log(`\nTamamlandı: ${done} karo indirildi (${(bytes / 1024 / 1024).toFixed(1)} MB), ${failed} başarısız.`);
  if (failed) console.log('Not: Başarısız karolar çoğunlukla o tarihte gözlem bulunmayan alanlardır; sunucu bunları önbelleğe almaz.');
})().catch((e) => {
  console.error('Hata:', e && e.message ? e.message : e);
  process.exit(1);
});
