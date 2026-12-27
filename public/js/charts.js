// Bağımsız SVG grafik motoru (harici kütüphane yok).
// Grafik tipleri: 'line' (zaman serisi, eğilim doğrusu ve işaretçilerle),
// 'bar' (kısa etiketlerde dikey, uzun etiketlerde yatay gruplu çubuklar).

let chartSeq = 0;

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function num(v, d = 1) {
  if (!Number.isFinite(v)) return '—';
  return Number(v).toLocaleString('tr-TR', { minimumFractionDigits: d, maximumFractionDigits: d }).replace(/^-/, '−');
}

function niceStep(range, target) {
  if (!(range > 0) || !Number.isFinite(range)) return 1;
  const raw = range / Math.max(1, target);
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  const mult = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10;
  return mult * mag;
}

function ticksFor(min, max, count) {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [0, 1];
  if (min === max) {
    const pad = Math.abs(min) > 0 ? Math.abs(min) * 0.1 : 1;
    min -= pad;
    max += pad;
  }
  const step = niceStep(max - min, count);
  const start = Math.ceil(min / step - 1e-9) * step;
  const out = [];
  for (let v = start; v <= max + step * 1e-9; v += step) out.push(Math.round(v / step) * step);
  if (out.length < 2) out.push(out[0] + step);
  return out;
}

function decimalsForTicks(ticks) {
  if (ticks.length < 2) return 0;
  const step = Math.abs(ticks[1] - ticks[0]);
  if (!(step > 0)) return 0;
  return Math.min(3, Math.max(0, Math.ceil(-Math.log10(step) - 1e-9)));
}

function xTickYears(xmin, xmax) {
  const span = xmax - xmin;
  if (span <= 0) return [xmin];
  const step = [1, 2, 5, 10, 20, 50, 100].find((s) => span / s <= 6) || Math.ceil(span / 6);
  const start = Math.ceil(xmin / step - 1e-9) * step;
  const out = [];
  for (let v = start; v <= xmax + 1e-9; v += step) out.push(v);
  return out;
}

function legendHtml(chart) {
  const items = [];
  for (const s of chart.series || []) items.push({ name: s.name, color: s.color || '#38bdf8', dashed: !!s.dashed });
  if (chart.kind === 'line' && chart.trend && Number.isFinite(chart.trend.slope)) {
    items.push({ name: chart.trend.label || 'Eğilim', color: chart.trend.color || '#fbbf24', dashed: true });
  }
  if (!items.length) return '';
  return `<div class="chart-legend">${items
    .map((it) => `<span class="chart-legend-item"><span class="chart-legend-swatch${it.dashed ? ' dashed' : ''}" style="--c:${esc(it.color)}"></span>${esc(it.name)}</span>`)
    .join('')}</div>`;
}

function tipHtmlLine(p, unit, dec) {
  const x = Number.isInteger(p.x) ? String(p.x) : num(p.x, 0);
  return `<strong>${esc(p.seriesName)}</strong><span>${esc(x)} · <b>${esc(num(p.y, dec))}${unit ? ' ' + esc(unit) : ''}</b>${p.note ? `<br><em>${esc(p.note)}</em>` : ''}</span>`;
}

// ---------------- Çizgi grafik ----------------

function buildLine(chart, W) {
  const narrow = W < 490;
  const H = chart.height || (narrow ? 310 : 344);
  const m = { l: narrow ? 44 : 56, r: narrow ? 14 : 20, t: 24, b: narrow ? 34 : 38 };
  const plotW = W - m.l - m.r;
  const plotH = H - m.t - m.b;
  const dec = chart.yDecimals ?? 1;
  const unit = chart.unit || '';
  const series = (chart.series || [])
    .map((s) => ({ ...s, points: (s.points || []).filter((p) => Number.isFinite(Number(p.x)) && Number.isFinite(Number(p.y))).map((p) => ({ ...p, x: Number(p.x), y: Number(p.y) })).sort((a, b) => a.x - b.x) }))
    .filter((s) => s.points.length);
  if (!series.length) return { empty: true, H };

  let xmin = Infinity;
  let xmax = -Infinity;
  let ymin = Infinity;
  let ymax = -Infinity;
  for (const s of series) {
    for (const p of s.points) {
      if (p.x < xmin) xmin = p.x;
      if (p.x > xmax) xmax = p.x;
      if (p.y < ymin) ymin = p.y;
      if (p.y > ymax) ymax = p.y;
    }
  }
  const tr = chart.trend && Number.isFinite(chart.trend.slope) ? chart.trend : null;
  const tx0 = tr ? Math.max(xmin, Number.isFinite(tr.xMin) ? tr.xMin : xmin) : xmin;
  const tx1 = tr ? Math.min(xmax, Number.isFinite(tr.xMax) ? tr.xMax : xmax) : xmax;
  if (tr) {
    const ty0 = tr.slope * tx0 + tr.intercept;
    const ty1 = tr.slope * tx1 + tr.intercept;
    if (Number.isFinite(ty0)) { ymin = Math.min(ymin, ty0); ymax = Math.max(ymax, ty0); }
    if (Number.isFinite(ty1)) { ymin = Math.min(ymin, ty1); ymax = Math.max(ymax, ty1); }
  }
  const yPad = (ymax - ymin || Math.abs(ymax) || 1) * 0.08;
  const yTicks = ticksFor(ymin - yPad, ymax + yPad, narrow ? 4 : 5);
  const y0 = yTicks[0];
  const y1 = yTicks[yTicks.length - 1];
  const yDec = Math.max(decimalsForTicks(yTicks), 0);
  let xd0;
  let xd1;
  if (xmin === xmax) {
    xd0 = xmin - 1;
    xd1 = xmax + 1;
  } else {
    const pad = (xmax - xmin) * 0.035;
    xd0 = xmin - pad;
    xd1 = xmax + pad;
  }
  const sx = (x) => m.l + ((x - xd0) / (xd1 - xd0)) * plotW;
  const sy = (y) => m.t + (1 - (y - y0) / (y1 - y0)) * plotH;

  const parts = [];
  // Izgara ve y ekseni
  for (const t of yTicks) {
    const y = sy(t);
    parts.push(`<line x1="${m.l}" y1="${y.toFixed(1)}" x2="${W - m.r}" y2="${y.toFixed(1)}" class="ch-grid${Math.abs(t) < 1e-9 ? ' zero' : ''}"/>`);
    parts.push(`<text x="${m.l - 8}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" class="ch-axis-text">${esc(num(t, yDec))}</text>`);
  }
  // X ekseni etiketleri (yıl)
  const xt = xTickYears(xmin, xmax);
  const labelCands = [...new Set([...xt, xmin, xmax])].sort((a, b) => a - b);
  const placed = [];
  const minGap = narrow ? 34 : 44;
  for (const v of labelCands) {
    const px = sx(v);
    if (px < m.l - 2 || px > W - m.r + 2) continue;
    if (placed.length && px - placed[placed.length - 1] < minGap) {
      // uç yıl ise ve son etikete çok yakınsa yine de uç yılı tercih et
      if (v === xmax) {
        placed.pop();
        placed.push(px);
      }
      continue;
    }
    placed.push(px);
  }
  parts.push(`<line x1="${m.l}" y1="${m.t + plotH}" x2="${W - m.r}" y2="${m.t + plotH}" class="ch-axis"/>`);
  for (const px of placed) {
    parts.push(`<line x1="${px.toFixed(1)}" y1="${m.t + plotH}" x2="${px.toFixed(1)}" y2="${m.t + plotH + 4}" class="ch-axis"/>`);
    parts.push(`<text x="${px.toFixed(1)}" y="${H - 12}" text-anchor="middle" class="ch-axis-text">${Math.round(px === sx(xmin) ? xmin : px === sx(xmax) ? xmax : (px - m.l) / plotW * (xd1 - xd0) + xd0)}</text>`);
  }
  // x ekseni birimi (küçük)
  if (chart.xUnit) parts.push(`<text x="${W - m.r}" y="${m.t - 8}" text-anchor="end" class="ch-axis-note">${esc(chart.xUnit)}</text>`);
  if (chart.yUnit || unit) parts.push(`<text x="${m.l - 8}" y="${m.t - 9}" text-anchor="end" class="ch-axis-note">${esc(chart.yUnit || unit)}</text>`);

  // Eğilim doğrusu
  if (tr) {
    const a = { x: sx(tx0), y: sy(tr.slope * tx0 + tr.intercept) };
    const b = { x: sx(tx1), y: sy(tr.slope * tx1 + tr.intercept) };
    parts.push(`<line x1="${a.x.toFixed(1)}" y1="${a.y.toFixed(1)}" x2="${b.x.toFixed(1)}" y2="${b.y.toFixed(1)}" stroke="${esc(tr.color || '#fbbf24')}" stroke-width="1.9" stroke-dasharray="7 5" stroke-linecap="round" opacity="0.95"/>`);
    if (tr.label) {
      const above = b.y > m.t + 30;
      const ly = above ? b.y - 9 : b.y + 16;
      const anchor = b.x > W - m.r - 80 ? 'end' : 'middle';
      parts.push(`<text x="${Math.min(b.x, W - m.r - 4).toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="${anchor}" class="ch-trend-label" fill="${esc(tr.color || '#fbbf24')}">${esc(tr.label)}</text>`);
    }
  }

  // Seriler
  const guides = [];
  for (const s of series) {
    const color = s.color || '#38bdf8';
    if (s.points.length > 1) {
      const pts = s.points.map((p) => `${sx(p.x).toFixed(1)},${sy(p.y).toFixed(1)}`).join(' ');
      parts.push(`<polyline points="${pts}" fill="none" stroke="${esc(color)}" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round"${s.dashed ? ' stroke-dasharray="6 5"' : ''}/>`);
    }
    for (const p of s.points) {
      const px = sx(p.x);
      const py = sy(p.y);
      parts.push(`<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="${s.points.length > 32 ? 2.2 : 2.9}" fill="${esc(color)}" stroke="#0a1120" stroke-width="1"/>`);
      guides.push({ px, py, x: p.x, y: p.y, seriesName: s.name, color, note: p.note || '' });
    }
  }
  // İşaretçiler (başlangıç / bitiş)
  for (const mk of chart.markers || []) {
    if (!Number.isFinite(mk.x) || !Number.isFinite(mk.y)) continue;
    const px = sx(mk.x);
    const py = sy(mk.y);
    const c = mk.color || '#38bdf8';
    parts.push(`<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="5.2" fill="none" stroke="${esc(c)}" stroke-width="2.2"/>`);
    const ly = py < m.t + 20 ? py + 20 : py - 11;
    parts.push(`<text x="${px.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="middle" class="ch-marker-label" fill="${esc(c)}">${esc(mk.label)}</text>`);
  }
  const guideId = `ch-guide-${++chartSeq}`;
  parts.push(`<line id="${guideId}" x1="0" y1="${m.t}" x2="0" y2="${m.t + plotH}" class="ch-guide" visibility="hidden"/>`);
  const svg = `<svg class="ch-svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${esc(chart.title || 'Grafik')}">${parts.join('')}</svg>`;
  return {
    svg, H, dec, unit, guides, guideId,
    onMove(evt, svgEl) {
      const rect = svgEl.getBoundingClientRect();
      const sxRatio = W / rect.width;
      const mx = (evt.clientX - rect.left) * sxRatio;
      const my = (evt.clientY - rect.top) * sxRatio;
      let best = null;
      let bd = 40 * 40;
      for (const g of guides) {
        const d = (g.px - mx) ** 2 + (g.py - my) ** 2;
        if (d < bd) { bd = d; best = g; }
      }
      const gl = svgEl.querySelector(`#${guideId}`);
      if (!best) {
        if (gl) gl.setAttribute('visibility', 'hidden');
        return null;
      }
      if (gl) {
        gl.setAttribute('x1', best.px.toFixed(1));
        gl.setAttribute('x2', best.px.toFixed(1));
        gl.setAttribute('visibility', 'visible');
      }
      return { html: tipHtmlLine(best, unit, dec), px: best.px, py: best.py };
    },
    onLeave(svgEl) {
      const gl = svgEl.querySelector(`#${guideId}`);
      if (gl) gl.setAttribute('visibility', 'hidden');
    },
  };
}

// ---------------- Çubuk grafik (dikey / yatay) ----------------

function seriesColor(s, idx) {
  return s.color || ['#38bdf8', '#fbbf24', '#4ade80', '#c084fc'][idx % 4];
}

function wantHorizontal(chart) {
  const cats = chart.categories || [];
  if (!cats.length) return false;
  const maxLen = Math.max(...cats.map((c) => String(c).length));
  return maxLen > 13 || cats.length > 6;
}

function buildHBar(chart, W) {
  const narrow = W < 490;
  const cats = (chart.categories || []).map(String);
  const series = (chart.series || []).map((s, i) => ({ ...s, color: seriesColor(s, i), values: (s.values || []).map((v) => (Number.isFinite(Number(v)) ? Number(v) : 0)) }));
  if (!cats.length || !series.length) return { empty: true, H: 200 };
  const dec = chart.yDecimals ?? 1;
  const unit = chart.unit || '';
  const maxVal = Math.max(1e-9, ...series.flatMap((s) => s.values.filter((v) => Number.isFinite(v))));
  const xTicks = ticksFor(0, maxVal, narrow ? 3 : 4);
  const xMax = xTicks[xTicks.length - 1];
  const tickDec = decimalsForTicks(xTicks);
  const barH = narrow ? 12 : 14;
  const barGap = 4;
  const groupGap = narrow ? 15 : 17;
  const labelW = narrow ? Math.min(128, Math.max(96, W * 0.38)) : Math.min(236, Math.max(150, W * 0.28));
  const m = { l: labelW + 10, r: narrow ? 48 : 60, t: unit ? 24 : 12, b: 30 };
  const plotW = Math.max(40, W - m.l - m.r);
  const groupCore = series.length * barH + (series.length - 1) * barGap;
  const step = groupCore + groupGap;
  const H = m.t + cats.length * step + m.b;
  const sx = (v) => m.l + (Math.max(0, v) / xMax) * plotW;
  const parts = [];
  // Dikey ızgara
  for (const t of xTicks) {
    const x = sx(t);
    parts.push(`<line x1="${x.toFixed(1)}" y1="${m.t}" x2="${x.toFixed(1)}" y2="${m.t + cats.length * step}" class="ch-grid${t === 0 ? ' zero' : ''}"/>`);
    parts.push(`<text x="${x.toFixed(1)}" y="${H - 9}" text-anchor="middle" class="ch-axis-text">${esc(num(t, tickDec))}${t === xTicks[xTicks.length - 1] && unit ? '' : ''}</text>`);
  }
  if (unit) parts.push(`<text x="${W - 4}" y="13" text-anchor="end" class="ch-axis-note">${esc(unit)}</text>`);

  // Uzun kategori etiketlerini iki satıra böl
  const wrapLabel = (text, maxChars) => {
    const words = text.split(/\s+/);
    const lines = [];
    let cur = '';
    for (const w of words) {
      const next = cur ? cur + ' ' + w : w;
      if (next.length > maxChars && cur) { lines.push(cur); cur = w; } else cur = next;
    }
    if (cur) lines.push(cur);
    if (lines.length > 2) {
      lines.length = 2;
      lines[1] = lines[1].length > maxChars - 1 ? lines[1].slice(0, maxChars - 2) + '…' : lines[1];
      if (words.length > 2 && lines[0].length + lines[1].length < text.length - 3) { lines[0] = lines[0].slice(0, Math.max(4, maxChars - 1)) + '…'; }
    }
    return lines;
  };
  const maxChars = Math.max(12, Math.floor((labelW - 6) / (narrow ? 5.7 : 6.2)));

  cats.forEach((cat, ci) => {
    const top = m.t + ci * step;
    const lines = wrapLabel(cat, maxChars);
    const lineH = 12.5;
    const firstY = top + groupCore / 2 - ((lines.length - 1) * lineH) / 2 + 3.8;
    lines.forEach((ln, li) => {
      parts.push(`<text x="${m.l - 9}" y="${(firstY + li * lineH).toFixed(1)}" text-anchor="end" class="ch-cat-label">${esc(ln)}</text>`);
    });
    series.forEach((s, si) => {
      const val = s.values[ci] ?? 0;
      const y = top + si * (barH + barGap);
      const len = Math.max(val > 0 ? 1.5 : 0, sx(val) - m.l);
      const tip = `<strong>${esc(s.name)}</strong><span>${esc(cat)} · <b>${esc(num(val, dec))}${unit ? ' ' + esc(unit) : ''}</b></span>`;
      if (len > 0) {
        parts.push(`<rect x="${m.l}" y="${y}" width="${len.toFixed(1)}" height="${barH}" rx="3" fill="${esc(s.color)}" class="ch-bar" data-tip="${esc(tip)}"/>`);
      } else {
        parts.push(`<rect x="${m.l}" y="${y}" width="8" height="${barH}" rx="2" fill="none" stroke="${esc(s.color)}" stroke-width="1" opacity="0.5" data-tip="${esc(tip)}"/>`);
      }
      const vx = m.l + len + 5;
      if (vx < W - 3) {
        parts.push(`<text x="${vx.toFixed(1)}" y="${(y + barH - 2.5).toFixed(1)}" class="ch-value">${esc(num(val, dec))}</text>`);
      }
    });
  });
  const svg = `<svg class="ch-svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${esc(chart.title || 'Grafik')}">${parts.join('')}</svg>`;
  return { svg, H };
}

function buildVBar(chart, W) {
  const narrow = W < 490;
  const H = chart.height || (narrow ? 300 : 326);
  const m = { l: narrow ? 44 : 52, r: 14, t: 26, b: narrow ? 36 : 38 };
  const plotW = W - m.l - m.r;
  const plotH = H - m.t - m.b;
  const cats = (chart.categories || []).map(String);
  const series = (chart.series || []).map((s, i) => ({ ...s, color: seriesColor(s, i), values: (s.values || []).map((v) => (Number.isFinite(Number(v)) ? Number(v) : 0)) }));
  if (!cats.length || !series.length) return { empty: true, H: 200 };
  const dec = chart.yDecimals ?? 1;
  const unit = chart.unit || '';
  const maxVal = Math.max(1e-9, ...series.flatMap((s) => s.values));
  const yTicks = ticksFor(0, maxVal, narrow ? 4 : 5);
  const yMax = yTicks[yTicks.length - 1];
  const tickDec = decimalsForTicks(yTicks);
  const sy = (v) => m.t + (1 - Math.max(0, v) / yMax) * plotH;
  const band = plotW / cats.length;
  const usable = band * 0.7;
  const barGap = series.length > 1 ? 3 : 0;
  const barW = Math.max(6, Math.min(narrow ? 22 : 32, (usable - barGap * (series.length - 1)) / series.length));
  const groupW = barW * series.length + barGap * (series.length - 1);
  const parts = [];
  const baseY = m.t + plotH;
  for (const t of yTicks) {
    const y = sy(t);
    parts.push(`<line x1="${m.l}" y1="${y.toFixed(1)}" x2="${W - m.r}" y2="${y.toFixed(1)}" class="ch-grid${t === 0 ? ' zero' : ''}"/>`);
    parts.push(`<text x="${m.l - 8}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" class="ch-axis-text">${esc(num(t, Math.max(tickDec, 0)))}</text>`);
  }
  if (unit) parts.push(`<text x="${m.l - 8}" y="${m.t - 10}" text-anchor="end" class="ch-axis-note">${esc(unit)}</text>`);
  const showVals = cats.length * series.length <= (narrow ? 8 : 12) && barW >= 12;
  cats.forEach((cat, ci) => {
    const groupX = m.l + ci * band + (band - groupW) / 2;
    series.forEach((s, si) => {
      const val = s.values[ci] ?? 0;
      const x = groupX + si * (barW + barGap);
      const y = sy(val);
      const h = Math.max(val > 0 ? 1.5 : 0, baseY - y);
      const tip = `<strong>${esc(s.name)}</strong><span>${esc(cat)} · <b>${esc(num(val, dec))}${unit ? ' ' + esc(unit) : ''}</b></span>`;
      if (h > 0) parts.push(`<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="3" fill="${esc(s.color)}" class="ch-bar" data-tip="${esc(tip)}"/>`);
      else parts.push(`<rect x="${x.toFixed(1)}" y="${(baseY - 6).toFixed(1)}" width="${barW.toFixed(1)}" height="6" rx="2" fill="none" stroke="${esc(s.color)}" stroke-width="1" opacity="0.5" data-tip="${esc(tip)}"/>`);
      if (showVals) {
        parts.push(`<text x="${(x + barW / 2).toFixed(1)}" y="${(Math.min(y, baseY - 6) - 5).toFixed(1)}" text-anchor="middle" class="ch-value">${esc(num(val, dec))}</text>`);
      }
    });
    const cx = m.l + ci * band + band / 2;
    parts.push(`<text x="${cx.toFixed(1)}" y="${H - 12}" text-anchor="middle" class="ch-axis-text ch-cat-inline">${esc(cat)}</text>`);
  });
  const svg = `<svg class="ch-svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${esc(chart.title || 'Grafik')}">${parts.join('')}</svg>`;
  return { svg, H };
}

// ---------------- Etkileşim ve yaşam döngüsü ----------------

function attachBarTips(svg, canvas, tip) {
  const move = (evt) => {
    if (evt.pointerType === 'touch' && evt.type === 'pointermove') return;
    const t = evt.target && evt.target.closest ? evt.target.closest('[data-tip]') : null;
    if (!t) { tip.hidden = true; return; }
    tip.innerHTML = t.getAttribute('data-tip');
    tip.hidden = false;
    const cr = canvas.getBoundingClientRect();
    const tw = tip.offsetWidth || 150;
    const x = Math.min(Math.max(evt.clientX - cr.left, tw / 2 + 4), cr.width - tw / 2 - 4);
    const y = Math.max(evt.clientY - cr.top, tip.offsetHeight + 8);
    tip.style.left = `${x}px`;
    tip.style.top = `${y - 10}px`;
  };
  svg.addEventListener('pointermove', move);
  svg.addEventListener('pointerdown', (evt) => {
    move(evt);
    if (evt.pointerType === 'touch') setTimeout(() => { tip.hidden = true; }, 2800);
  });
  svg.addEventListener('pointerleave', () => { tip.hidden = true; });
  svg.addEventListener('pointercancel', () => { tip.hidden = true; });
}

function attachLineTips(svg, canvas, tip, info) {
  const move = (evt) => {
    const res = info.onMove(evt, svg);
    if (!res) { tip.hidden = true; return; }
    tip.innerHTML = res.html;
    tip.hidden = false;
    const cr = canvas.getBoundingClientRect();
    const ratio = cr.width / Number(svg.getAttribute('width') || cr.width || 1);
    const tw = tip.offsetWidth || 150;
    const x = Math.min(Math.max(res.px * ratio, tw / 2 + 4), cr.width - tw / 2 - 4);
    const y = Math.max(res.py * ratio, tip.offsetHeight + 8);
    tip.style.left = `${x}px`;
    tip.style.top = `${y - 8}px`;
  };
  svg.addEventListener('pointermove', move);
  svg.addEventListener('pointerdown', (evt) => {
    move(evt);
    if (evt.pointerType === 'touch') setTimeout(() => { tip.hidden = true; info.onLeave(svg); }, 2800);
  });
  svg.addEventListener('pointerleave', () => { tip.hidden = true; info.onLeave(svg); });
  svg.addEventListener('pointercancel', () => { tip.hidden = true; info.onLeave(svg); });
}

/**
 * Bir kapsayıcıya grafiği çizer. Kapsayıcı görünür olduğunda / yeniden boyutlandığında
 * SVG otomatik olarak yeniden üretilir.
 */
export function renderChart(host, chart) {
  if (!host || !chart) return;
  if (host._chartRO) { try { host._chartRO.disconnect(); } catch (e) { /* yoksay */ } host._chartRO = null; }
  if (host._chartTimer) { clearTimeout(host._chartTimer); host._chartTimer = null; }
  host.innerHTML = `${legendHtml(chart)}<div class="chart-canvas"><div class="chart-tip" hidden></div></div>`;
  host.dataset.chartKind = chart.kind;
  const canvas = host.querySelector('.chart-canvas');
  const tip = host.querySelector('.chart-tip');
  let lastW = 0;

  const draw = (width) => {
    const W = Math.max(280, Math.round(width));
    if (W === lastW) return;
    lastW = W;
    if (chart.kind === 'line') {
      const built = buildLine(chart, W);
      canvas.querySelector('svg')?.remove();
      if (built.empty) {
        canvas.insertAdjacentHTML('afterbegin', '<div class="chart-empty">Bu grafik için gösterilecek veri yok.</div>');
        return;
      }
      canvas.insertAdjacentHTML('afterbegin', built.svg);
      const svg = canvas.querySelector('svg');
      canvas.style.height = 'auto';
      attachLineTips(svg, canvas, tip, built);
    } else {
      const horizontal = wantHorizontal(chart);
      const built = horizontal ? buildHBar(chart, W) : buildVBar(chart, W);
      canvas.querySelector('svg')?.remove();
      if (built.empty) {
        canvas.insertAdjacentHTML('afterbegin', '<div class="chart-empty">Bu grafik için gösterilecek veri yok.</div>');
        return;
      }
      canvas.insertAdjacentHTML('afterbegin', built.svg);
      const svg = canvas.querySelector('svg');
      attachBarTips(svg, canvas, tip);
    }
  };

  const initialW = canvas.clientWidth || 760;
  draw(initialW);
  if (typeof ResizeObserver !== 'undefined') {
    let t = null;
    const ro = new ResizeObserver(() => {
      if (!host.isConnected) { ro.disconnect(); return; }
      const w = canvas.clientWidth;
      if (w < 40) return;
      clearTimeout(t);
      t = setTimeout(() => draw(w), 90);
    });
    ro.observe(canvas);
    host._chartRO = ro;
  } else {
    window.addEventListener('resize', () => {
      if (!host.isConnected) return;
      const w = canvas.clientWidth;
      if (w >= 40) draw(w);
    });
  }
}

export function disposeCharts(container) {
  if (!container) return;
  container.querySelectorAll('.chart-card').forEach((host) => {
    if (host._chartRO) { try { host._chartRO.disconnect(); } catch (e) { /* yoksay */ } host._chartRO = null; }
  });
}
