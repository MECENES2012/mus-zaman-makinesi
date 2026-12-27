// Leaflet harita katmanı: tek / çift (senkron) harita, NASA GIBS karoları,
// Muş il sınırı, kullanıcı kaplamaları, analiz değişim katmanı ve nokta popup'ları.
// Leaflet global `L` olarak yüklenir (vendor/leaflet/leaflet.js).

const MUS_BOUNDS = [[38.42, 41.02], [39.6, 42.8]];
const MUS_CENTER = [39.0106, 41.9085];
const MAX_BOUNDS = [[36.6, 38.4], [41.5, 45.4]];
const TILE_BOUNDS = [[36.7, 38.5], [41.4, 45.3]];
const INITIAL_ZOOM = 8;
const MAX_ZOOM = 12;

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export class MapView {
  constructor({ mapAEl, mapBEl, onPointClick, onTileActivity }) {
    this.mapAEl = mapAEl;
    this.mapBEl = mapBEl;
    this.onPointClick = onPointClick || (() => {});
    this.onTileActivity = onTileActivity || (() => {});
    this.maps = { A: null, B: null };
    this.panes = {
      A: { tx: null, base: null, boundary: null, mask: null, user: null, analysis: null, popup: null },
      B: { tx: null, base: null, boundary: null, mask: null, user: null, analysis: null, popup: null },
    };
    this._baseStyle = 'data';
    this.boundaryGeo = null;
    this.loading = 0;
    this.errorTimer = null;
    this._syncing = false;
    this._debounce = null;
    this._created = { A: false, B: false };
  }

  _createMap(pane) {
    if (this._created[pane]) return this.maps[pane];
    const el = pane === 'A' ? this.mapAEl : this.mapBEl;
    const map = L.map(el, {
      center: MUS_CENTER,
      zoom: INITIAL_ZOOM,
      minZoom: 6,
      maxZoom: MAX_ZOOM,
      zoomControl: true,
      attributionControl: true,
      maxBounds: MAX_BOUNDS,
      maxBoundsViscosity: 0.6,
      worldCopyJump: false,
      zoomSnap: 0.5,
      wheelPxPerZoomLevel: 90,
      preferCanvas: false,
    });
    map.attributionControl.setPrefix(false);
    map.on('click', (e) => {
      if (e && e.latlng) this.onPointClick(pane, e.latlng);
    });
    this.maps[pane] = map;
    this._created[pane] = true;
    if (this.boundaryGeo) {
      this._drawBoundaryOn(pane);
      if (this._pendingUser && this._pendingUser[pane]) this.setUserOverlay(pane, this._pendingUser[pane]);
    }
    if (this._baseStyle && this._baseStyle !== 'data') this._setBaseOn(pane, this._baseStyle);
    return map;
  }

  /** İlk haritayı oluşturur ve Muş'a yerleşir. */
  init() {
    const a = this._createMap('A');
    this.fitAll();
    // Konteyner boyutu değişince Leaflet'i güncelle
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => {
        clearTimeout(this._resizeTimer);
        this._resizeTimer = setTimeout(() => {
          for (const p of ['A', 'B']) {
            const m = this.maps[p];
            if (m) { try { m.invalidateSize({ pan: false }); } catch (e) { /* yoksay */ } }
          }
        }, 120);
      });
      ro.observe(this.mapAEl);
      if (this.mapBEl) ro.observe(this.mapBEl);
    }
    return a;
  }

  /** B haritasını (karşılaştırma) gerektiğinde oluşturur ve A ile senkronlar. */
  ensurePaneB() {
    if (this.maps.B) return this.maps.B;
    const b = this._createMap('B');
    const a = this.maps.A;
    if (a) b.setView(a.getCenter(), a.getZoom(), { animate: false });
    this._bindSync('A', b);
    this._bindSync('B', a);
    setTimeout(() => { try { b.invalidateSize({ pan: false }); } catch (e) { /* yoksay */ } }, 30);
    return b;
  }

  _bindSync(fromPane, toMap) {
    const from = this.maps[fromPane];
    if (!from || !toMap) return;
    if (from._mzmSyncBound) return;
    from._mzmSyncBound = true;
    from.on('move zoom viewreset', () => {
      if (this._syncing) return;
      if (!this.maps.B || !this.maps.A) return;
      this._syncing = true;
      try {
        toMap.setView(from.getCenter(), from.getZoom(), { animate: false, reset: false });
      } finally {
        this._syncing = false;
      }
    });
  }

  sizeChanged() {
    for (const p of ['A', 'B']) {
      const m = this.maps[p];
      if (m) setTimeout(() => { try { m.invalidateSize({ pan: false }); } catch (e) { /* yoksay */ } }, 30);
    }
  }

  fitAll() {
    for (const p of ['A', 'B']) {
      const m = this.maps[p];
      if (!m) continue;
      try {
        m.invalidateSize({ pan: false });
        m.fitBounds(MUS_BOUNDS, { padding: [16, 16], animate: false });
      } catch (e) { /* yoksay */ }
    }
  }

  // ---------- temel uydu katmanı ----------

  /**
   * @param {'A'|'B'} pane
   * @param {{sourceKey:string,time:string,maxNativeZoom:number,label?:string}} spec
   */
  setTiles(pane, spec) {
    const map = this.maps[pane];
    if (!map) return;
    const key = spec ? `${spec.sourceKey}|${spec.time}|${spec.maxNativeZoom}` : null;
    const st = this.panes[pane];
    if (st.tx && st.tx._mzmKey === key) return;
    if (st.tx) {
      try { map.removeLayer(st.tx); } catch (e) { /* yoksay */ }
      st.tx = null;
    }
    if (!spec) return;
    const layer = L.tileLayer(`/api/tile/${encodeURIComponent(spec.sourceKey)}/${encodeURIComponent(spec.time)}/{z}/{x}/{y}`, {
      minZoom: 6,
      maxZoom: MAX_ZOOM,
      maxNativeZoom: Math.max(6, Math.min(MAX_ZOOM, spec.maxNativeZoom || 8)),
      tileSize: 256,
      bounds: TILE_BOUNDS,
      noWrap: true,
      keepBuffer: 3,
      updateWhenIdle: true,
      updateWhenZooming: false,
      crossOrigin: false,
      attribution: spec.attribution || 'Uydu görüntüsü: NASA EOSDIS GIBS',
      className: 'mzm-tile-layer',
    });
    layer._mzmKey = key;
    layer._mzmPane = pane;
    layer.on('loading', () => this._tileLoading(+1, pane));
    layer.on('load', () => this._tileLoading(-1, pane));
    layer.on('tileerror', () => this._tileError(pane));
    st.tx = layer;
    layer.addTo(map);
    // Sıra: taban harita (varsa) en altta, bilimsel veri katmanı onun üstünde
    try {
      if (st.base) {
        if (st.base.bringToBack) st.base.bringToBack();
        if (layer.bringToFront) layer.bringToFront();
      } else if (layer.bringToBack) {
        layer.bringToBack();
      }
    } catch (e) { /* yoksay */ }
  }

  _tileLoading(delta, pane) {
    if (delta > 0) this.loading = Math.min(12, this.loading + 1);
    else this.loading = Math.max(0, this.loading - 1);
    this.onTileActivity({ loading: this.loading > 0, pane });
  }

  _tileError(pane) {
    this.onTileActivity({ loading: this.loading > 0, pane, error: true });
  }

  // ---------- taban harita türleri (normal / arazi) ----------

  /** style: 'data' (yalnız uydu verisi) | 'osm' (normal) | 'topo' (arazi) */
  setBaseStyle(style) {
    this._baseStyle = style || 'data';
    for (const p of ['A', 'B']) if (this.maps[p]) this._setBaseOn(p, this._baseStyle);
  }

  _setBaseOn(pane, style) {
    const map = this.maps[pane];
    const st = this.panes[pane];
    if (!map) return;
    if (st.base) {
      try { map.removeLayer(st.base); } catch (e) { /* yoksay */ }
      st.base = null;
    }
    if (!style || style === 'data') return;
    const isTopo = style === 'topo';
    const layer = L.tileLayer(`/api/base/${isTopo ? 'topo' : 'osm'}/{z}/{x}/{y}`, {
      minZoom: 6,
      maxZoom: MAX_ZOOM,
      maxNativeZoom: 12,
      tileSize: 256,
      bounds: TILE_BOUNDS,
      noWrap: true,
      keepBuffer: 2,
      updateWhenIdle: true,
      updateWhenZooming: false,
      attribution: isTopo ? 'Arazi haritası: © OpenTopoMap (CC BY-SA)' : 'Normal harita: © OpenStreetMap contributors',
      className: 'mzm-base-layer',
    });
    layer.addTo(map);
    try {
      layer.bringToBack();
      if (st.tx && st.tx.bringToFront) st.tx.bringToFront();
    } catch (e) { /* yoksay */ }
    st.base = layer;
  }

  // ---------- sınır (boundary) ve dış maske ----------

  setBoundary(geo) {
    this.boundaryGeo = geo;
    for (const p of ['A', 'B']) if (this.maps[p]) this._drawBoundaryOn(p);
  }

  _outerRings(geo) {
    const rings = [];
    const feats = geo && geo.type === 'FeatureCollection' ? geo.features : geo && geo.type === 'Feature' ? [geo] : [];
    for (const f of feats || []) {
      const g = f && f.geometry;
      if (!g) continue;
      if (g.type === 'Polygon') rings.push(g.coordinates[0]);
      else if (g.type === 'MultiPolygon') for (const poly of g.coordinates) rings.push(poly[0]);
    }
    return rings.filter((r) => Array.isArray(r) && r.length >= 4);
  }

  _drawBoundaryOn(pane) {
    const map = this.maps[pane];
    const st = this.panes[pane];
    if (!map || !this.boundaryGeo) return;
    if (st.boundary) { try { map.removeLayer(st.boundary); } catch (e) { /* yoksay */ } }
    if (st.mask) { try { map.removeLayer(st.mask); } catch (e) { /* yoksay */ } }

    // Dış maske: il sınırının dışını hafifçe karart
    const holes = this._outerRings(this.boundaryGeo);
    if (holes.length) {
      const outer = [[35.5, 36.5], [35.5, 47.5], [43.0, 47.5], [43.0, 36.5]];
      const mask = L.polygon([outer, ...holes], {
        stroke: false,
        fillColor: '#020610',
        fillOpacity: 0.34,
        interactive: false,
      });
      mask.addTo(map);
      st.mask = mask;
    }

    const layer = L.geoJSON(this.boundaryGeo, {
      interactive: false,
      style: {
        color: '#f8fafc',
        weight: 2.2,
        opacity: 0.95,
        fill: false,
        lineJoin: 'round',
        className: 'mzm-boundary',
      },
    });
    layer.addTo(map);
    st.boundary = layer;
  }

  // ---------- kullanıcı kaplaması ----------

  setUserOverlay(pane, spec) {
    const map = this.maps[pane];
    if (!map) {
      if (!this._pendingUser) this._pendingUser = {};
      this._pendingUser[pane] = spec;
      return;
    }
    const st = this.panes[pane];
    if (st.user) {
      try { map.removeLayer(st.user); } catch (e) { /* yoksay */ }
      st.user = null;
    }
    if (!spec) return;
    const b = spec.bounds; // {south, west, north, east}
    if (!b || ![b.south, b.west, b.north, b.east].every(Number.isFinite)) return;
    const layer = L.imageOverlay(spec.url, [[b.south, b.west], [b.north, b.east]], {
      opacity: spec.opacity ?? 0.88,
      interactive: true,
      alt: spec.name || 'Kullanıcı katmanı',
    });
    layer.on('click', (e) => {
      if (e && e.originalEvent) L.DomEvent.stopPropagation(e.originalEvent);
      const html = `<div class="popup-user"><img src="${esc(spec.url)}" alt=""><div><b>${esc(spec.name || 'Kullanıcı katmanı')}</b><div class="popup-meta">${esc(spec.meta || 'Yerel bilimsel dosya')}</div></div></div><div class="popup-note">Kaynak: data/user (yerel dosyanız; özgün hâli değiştirilmedi).</div>`;
      L.popup({ closeButton: true, maxWidth: 280 }).setLatLng(e.latlng).setContent(html).openOn(map);
    });
    layer.addTo(map);
    if (layer.bringToFront) { try { layer.bringToFront(); } catch (e) { /* yoksay */ } }
    st.user = layer;
  }

  // ---------- analiz değişim katmanı ----------

  /** spec: { dataUrl, bounds: [[s,w],[n,e]], title, opacity } veya null */
  setAnalysisOverlay(pane, spec) {
    const map = this.maps[pane];
    const st = this.panes[pane];
    if (!map) return;
    if (st.analysis) {
      try { map.removeLayer(st.analysis); } catch (e) { /* yoksay */ }
      st.analysis = null;
    }
    if (!spec || !spec.dataUrl || !spec.bounds) return;
    const layer = L.imageOverlay(spec.dataUrl, spec.bounds, {
      opacity: spec.opacity ?? 0.9,
      interactive: false,
      zIndex: 500,
      alt: spec.title || 'Analiz değişim katmanı',
    });
    layer.addTo(map);
    st.analysis = layer;
  }

  setAnalysisOpacity(pane, opacity) {
    const st = this.panes[pane];
    if (st.analysis && st.analysis.setOpacity) st.analysis.setOpacity(opacity);
  }

  // ---------- popup'lar ----------

  openPopup(pane, latlng, html, opts = {}) {
    const map = this.maps[pane];
    if (!map) return null;
    if (this.panes[pane].popup) {
      try { map.closePopup(this.panes[pane].popup); } catch (e) { /* yoksay */ }
    }
    const popup = L.popup({ closeButton: true, maxWidth: opts.maxWidth || 270, minWidth: 170, autoPanPadding: [18, 18], className: opts.className || 'mzm-popup' })
      .setLatLng(latlng)
      .setContent(html);
    popup.openOn(map);
    this.panes[pane].popup = popup;
    popup.on('remove', () => {
      if (this.panes[pane].popup === popup) this.panes[pane].popup = null;
    });
    return popup;
  }

  /** Hâlâ açık olan popup'ın içeriğini günceller (kullanıcı kapattıysa false döner). */
  updatePopup(pane, popup, html) {
    if (!popup) return false;
    const map = this.maps[pane];
    if (!map || this.panes[pane].popup !== popup) return false;
    popup.setContent(html);
    return true;
  }

  closePopup(pane) {
    const map = this.maps[pane];
    const p = this.panes[pane].popup;
    if (map && p) { try { map.closePopup(p); } catch (e) { /* yoksay */ } }
    this.panes[pane].popup = null;
  }

  invalidate() {
    for (const p of ['A', 'B']) {
      const m = this.maps[p];
      if (m) { try { m.invalidateSize({ pan: false }); } catch (e) { /* yoksay */ } }
    }
  }
}
