// Küçük, bağımlılıksız Markdown → HTML dönüştürücü (rapor görüntüleme için).
// Desteklenenler: başlıklar, paragraflar, kalın/italik, satır içi kod, bağlantılar,
// alıntılar, numaralı/numarasız listeler, tablolar, yatay çizgi, kod blokları.

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function inline(text) {
  const codes = [];
  let s = esc(text);
  s = s.replace(/`([^`]+)`/g, (m, c) => {
    codes.push(c);
    return `\u0000${codes.length - 1}\u0000`;
  });
  s = s.replace(/\[([^\]]+)\]\(((?:https?:\/\/|mailto:)[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/__([^_]+)__/g, '<strong>$1</strong>');
  s = s.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,;:!?]|$)/g, '$1<em>$2</em>');
  s = s.replace(/\u0000(\d+)\u0000/g, (m, i) => `<code>${codes[Number(i)]}</code>`);
  return s;
}

function splitRow(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells = [];
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\' && s[i + 1] === '|') {
      cur += '|';
      i++;
    } else if (ch === '|') {
      cells.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return cells;
}

function isTableSep(line) {
  if (!line || !line.includes('|')) return false;
  const cells = splitRow(line);
  return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c.trim()));
}

function isBlockStart(lines, i) {
  const l = lines[i];
  if (/^\s*$/.test(l)) return true;
  if (/^#{1,6}\s+/.test(l)) return true;
  if (/^\s*>/.test(l)) return true;
  if (/^\s*([-*+]|\d+[.)])\s+/.test(l)) return true;
  if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(l)) return true;
  if (/^\s*```/.test(l)) return true;
  if (l.includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1])) return true;
  return false;
}

function renderTable(headerLine, sepLine, rows) {
  const head = splitRow(headerLine);
  const aligns = splitRow(sepLine).map((c) => {
    const t = c.trim();
    if (/^:.*:$/.test(t)) return 'center';
    if (/:$/.test(t)) return 'right';
    return 'left';
  });
  const alignAttr = (i) => (aligns[i] && aligns[i] !== 'left' ? ` style="text-align:${aligns[i]}"` : '');
  const th = head.map((c, i) => `<th${alignAttr(i)}>${inline(c)}</th>`).join('');
  const body = rows
    .map((r) => {
      const cells = splitRow(r);
      while (cells.length < head.length) cells.push('');
      return `<tr>${cells.slice(0, head.length).map((c, i) => `<td${alignAttr(i)}>${inline(c)}</td>`).join('')}</tr>`;
    })
    .join('');
  return `<div class="md-table-wrap"><table class="md-table"><thead><tr>${th}</tr></thead><tbody>${body}</tbody></table></div>`;
}

export function renderMarkdown(md) {
  const lines = String(md || '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (/^\s*$/.test(line)) { i++; continue; }

    // Kod bloğu
    if (/^\s*```/.test(line)) {
      const buf = [];
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i])) { buf.push(lines[i]); i++; }
      if (i < lines.length) i++;
      out.push(`<pre class="md-pre"><code>${esc(buf.join('\n'))}</code></pre>`);
      continue;
    }

    // Başlık
    let m = line.match(/^(#{1,6})\s+(.*)$/);
    if (m) {
      const lv = Math.min(6, m[1].length);
      out.push(`<h${lv} class="md-h md-h${lv}">${inline(m[2].replace(/\s+#+\s*$/, ''))}</h${lv}>`);
      i++;
      continue;
    }

    // Yatay çizgi
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      out.push('<hr class="md-hr">');
      i++;
      continue;
    }

    // Alıntı
    if (/^\s*>/.test(line)) {
      const buf = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) {
        buf.push(inline(lines[i].replace(/^\s*>\s?/, '').replace(/\s{2,}$/, '')));
        i++;
      }
      out.push(`<blockquote class="md-quote">${buf.join('<br>')}</blockquote>`);
      continue;
    }

    // Tablo
    if (line.includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      const headerLine = line;
      const sepLine = lines[i + 1];
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes('|') && !/^\s*$/.test(lines[i])) {
        rows.push(lines[i]);
        i++;
      }
      out.push(renderTable(headerLine, sepLine, rows));
      continue;
    }

    // Numarasız liste
    if (/^\s*[-*+]\s+/.test(line)) {
      const items = [];
      let start = i;
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(inline(lines[i].replace(/^\s*[-*+]\s+/, '')));
        i++;
        while (i < lines.length && /^\s{2,}\S/.test(lines[i]) && !/^\s*[-*+]\s+/.test(lines[i])) {
          items[items.length - 1] += ' ' + inline(lines[i].trim());
          i++;
        }
      }
      if (i === start) i++;
      out.push(`<ul class="md-list">${items.map((t) => `<li>${t}</li>`).join('')}</ul>`);
      continue;
    }

    // Numaralı liste
    if (/^\s*\d+[.)]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
        items.push(inline(lines[i].replace(/^\s*\d+[.)]\s+/, '')));
        i++;
      }
      out.push(`<ol class="md-list md-ol">${items.map((t) => `<li>${t}</li>`).join('')}</ol>`);
      continue;
    }

    // Paragraf (satır sonu iki boşluk = <br>)
    const buf = [];
    let hard = [];
    while (i < lines.length && !isBlockStart(lines, i)) {
      const raw = lines[i];
      const isHard = /\s{2,}$/.test(raw);
      buf.push(inline(raw.replace(/\s{2,}$/, '').trim()));
      hard.push(isHard);
      i++;
    }
    if (!buf.length) {
      // Güvenlik: ilerlemeyi garanti et
      out.push(`<p class="md-p">${inline(line)}</p>`);
      i++;
      continue;
    }
    let p = '';
    for (let k = 0; k < buf.length; k++) {
      p += buf[k];
      if (k < buf.length - 1) p += hard[k] ? '<br>' : ' ';
    }
    out.push(`<p class="md-p">${p}</p>`);
  }
  return out.join('\n');
}
