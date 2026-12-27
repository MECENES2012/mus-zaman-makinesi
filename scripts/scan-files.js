'use strict';
/**
 * data/user/ altındaki yerel harita/veri dosyalarını tarar ve özetler.
 *
 * Kullanım:
 *   npm run scan                -> özet tablo
 *   node scripts/scan-files.js --json   -> ayrıntılı liste (JSON)
 *
 * Dosyalar değiştirilmez; dizin data/user-index.json dosyasına yazılır
 * (sunucunun /api/user-files yanıtı da bu dizini kullanır).
 */
const userdata = require('../src/userdata');

function fmtBytes(b) {
  if (!Number.isFinite(b)) return '—';
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(1)} MB`;
}

(async () => {
  const json = process.argv.includes('--json');
  const idx = await userdata.scanFiles();
  if (json) {
    console.log(JSON.stringify(idx, null, 2));
    return;
  }
  console.log(`\nMUŞ ZAMAN MAKİNESİ — yerel veri taraması (${idx.root})`);
  console.log(`Taranma zamanı: ${idx.scannedAt}`);
  console.log(`Toplam ${idx.summary.total} dosya · görüntü ${idx.summary.imagery} · yan dosya ${idx.summary.sidecars} · haritada gösterilebilir ${idx.summary.viewable} · türle eşleşen ${idx.summary.matched}\n`);
  if (!idx.files.length) {
    console.log('Klasör boş. 50 dosyalık arşivinizi data/user/ klasörüne kopyalayın (veya Veri Yönetimi sekmesinden yükleyin), sonra yeniden tarayın.');
    return;
  }
  for (const f of idx.files) {
    const type = f.typeName || '—';
    const when = f.primaryDate || (f.primaryYear ? String(f.primaryYear) : 'tarihsiz');
    const sat = (f.satellites || []).join(', ') || '—';
    const bands = (f.bands || []).join(', ') || (f.samples ? `${f.samples} bant` : '—');
    const view = f.viewable ? 'HARİTADA' : '—';
    console.log(`• ${f.relPath}  [${f.role}]  ${fmtBytes(f.size)}`);
    console.log(`    Tür: ${type} · Tarih: ${when} · Uydu: ${sat} · Bantlar: ${bands} · ${view}`);
    if (!f.viewable && f.viewReason) console.log(`    Not: ${f.viewReason}`);
  }
  console.log('');
})().catch((e) => {
  console.error('Tarama hatası:', e && e.message ? e.message : e);
  process.exit(1);
});
