/*
 * Panneau « Déplacements » pour Home Assistant.
 * Carte (Leaflet embarqué) + statistiques par jour, semaine, mois et année.
 */
import * as L from "./leaflet/leaflet.esm.js";

const LEAFLET_CSS = new URL("./leaflet/leaflet.css", import.meta.url).href;
// Doit rester identique à VERSION dans const.py (vérifié par les tests).
const PANEL_VERSION = "1.3.0";
// Nom d'élément propre à cette version du fichier (paramètre ?v= posé par le serveur).
const PANEL_HASH = new URL(import.meta.url).searchParams.get("v");
const PANEL_TAG = PANEL_HASH ? `deplacements-panel-${PANEL_HASH}` : "deplacements-panel";
const compareVersions = (a, b) => {
  const pa = String(a).split(".").map(Number);
  const pb = String(b).split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return Math.sign(d);
  }
  return 0;
};
const STORAGE_PREFIX = "deplacements.";

const PERIODS = [
  { id: "day", label: "Jour" },
  { id: "week", label: "Semaine" },
  { id: "month", label: "Mois" },
  { id: "year", label: "Année" },
];
const MONTH_INITIALS = ["J", "F", "M", "A", "M", "J", "J", "A", "S", "O", "N", "D"];
const MONTH_SHORT = ["janv.", "févr.", "mars", "avr.", "mai", "juin", "juil.", "août", "sept.", "oct.", "nov.", "déc."];
const WEEKDAY_INITIALS = ["L", "M", "M", "J", "V", "S", "D"];

const WMTS =
  "https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&STYLE=normal" +
  "&TILEMATRIXSET=PM&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}";
const BASEMAPS = {
  osm: {
    name: "OpenStreetMap",
    url: "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
    options: {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>',
    },
    darkable: true,
  },
  ign: {
    name: "Plan IGN",
    url: `${WMTS}&LAYER=GEOGRAPHICALGRIDSYSTEMS.PLANIGNV2&FORMAT=image/png`,
    options: {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.ign.fr/" target="_blank" rel="noopener">IGN</a>',
    },
    darkable: true,
  },
  ortho: {
    name: "Photos aériennes IGN",
    url: `${WMTS}&LAYER=ORTHOIMAGERY.ORTHOPHOTOS&FORMAT=image/jpeg`,
    options: {
      maxZoom: 20,
      maxNativeZoom: 19,
      attribution: '&copy; <a href="https://www.ign.fr/" target="_blank" rel="noopener">IGN</a>',
    },
    darkable: false,
  },
};

// ------------------------------------------------------------------ utilitaires
const pad = (n) => String(n).padStart(2, "0");
const parseIso = (s) => {
  const [y, m, d] = s.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d));
};
const toIso = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const addDays = (s, n) => {
  const d = parseIso(s);
  d.setUTCDate(d.getUTCDate() + n);
  return toIso(d);
};
const addMonths = (s, n) => {
  const d = parseIso(s);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + n);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return toIso(d);
};
const weekdayIndex = (s) => (parseIso(s).getUTCDay() + 6) % 7; // 0 = lundi
const periodStart = (period, s) => {
  if (period === "week") return addDays(s, -weekdayIndex(s));
  if (period === "month") return `${s.slice(0, 7)}-01`;
  if (period === "year") return `${s.slice(0, 4)}-01-01`;
  return s;
};
const shiftPeriod = (period, s, n) => {
  if (period === "day") return addDays(s, n);
  if (period === "week") return addDays(s, 7 * n);
  if (period === "month") return addMonths(s, n);
  return addMonths(s, 12 * n);
};
const todayIn = (tz) => {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const get = (t) => parts.find((p) => p.type === t).value;
  return `${get("year")}-${get("month")}-${get("day")}`;
};

const todayFromTs = (ts, tz) => {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(ts * 1000));
  const get = (t) => parts.find((p) => p.type === t).value;
  return `${get("year")}-${get("month")}-${get("day")}`;
};

// « 1 novembre » → « 1er novembre »
const premier = (text) => text.replace(/(^|\s)1(\s)/, "$11er$2");

const NUMBER_FORMATS = {};
const fmtNumber = (value, digits) => {
  NUMBER_FORMATS[digits] ??= new Intl.NumberFormat("fr-FR", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
  return NUMBER_FORMATS[digits].format(value);
};
const fmtDistance = (m) => {
  if (m == null) return "–";
  if (m < 1000) return `${Math.round(m)} m`;
  return `${fmtNumber(m / 1000, m < 100000 ? 1 : 0)} km`;
};
const fmtDuration = (seconds) => {
  if (seconds == null) return "–";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h < 48) return m ? `${h} h ${pad(m)}` : `${h} h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d} j ${h % 24} h` : `${d} j`;
};
const fmtCoords = (lat, lon) => `${fmtNumber(lat, 4)}, ${fmtNumber(lon, 4)}`;
const placeName = (p) => p.name || `Lieu ${fmtCoords(p.lat, p.lon)}`;
const fmtBytes = (b) => {
  if (b == null) return "–";
  if (b < 1e6) return `${fmtNumber(b / 1e3, 0)} Ko`;
  if (b < 1e9) return `${fmtNumber(b / 1e6, 1)} Mo`;
  return `${fmtNumber(b / 1e9, 2)} Go`;
};
const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const storage = {
  get(key, fallback = null) {
    try {
      return window.localStorage.getItem(STORAGE_PREFIX + key) ?? fallback;
    } catch (_e) {
      return fallback;
    }
  },
  set(key, value) {
    try {
      window.localStorage.setItem(STORAGE_PREFIX + key, value);
    } catch (_e) {
      /* stockage indisponible */
    }
  },
};

const palette = (i, n) => `hsl(${Math.round((205 + (i * 360) / n) % 360)} 70% 48%)`;

// ------------------------------------------------------------------ carte de chaleur
// Trois styles au choix, mémorisé sur l'appareil.
const HEAT_STYLES = [
  {
    id: "lines",
    label: "Traces",
    title: "Les rues empruntées, plus vives là où vous passez souvent",
    stops: [[0, "#5e0a7a"], [0.3, "#c2185b"], [0.6, "#f4511e"], [0.85, "#ffb300"], [1, "#fff59d"]],
  },
  {
    id: "hex",
    label: "Grille",
    title: "Hexagones colorés selon le nombre de jours de passage",
    stops: [[0, "#fde0c5"], [0.25, "#facba6"], [0.5, "#f59e72"], [0.75, "#e8590c"], [1, "#a1280b"]],
  },
  {
    id: "blur",
    label: "Taches",
    title: "Densité de passage, façon carte de chaleur classique",
    stops: [[0, "#0000ff"], [0.35, "#00ffff"], [0.55, "#00ff00"], [0.75, "#ffff00"], [1, "#ff0000"]],
  },
];
const heatStyle = (id) => HEAT_STYLES.find((s) => s.id === id) || HEAT_STYLES[0];
const heatGradientCss = (style) =>
  `linear-gradient(to right, ${style.stops.map(([o, c]) => `${c} ${o * 100}%`).join(", ")})`;
const heatPalettes = {};
const getHeatPalette = (style) => {
  if (!heatPalettes[style.id]) {
    const canvas = document.createElement("canvas");
    canvas.width = 256;
    canvas.height = 1;
    const ctx = canvas.getContext("2d");
    const gradient = ctx.createLinearGradient(0, 0, 256, 0);
    style.stops.forEach(([offset, color]) => gradient.addColorStop(offset, color));
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, 256, 1);
    heatPalettes[style.id] = ctx.getImageData(0, 0, 256, 1).data;
  }
  return heatPalettes[style.id];
};
const metersPerPixel = (map) =>
  (40075016.686 * Math.cos((map.getCenter().lat * Math.PI) / 180)) / (256 * 2 ** map.getZoom());
// Niveau 0..255 sur une échelle logarithmique (1 jour → bas, max → haut)
const heatLevel = (value, max) => (max > 1 ? Math.round((Math.log1p(value) / Math.log1p(max)) * 255) : 255);

// Base commune : un canvas de la taille de la carte, redessiné à chaque déplacement.
const HeatCanvas = L.Layer.extend({
  onAdd(map) {
    this._map = map;
    this._canvas = L.DomUtil.create("canvas", "dp-heat leaflet-zoom-hide");
    map.getPane("overlayPane").appendChild(this._canvas);
    map.on("moveend zoomend resize", this._reset, this);
    this._reset();
    return this;
  },
  onRemove(map) {
    map.off("moveend zoomend resize", this._reset, this);
    L.DomUtil.remove(this._canvas);
    this._canvas = null;
  },
  _reset() {
    if (!this._canvas) return;
    const size = this._map.getSize();
    // Rendu net sur les écrans haute densité (plafonné à 2 pour rester rapide)
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    L.DomUtil.setPosition(this._canvas, this._map.containerPointToLayerPoint([0, 0]));
    this._canvas.width = Math.round(size.x * ratio);
    this._canvas.height = Math.round(size.y * ratio);
    this._canvas.style.width = `${size.x}px`;
    this._canvas.style.height = `${size.y}px`;
    if (!size.x || !size.y) return;
    const ctx = this._canvas.getContext("2d", { willReadFrequently: true });
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    this._draw(size, ctx, ratio);
  },
  // Colore un canvas « niveaux » (canal rouge = niveau, alpha = présence)
  _colorize(ctx, style, alphaOf) {
    const { width, height } = ctx.canvas;
    const image = ctx.getImageData(0, 0, width, height);
    const px = image.data;
    const palette = getHeatPalette(style);
    for (let i = 0; i < px.length; i += 4) {
      const alpha = alphaOf(px, i);
      if (!alpha) {
        px[i + 3] = 0;
        continue;
      }
      const j = px[i] * 4;
      px[i] = palette[j];
      px[i + 1] = palette[j + 1];
      px[i + 2] = palette[j + 2];
      px[i + 3] = alpha;
    }
    return image;
  },
});

// Style « Traces » : chaque journée est tracée en un seul trait (ses propres
// chevauchements ne comptent qu'une fois) et ajoute +1 aux pixels touchés.
// La couleur dépend du nombre de jours passés par ce pixel, relatif au maximum
// de la vue (compteur plafonné à 255 jours).
const HeatLinesLayer = HeatCanvas.extend({
  initialize(days, onScale) {
    this._days = days
      .map((lines) => lines.filter((line) => line.length > 1))
      .filter((lines) => lines.length)
      .map((lines) => ({ lines, bounds: L.latLngBounds(lines.flat()) }));
    this._onScale = onScale;
  },
  getBounds() {
    const bounds = L.latLngBounds([]);
    this._days.forEach((day) => bounds.extend(day.bounds));
    return bounds;
  },
  _draw(size, ctx, ratio) {
    const map = this._map;
    const zoom = map.getZoom();
    const view = map.getBounds();
    const { width: W, height: H } = ctx.canvas;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, W, H);
    ctx.restore();
    // « lighter » additionne : rgb(1,1,1) opaque = +1 par jour, sans arrondi d'opacité
    ctx.globalCompositeOperation = "lighter";
    ctx.strokeStyle = "rgb(1, 1, 1)";
    ctx.lineWidth = zoom >= 16 ? 4 : zoom >= 14 ? 3 : zoom >= 11 ? 2.2 : 1.6;
    ctx.lineJoin = ctx.lineCap = "round";
    for (const day of this._days) {
      if (!view.intersects(day.bounds)) continue;
      ctx.beginPath();
      for (const line of day.lines) {
        line.forEach((c, i) => {
          const p = map.latLngToContainerPoint(c);
          if (i) ctx.lineTo(p.x, p.y);
          else ctx.moveTo(p.x, p.y);
        });
      }
      ctx.stroke();
    }
    ctx.globalCompositeOperation = "source-over";
    // Nombre de jours max dans la vue (canal rouge = compteur)
    const counts = ctx.getImageData(0, 0, W, H).data;
    let max = 0;
    for (let i = 0; i < counts.length; i += 4) if (counts[i] > max) max = counts[i];
    const levels = new Uint8Array(256);
    for (let v = 1; v < 256; v++) levels[v] = heatLevel(v, max);
    const image = this._colorize(ctx, heatStyle("lines"), (px, i) => {
      const v = px[i];
      if (!v) return 0;
      px[i] = levels[v];
      return 255;
    });
    // Liseré sombre discret pour détacher les traces du fond de carte
    const tmp = (this._tmp ||= document.createElement("canvas"));
    tmp.width = W;
    tmp.height = H;
    tmp.getContext("2d").putImageData(image, 0, 0);
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, W, H);
    ctx.shadowColor = "rgba(0, 0, 0, 0.55)";
    ctx.shadowBlur = 3 * ratio;
    ctx.drawImage(tmp, 0, 0);
    ctx.restore();
    this._onScale?.(max);
  },
});

// Style « Grille » : hexagones de taille fixe à l'écran (au moins une cellule
// de calcul), colorés par le plus grand nombre de jours de passage qu'ils contiennent.
const HeatHexLayer = HeatCanvas.extend({
  initialize(cells, max, cellMeters) {
    this._cells = cells;
    this._max = Math.max(1, max);
    this._cellMeters = cellMeters;
  },
  getBounds() {
    return L.latLngBounds(this._cells.map((c) => [c[0], c[1]]));
  },
  _draw(size, ctx) {
    const map = this._map;
    const r = Math.max(8, (this._cellMeters / metersPerPixel(map)) * 0.75);
    const w = Math.sqrt(3) * r;
    const h = 1.5 * r;
    const bins = new Map();
    for (const c of this._cells) {
      const p = map.latLngToContainerPoint([c[0], c[1]]);
      if (p.x < -w || p.y < -w || p.x > size.x + w || p.y > size.y + w) continue;
      // Hexagone le plus proche parmi les candidats voisins (lignes décalées)
      const row0 = Math.round(p.y / h);
      let best = null;
      let bestDist = Infinity;
      for (let row = row0 - 1; row <= row0 + 1; row++) {
        const shift = row & 1 ? w / 2 : 0;
        const col = Math.round((p.x - shift) / w);
        const cx = col * w + shift;
        const cy = row * h;
        const dist = (cx - p.x) ** 2 + (cy - p.y) ** 2;
        if (dist < bestDist) {
          bestDist = dist;
          best = [`${row},${col}`, cx, cy];
        }
      }
      const current = bins.get(best[0]);
      if (!current || c[2] > current[2]) bins.set(best[0], [best[1], best[2], c[2]]);
    }
    const palette = getHeatPalette(heatStyle("hex"));
    const corners = [...Array(6)].map((_, i) => {
      const a = Math.PI / 6 + (i * Math.PI) / 3;
      return [(r - 0.6) * Math.cos(a), (r - 0.6) * Math.sin(a)];
    });
    ctx.lineWidth = 0.8;
    ctx.strokeStyle = "rgba(90, 30, 5, 0.35)";
    for (const [x, y, v] of bins.values()) {
      const j = heatLevel(v, this._max) * 4;
      ctx.beginPath();
      corners.forEach(([dx, dy]) => ctx.lineTo(x + dx, y + dy));
      ctx.closePath();
      ctx.fillStyle = `rgba(${palette[j]}, ${palette[j + 1]}, ${palette[j + 2]}, 0.9)`;
      ctx.fill();
      ctx.stroke();
    }
  },
});

// Style « Taches » : densité additive (façon carte de chaleur classique).
const HeatBlurLayer = HeatCanvas.extend({
  initialize(cells, max, cellMeters) {
    this._cells = cells;
    this._max = Math.max(1, max);
    this._cellMeters = cellMeters;
  },
  getBounds() {
    return L.latLngBounds(this._cells.map((c) => [c[0], c[1]]));
  },
  _draw(size, ctx) {
    const map = this._map;
    const radius = Math.max(10, Math.min(30, (this._cellMeters / metersPerPixel(map)) * 0.9));
    const d = Math.ceil(radius * 4);
    // Tache floue (ombre d'un disque dessiné hors champ)
    const stamp = document.createElement("canvas");
    stamp.width = stamp.height = d;
    const s = stamp.getContext("2d");
    s.shadowOffsetX = s.shadowOffsetY = d * 2;
    s.shadowBlur = radius;
    s.shadowColor = "#000";
    s.beginPath();
    s.arc(d / 2 - d * 2, d / 2 - d * 2, radius, 0, 2 * Math.PI);
    s.fill();
    // Regroupement par cases de 4 px (maximum) pour ne pas sur-empiler
    const step = 4;
    const grid = new Map();
    for (const c of this._cells) {
      const p = map.latLngToContainerPoint([c[0], c[1]]);
      if (p.x < -d || p.y < -d || p.x > size.x + d || p.y > size.y + d) continue;
      const key = `${Math.floor(p.x / step)},${Math.floor(p.y / step)}`;
      const current = grid.get(key);
      if (!current || c[2] > current[2]) grid.set(key, [p.x, p.y, c[2]]);
    }
    for (const [x, y, v] of grid.values()) {
      ctx.globalAlpha = Math.min(1, 0.08 + (0.35 * heatLevel(v, this._max)) / 255);
      ctx.drawImage(stamp, x - d / 2, y - d / 2);
    }
    ctx.globalAlpha = 1;
    const image = this._colorize(ctx, heatStyle("blur"), (px, i) => {
      const a = px[i + 3];
      if (!a) return 0;
      px[i] = a;
      return Math.min(255, 60 + a);
    });
    ctx.putImageData(image, 0, 0);
  },
});

// Bouton « Chaleur » sur la carte
const HeatControl = L.Control.extend({
  options: { position: "topright" },
  initialize(onToggle) {
    this._onToggle = onToggle;
  },
  onAdd() {
    const bar = L.DomUtil.create("div", "leaflet-bar dp-heat-ctrl");
    const button = L.DomUtil.create("a", "", bar);
    button.href = "#";
    button.setAttribute("role", "button");
    button.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${ICON_FIRE}"/></svg><span>Chaleur</span>`;
    L.DomEvent.disableClickPropagation(bar);
    L.DomEvent.on(button, "click", (ev) => {
      L.DomEvent.preventDefault(ev);
      if (!button.classList.contains("disabled")) this._onToggle();
    });
    this._button = button;
    return bar;
  },
  setState(active, enabled) {
    if (!this._button) return;
    this._button.classList.toggle("active", active && enabled);
    this._button.classList.toggle("disabled", !enabled);
    this._button.setAttribute("aria-pressed", String(active && enabled));
    this._button.title = !enabled
      ? "Carte de chaleur : disponible pour les vues semaine, mois et année"
      : active
        ? "Revenir aux traces"
        : "Afficher la carte de chaleur (jours de passage)";
  },
});

// Légende de la carte de chaleur, avec le choix du style
const HeatLegend = L.Control.extend({
  options: { position: "bottomright" },
  initialize(onStyle) {
    this._onStyle = onStyle;
    this._state = {};
  },
  onAdd() {
    this._div = L.DomUtil.create("div", "dp-heat-legend");
    L.DomEvent.disableClickPropagation(this._div);
    L.DomEvent.disableScrollPropagation(this._div);
    L.DomEvent.on(this._div, "click", (ev) => {
      const button = ev.target.closest("[data-heat-style]");
      if (button && button.dataset.heatStyle !== this._state.style) this._onStyle(button.dataset.heatStyle);
    });
    this._paint();
    return this._div;
  },
  update(state) {
    this._state = { ...this._state, ...state };
    this._paint();
  },
  _paint() {
    if (!this._div || !this._state.style) return;
    const { style: id, max = 0, days = 0 } = this._state;
    const style = heatStyle(id);
    const buttons = HEAT_STYLES.map(
      (s) =>
        `<button type="button" data-heat-style="${s.id}" class="${s.id === id ? "active" : ""}"` +
        ` aria-pressed="${s.id === id}" title="${escapeHtml(s.title)}">${s.label}</button>`,
    ).join("");
    let title = "Jours de passage";
    let scale;
    if (id === "blur") {
      title = "Densité de passage";
      scale = "<span>faible</span><span>forte</span>";
    } else if (!max) {
      scale = `<span>Aucune trace dans cette vue</span>`;
    } else {
      const mid = Math.max(1, Math.round(Math.expm1(Math.log1p(max) / 2)));
      scale = `<span>1</span>${max > 2 ? `<span>${mid}</span>` : ""}<span>${max}</span>`;
    }
    if (id === "lines") title += " <small>(dans la vue)</small>";
    this._div.innerHTML = `<div class="styles" role="group" aria-label="Style de la carte de chaleur">${buttons}</div>
      <div class="t">${title}</div>
      <div class="bar" style="background:${heatGradientCss(style)}"></div>
      <div class="scale">${scale}</div>
      <div class="n">sur ${days} jour${days > 1 ? "s" : ""} avec trajet${days > 1 ? "s" : ""}</div>
      <div class="n">Touchez « Chaleur » pour revoir les trajets</div>`;
  },
});

// ------------------------------------------------------------------ styles
const STYLE = `
:host {
  display: flex;
  flex-direction: column;
  height: 100%;
  background: var(--primary-background-color, #fafafa);
  color: var(--primary-text-color, #212121);
  font-family: var(--ha-font-family-body, var(--paper-font-body1_-_font-family, Roboto, sans-serif));
  -webkit-font-smoothing: antialiased;
  --dp-accent: var(--primary-color, #03a9f4);
  --dp-card: var(--card-background-color, var(--ha-card-background, #fff));
  --dp-border: var(--divider-color, rgba(0, 0, 0, 0.12));
  --dp-muted: var(--secondary-text-color, #727272);
  --dp-radius: var(--ha-card-border-radius, 12px);
}
* { box-sizing: border-box; }
button, select, input { font: inherit; color: inherit; }

.header {
  flex: none;
  display: flex;
  align-items: center;
  gap: 12px;
  height: var(--header-height, 56px);
  padding: 0 12px 0 16px;
  background: var(--app-header-background-color, var(--primary-color, #03a9f4));
  color: var(--app-header-text-color, #fff);
  border-bottom: var(--app-header-border-bottom, none);
}
.header .title { flex: 1; font-size: 20px; font-weight: 400; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.menu { display: none; background: none; border: 0; padding: 8px; margin-left: -8px; cursor: pointer; color: inherit; border-radius: 50%; }
:host([narrow]) .menu { display: inline-flex; }
.menu svg { width: 24px; height: 24px; fill: currentColor; }
.entity-wrap { position: relative; display: inline-flex; align-items: center; max-width: 45vw; }
.entity-wrap[hidden] { display: none; }
.entity {
  width: 100%;
  padding: 6px 30px 6px 12px;
  border-radius: 8px;
  border: 1px solid color-mix(in srgb, currentColor 35%, transparent);
  background: color-mix(in srgb, currentColor 8%, transparent);
  color: inherit;
  appearance: none;
  -webkit-appearance: none;
  cursor: pointer;
  text-overflow: ellipsis;
}
.entity option { color: var(--primary-text-color, #212121); background: var(--dp-card); }
.entity-wrap svg { position: absolute; right: 8px; width: 18px; height: 18px; fill: currentColor; pointer-events: none; }

.content { flex: 1; overflow: auto; padding: 16px; display: flex; flex-direction: column; gap: 16px; }
:host([narrow]) .content { padding: 12px; gap: 12px; }

.toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 16px; }
.tabs { display: inline-flex; background: var(--dp-card); border: 1px solid var(--dp-border); border-radius: 999px; padding: 3px; }
.tabs button {
  border: 0; background: none; padding: 6px 14px; border-radius: 999px; cursor: pointer;
  color: var(--dp-muted); font-weight: 500; transition: background 0.15s, color 0.15s;
}
.tabs button[aria-selected="true"] { background: var(--dp-accent); color: var(--text-primary-color, #fff); }
.nav { display: inline-flex; align-items: center; gap: 4px; flex: 1; min-width: 220px; }
.nav .label { flex: 1; text-align: center; font-size: 17px; font-weight: 500; }
.icon-btn {
  display: inline-flex; align-items: center; justify-content: center;
  width: 36px; height: 36px; border-radius: 50%; border: 1px solid var(--dp-border);
  background: var(--dp-card); cursor: pointer;
}
.icon-btn:disabled { opacity: 0.35; cursor: default; }
.icon-btn svg { width: 20px; height: 20px; fill: currentColor; }
.actions { display: inline-flex; align-items: center; gap: 8px; }
.btn {
  border: 1px solid var(--dp-border); background: var(--dp-card); border-radius: 999px;
  padding: 6px 14px; cursor: pointer; font-weight: 500; white-space: nowrap;
}
.btn:disabled { opacity: 0.5; cursor: default; }
.picker {
  border: 1px solid var(--dp-border); background: var(--dp-card); border-radius: 999px;
  padding: 5px 12px; color-scheme: light dark;
}
:host([narrow]) .nav { order: -1; flex-basis: 100%; }
:host([narrow]) .tabs { flex: 1; }
:host([narrow]) .tabs button { flex: 1; padding: 6px 4px; }
:host([narrow]) .actions { flex-basis: 100%; min-width: 0; justify-content: flex-end; flex-wrap: wrap; gap: 6px; }
:host([narrow]) .picker { flex: 1 1 0; min-width: 0; width: 0; padding: 5px 8px; }
:host([narrow]) .btn.today { padding: 6px 10px; }
.btn.iconable { display: inline-flex; align-items: center; gap: 6px; }
.btn.iconable svg { display: none; width: 18px; height: 18px; fill: currentColor; }
:host([narrow]) .btn.iconable { padding: 6px 9px; }
:host([narrow]) .btn.iconable svg { display: block; }
:host([narrow]) .btn.iconable .lbl { display: none; }

.banner {
  border-radius: var(--dp-radius); padding: 10px 14px; font-size: 14px;
  background: color-mix(in srgb, var(--warning-color, #ff9800) 18%, var(--dp-card));
  border: 1px solid var(--warning-color, #ff9800);
}
.banner[hidden] { display: none; }
.cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; }
.card {
  background: var(--dp-card); border-radius: var(--dp-radius); border: 1px solid var(--dp-border);
  box-shadow: var(--ha-card-box-shadow, none); padding: 12px 16px; min-width: 0;
}
.card .label { color: var(--dp-muted); font-size: 13px; }
.card .value { font-size: 24px; font-weight: 500; margin-top: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.card .sub { color: var(--dp-muted); font-size: 12px; margin-top: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
:host([narrow]) .cards { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
:host([narrow]) .card .value { font-size: 20px; }

.layout { display: grid; grid-template-columns: minmax(0, 1.7fr) minmax(300px, 1fr); gap: 16px; align-items: start; }
@media (max-width: 1000px) { .layout { grid-template-columns: minmax(0, 1fr); } }
.map-wrap {
  position: relative; border-radius: var(--dp-radius); overflow: hidden;
  border: 1px solid var(--dp-border); background: var(--dp-card);
  height: max(420px, calc(100vh - 300px));
}
@media (max-width: 1000px) { .map-wrap { height: 55vh; min-height: 320px; } }
.map { position: absolute; inset: 0; width: 100%; height: 100%; }
.overlay {
  position: absolute; inset: 0; display: none; align-items: center; justify-content: center;
  z-index: 1000; pointer-events: none;
}
.overlay.show { display: flex; }
.overlay span {
  background: var(--dp-card); border: 1px solid var(--dp-border); border-radius: 999px;
  padding: 8px 16px; box-shadow: 0 2px 8px rgba(0, 0, 0, 0.15); color: var(--dp-muted);
}
.side { display: flex; flex-direction: column; gap: 16px; min-width: 0; }
.section { background: var(--dp-card); border: 1px solid var(--dp-border); border-radius: var(--dp-radius); padding: 14px 16px; }
.section h3 { margin: 0 0 10px; font-size: 15px; font-weight: 500; display: flex; justify-content: space-between; gap: 8px; }
.section h3 small { color: var(--dp-muted); font-weight: 400; font-size: 12px; }
.empty { color: var(--dp-muted); font-size: 14px; }
.error { color: var(--error-color, #db4437); }

.chart { display: flex; align-items: stretch; gap: 2px; height: 150px; }
.chart .col { flex: 1; display: flex; flex-direction: column; min-width: 0; cursor: pointer; }
.chart .col.nolink { cursor: default; }
.chart .area { flex: 1; display: flex; align-items: flex-end; border-radius: 3px; }
.chart .col:hover .area { background: rgba(127, 127, 127, 0.08); }
.chart .fill { width: 100%; min-height: 0; border-radius: 3px 3px 0 0; background: var(--dp-accent); }
.chart .fill.zero { min-height: 1px; background: var(--dp-border); }
.chart .fill.future { min-height: 1px; background: transparent; }
.chart .lbl { height: 18px; line-height: 18px; text-align: center; font-size: 11px; color: var(--dp-muted); overflow: visible; white-space: nowrap; }

.calendar { width: 100%; height: auto; display: block; }
.calendar rect.day { cursor: pointer; }
.calendar rect.day:hover { stroke: var(--primary-text-color); stroke-width: 1; }
.calendar text { font-size: 9px; fill: var(--dp-muted); }
.legend { display: flex; align-items: center; justify-content: flex-end; gap: 4px; font-size: 11px; color: var(--dp-muted); margin-top: 6px; }
.legend i { width: 10px; height: 10px; border-radius: 2px; display: inline-block; }

.timeline { display: flex; flex-direction: column; }
.tl { display: flex; gap: 12px; align-items: stretch; min-height: 44px; }
.tl .rail { position: relative; width: 16px; flex: none; display: flex; justify-content: center; }
.tl .rail::before { content: ""; position: absolute; top: 0; bottom: 0; width: 2px; background: var(--dp-border); }
.tl:first-child .rail::before { top: 50%; }
.tl:last-child .rail::before { bottom: 50%; }
.tl .dot { position: relative; align-self: center; width: 14px; height: 14px; border-radius: 50%; background: #ff9800; border: 2px solid var(--dp-card); box-shadow: 0 0 0 1px #ff9800; }
.tl.move .dot { width: 8px; height: 8px; background: var(--dp-accent); box-shadow: none; }
.tl .body { padding: 6px 0; min-width: 0; flex: 1; }
.tl.stop .body { cursor: pointer; }
.tl .t1 { font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.tl.move .t1 { font-weight: 400; color: var(--dp-muted); }
.tl .t2 { font-size: 12px; color: var(--dp-muted); }

.places { display: flex; flex-direction: column; gap: 8px; }
.place { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 2px 8px; cursor: pointer; }
.place .name { font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.place .name.unnamed { font-weight: 400; color: var(--dp-muted); }
.place .meta { color: var(--dp-muted); font-size: 12px; text-align: right; white-space: nowrap; }
.place .bar { grid-column: 1 / -1; height: 4px; border-radius: 2px; background: var(--dp-border); overflow: hidden; }
.place .bar i { display: block; height: 100%; background: #8e24aa; border-radius: 2px; }

/* Fenêtre « Données » */
.modal {
  position: fixed; inset: 0; z-index: 2000; display: flex; align-items: center; justify-content: center;
  background: rgba(0, 0, 0, 0.45); padding: 16px;
}
.modal[hidden] { display: none; }
.dialog {
  width: min(560px, 100%); max-height: calc(100% - 32px); overflow: auto;
  background: var(--dp-card); color: var(--primary-text-color); border-radius: 16px;
  box-shadow: 0 10px 40px rgba(0, 0, 0, 0.35);
}
.dlg-head { display: flex; align-items: center; justify-content: space-between; padding: 16px 16px 4px 20px; }
.dlg-head h2 { margin: 0; font-size: 20px; font-weight: 500; }
.dlg-head .icon-btn { border: 0; background: none; }
.dlg-body { padding: 4px 20px 20px; display: flex; flex-direction: column; gap: 14px; }
.dlg-body h3 { margin: 6px 0 0; font-size: 15px; font-weight: 500; }
.stat-line { display: flex; justify-content: space-between; gap: 12px; padding: 8px 0; border-bottom: 1px solid var(--dp-border); }
.stat-line:last-child { border-bottom: 0; }
.stat-line .who { font-weight: 500; }
.stat-line .det { color: var(--dp-muted); font-size: 13px; text-align: right; }
.total { display: flex; justify-content: space-between; align-items: baseline; padding: 12px 14px; border-radius: 12px; background: color-mix(in srgb, var(--dp-accent) 10%, transparent); }
.total b { font-size: 22px; font-weight: 500; }
.total span { color: var(--dp-muted); font-size: 13px; }
.form-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.form-row label { min-width: 150px; color: var(--dp-muted); font-size: 14px; }
.form-row input, .form-row select {
  flex: 1; min-width: 160px; border: 1px solid var(--dp-border); background: var(--dp-card);
  border-radius: 8px; padding: 7px 10px; color-scheme: light dark;
}
.hint { margin: 0; color: var(--dp-muted); font-size: 13px; }
.btn.danger { background: var(--error-color, #db4437); border-color: transparent; color: #fff; }
.btn.danger:disabled { opacity: 0.5; }
.confirm-box { border: 1px solid var(--error-color, #db4437); border-radius: 12px; padding: 12px 14px; display: flex; flex-direction: column; gap: 10px; }
.confirm-box .row { display: flex; gap: 8px; justify-content: flex-end; flex-wrap: wrap; }
.result-ok { color: var(--success-color, #43a047); font-weight: 500; }

/* Carte de chaleur */
.dp-heat { pointer-events: none; opacity: 0.9; }
.dp-heat-ctrl a {
  width: auto !important; display: flex !important; align-items: center; gap: 4px;
  padding: 0 10px; font-weight: 500; font-size: 13px; color: #333; text-decoration: none;
}
.dp-heat-ctrl svg { width: 16px; height: 16px; fill: #e65100; }
.dp-heat-ctrl a.active { background: #e65100; color: #fff; }
.dp-heat-ctrl a.active svg { fill: #fff; }
.dp-heat-ctrl a.disabled { opacity: 0.45; cursor: default; }
.dp-heat-legend {
  background: var(--dp-card); color: var(--primary-text-color); border-radius: 8px;
  padding: 6px 10px; box-shadow: 0 1px 5px rgba(0, 0, 0, 0.3); font-size: 11px; min-width: 150px;
}
.dp-heat-legend .t { font-weight: 500; margin-bottom: 4px; }
.dp-heat-legend .bar { height: 8px; border-radius: 4px; }
.dp-heat-legend .scale { display: flex; justify-content: space-between; margin-top: 2px; }
.dp-heat-legend .n { color: var(--dp-muted); margin-top: 2px; }
.dp-heat-legend small { font-weight: 400; color: var(--dp-muted); }
.dp-heat-legend .styles {
  display: flex; gap: 2px; margin-bottom: 6px; padding: 2px; border-radius: 7px;
  background: var(--secondary-background-color, rgba(0, 0, 0, 0.06));
}
.dp-heat-legend .styles button {
  flex: 1; border: 0; background: transparent; padding: 5px 8px; border-radius: 5px;
  font-size: 12px; cursor: pointer; color: inherit; white-space: nowrap;
}
.dp-heat-legend .styles button.active { background: #e65100; color: #fff; font-weight: 500; }
:host([dark]) .dp-heat-ctrl a:not(.active) { background: var(--dp-card); color: var(--primary-text-color); }
:host([dark]) .dp-heat-ctrl a.active { background: #e65100; color: #fff; }

/* Carte */
.leaflet-container { font: inherit; background: var(--secondary-background-color, #e5e3df); }
:host([dark]) .leaflet-layer.dp-darkable { filter: invert(1) hue-rotate(180deg) brightness(0.92) contrast(0.88) saturate(0.7); }
:host([dark]) .leaflet-control-layers, :host([dark]) .leaflet-bar a, :host([dark]) .leaflet-popup-content-wrapper, :host([dark]) .leaflet-popup-tip {
  background: var(--dp-card); color: var(--primary-text-color);
}
:host([dark]) .leaflet-control-attribution { background: rgba(0, 0, 0, 0.55); color: #ddd; }
:host([dark]) .leaflet-control-attribution a { color: #9cf; }
.leaflet-popup-content { margin: 10px 14px; line-height: 1.45; }
.leaflet-popup-content b { font-weight: 500; }
.popup-btn {
  margin-top: 6px; border: 0; border-radius: 999px; padding: 4px 12px; cursor: pointer;
  background: var(--dp-accent); color: var(--text-primary-color, #fff);
}
`;

const ICON_FIRE =
  "M17.66 11.2C17.43 10.9 17.15 10.64 16.89 10.38C16.22 9.78 15.46 9.35 14.82 8.72C13.33 7.26 13 4.85 13.95 3C13 3.23 12.17 3.75 11.46 4.32C8.87 6.4 7.85 10.07 9.07 13.22C9.11 13.32 9.15 13.42 9.15 13.55C9.15 13.77 9 13.97 8.8 14.05C8.57 14.15 8.33 14.09 8.14 13.93C8.08 13.88 8.04 13.83 8 13.76C6.87 12.33 6.69 10.28 7.45 8.64C5.78 10 4.87 12.3 5 14.47C5.06 14.97 5.12 15.47 5.29 15.97C5.43 16.57 5.7 17.17 6 17.7C7.08 19.43 8.95 20.67 10.96 20.92C13.1 21.19 15.39 20.8 17.03 19.32C18.86 17.66 19.5 15 18.56 12.72L18.43 12.46C18.22 12 17.66 11.2 17.66 11.2Z";
const ICONS = {
  menu: "M3,6H21V8H3V6M3,11H21V13H3V11M3,16H21V18H3V16Z",
  prev: "M15.41,16.58L10.83,12L15.41,7.41L14,6L8,12L14,18L15.41,16.58Z",
  next: "M8.59,16.58L13.17,12L8.59,7.41L10,6L16,12L10,18L8.59,16.58Z",
  down: "M7,10L12,15L17,10H7Z",
  database:
    "M12,3C7.58,3 4,4.79 4,7C4,9.21 7.58,11 12,11C16.42,11 20,9.21 20,7C20,4.79 16.42,3 12,3M4,9V12C4,14.21 7.58,16 12,16C16.42,16 20,14.21 20,12V9C20,11.21 16.42,13 12,13C7.58,13 4,11.21 4,9M4,14V17C4,19.21 7.58,21 12,21C16.42,21 20,19.21 20,17V14C20,16.21 16.42,18 12,18C7.58,18 4,16.21 4,14Z",
  download: "M5,20H19V18H5M19,9H15V3H9V9H5L12,16L19,9Z",
  close: "M19,6.41L17.59,5L12,10.59L6.41,5L5,6.41L10.59,12L5,17.59L6.41,19L12,13.41L17.59,19L19,17.59L13.41,12L19,6.41Z",
};
const svgIcon = (path) => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${path}"/></svg>`;

// ------------------------------------------------------------------ panneau
class DeplacementsPanel extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._period = PERIODS.some((p) => p.id === storage.get("period")) ? storage.get("period") : "day";
    this._heatMode = storage.get("heat") === "1";
    this._heatData = null;
    this._heatLayer = null;
    this._heatStyle = heatStyle(storage.get("heatStyle")).id;
    this._keepView = false;
    this._date = null;
    this._entity = null;
    this._entities = [];
    this._data = null;
    this._request = 0;
    this._stopMarkers = [];
    this._placeMarkers = [];
  }

  // Propriétés fournies par Home Assistant
  set hass(hass) {
    this._hass = hass;
    // Home Assistant fournit hass avant d'insérer le panneau dans la page :
    // la carte ne peut être créée qu'une fois le panneau affiché.
    if (!this._els) {
      if (this.isConnected) this._init();
    } else {
      this._syncTheme();
    }
  }
  get hass() {
    return this._hass;
  }
  set narrow(value) {
    this._narrow = !!value;
    this.toggleAttribute("narrow", this._narrow);
    this._invalidateMapSoon();
  }
  get narrow() {
    return this._narrow;
  }
  set panel(value) {
    this._panel = value;
  }
  get panel() {
    return this._panel;
  }
  set route(value) {
    this._route = value;
  }
  get route() {
    return this._route;
  }

  connectedCallback() {
    if (this._hass && !this._els) this._init();
    else this._invalidateMapSoon();
  }

  disconnectedCallback() {
    if (this._onKeyDown) window.removeEventListener("keydown", this._onKeyDown);
  }

  // ---------------------------------------------------------------- initialisation
  get _tz() {
    return this._hass?.config?.time_zone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  }

  _init() {
    this._date = todayIn(this._tz);
    this._renderSkeleton();
    this._syncTheme();
    this._createMap();
    this._loadConfig();
  }

  _renderSkeleton() {
    const root = this.shadowRoot;
    root.innerHTML = `
      <link rel="stylesheet" href="${LEAFLET_CSS}">
      <style>${STYLE}</style>
      <div class="header">
        <button class="menu" title="Menu">${svgIcon(ICONS.menu)}</button>
        <div class="title">Déplacements</div>
        <span class="entity-wrap" hidden><select class="entity" aria-label="Personne"></select>${svgIcon(ICONS.down)}</span>
      </div>
      <div class="content">
        <div class="banner" hidden></div>
        <div class="toolbar">
          <div class="tabs" role="tablist">
            ${PERIODS.map((p) => `<button role="tab" data-period="${p.id}">${p.label}</button>`).join("")}
          </div>
          <div class="nav">
            <button class="icon-btn prev" title="Période précédente">${svgIcon(ICONS.prev)}</button>
            <div class="label"></div>
            <button class="icon-btn next" title="Période suivante">${svgIcon(ICONS.next)}</button>
          </div>
          <div class="actions">
            <input type="date" class="picker" aria-label="Date">
            <button class="btn today">Aujourd'hui</button>
            <button class="btn data iconable" title="Volume des données et suppression de l'historique" aria-label="Données">${svgIcon(ICONS.database)}<span class="lbl">Données</span></button>
            <button class="btn gpx iconable" title="Exporter la période au format GPX" aria-label="Exporter en GPX">${svgIcon(ICONS.download)}<span class="lbl">GPX</span></button>
          </div>
        </div>
        <div class="cards"></div>
        <div class="layout">
          <div class="map-wrap"><div class="map"></div><div class="overlay"><span></span></div></div>
          <div class="side"></div>
        </div>
      </div>
      <div class="modal" hidden>
        <div class="dialog" role="dialog" aria-modal="true" aria-labelledby="dlg-title">
          <div class="dlg-head">
            <h2 id="dlg-title">Données enregistrées</h2>
            <button class="icon-btn dlg-close" title="Fermer">${svgIcon(ICONS.close)}</button>
          </div>
          <div class="dlg-body"></div>
        </div>
      </div>`;
    const $ = (sel) => root.querySelector(sel);
    this._els = {
      entity: $(".entity"),
      tabs: root.querySelectorAll(".tabs button"),
      label: $(".nav .label"),
      prev: $(".prev"),
      next: $(".next"),
      picker: $(".picker"),
      today: $(".today"),
      gpx: $(".gpx"),
      data: $(".data"),
      modal: $(".modal"),
      dlgBody: $(".dlg-body"),
      cards: $(".cards"),
      banner: $(".banner"),
      map: $(".map"),
      overlay: $(".overlay"),
      side: $(".side"),
    };
    $(".menu").addEventListener("click", () =>
      this.dispatchEvent(new Event("hass-toggle-menu", { bubbles: true, composed: true })),
    );
    this._els.entity.addEventListener("change", (ev) => {
      this._entity = ev.target.value;
      storage.set("entity", this._entity);
      this._load();
    });
    this._els.tabs.forEach((tab) =>
      tab.addEventListener("click", () => this._goto(tab.dataset.period, this._date)),
    );
    this._els.prev.addEventListener("click", () => this._goto(this._period, shiftPeriod(this._period, this._date, -1)));
    this._els.next.addEventListener("click", () => this._goto(this._period, shiftPeriod(this._period, this._date, 1)));
    this._els.today.addEventListener("click", () => this._goto(this._period, todayIn(this._tz)));
    this._els.picker.addEventListener("change", (ev) => {
      if (ev.target.value) this._goto(this._period, ev.target.value);
    });
    this._els.gpx.addEventListener("click", () => this._downloadGpx());
    this._els.data.addEventListener("click", () => this._openData());
    root.querySelector(".dlg-close").addEventListener("click", () => this._closeData());
    this._els.modal.addEventListener("click", (ev) => {
      if (ev.target === this._els.modal) this._closeData();
    });
    this._onKeyDown = (ev) => {
      if (ev.key === "Escape" && !this._els.modal.hidden) this._closeData();
    };
    this._els.dlgBody.addEventListener("click", (ev) => this._onDataClick(ev));
    this._els.dlgBody.addEventListener("input", () => this._resetPurgeConfirm());
    this._els.side.addEventListener("click", (ev) => this._onSideClick(ev));
    this._updateToolbar();
  }

  _syncTheme() {
    const dark = !!this._hass?.themes?.darkMode;
    if (dark !== this.hasAttribute("dark")) this.toggleAttribute("dark", dark);
  }

  _createMap() {
    this._map = L.map(this._els.map, { zoomControl: true, preferCanvas: true, worldCopyJump: true });
    this._map.setView([46.6, 2.4], 6);
    const layers = {};
    for (const [id, base] of Object.entries(BASEMAPS)) {
      const layer = L.tileLayer(base.url, { ...base.options, className: base.darkable ? "dp-darkable" : "" });
      layer._dpId = id;
      layers[base.name] = layer;
    }
    const saved = storage.get("basemap", "osm");
    const initial = Object.values(layers).find((l) => l._dpId === saved) || layers[BASEMAPS.osm.name];
    initial.addTo(this._map);
    L.control.layers(layers, null, { position: "topright" }).addTo(this._map);
    L.control.scale({ imperial: false }).addTo(this._map);
    this._heatControl = new HeatControl(() => this._toggleHeat()).addTo(this._map);
    this._heatLegend = new HeatLegend((id) => this._setHeatStyle(id));
    this._map.on("baselayerchange", (ev) => storage.set("basemap", ev.layer._dpId));
    this._layer = L.layerGroup().addTo(this._map);
    this._map.on("popupopen", (ev) => {
      const button = ev.popup.getElement()?.querySelector("[data-goto-date]");
      if (button) {
        button.addEventListener("click", () => {
          this._map.closePopup();
          this._goto(button.dataset.gotoPeriod, button.dataset.gotoDate);
        });
      }
    });
    new ResizeObserver(() => this._map.invalidateSize()).observe(this._els.map);
  }

  _invalidateMapSoon() {
    if (this._map) requestAnimationFrame(() => this._map.invalidateSize());
  }

  get _accent() {
    return getComputedStyle(this).getPropertyValue("--primary-color").trim() || "#03a9f4";
  }

  // ---------------------------------------------------------------- données
  async _loadConfig() {
    this._setOverlay("Chargement…");
    try {
      const config = await this._hass.callWS({ type: "deplacements/config" });
      this._entities = config.entities || [];
      this._checkVersion(config.version);
    } catch (err) {
      this._showError(err);
      return;
    }
    if (!this._entities.length) {
      this._setOverlay("");
      this._els.cards.innerHTML = "";
      this._els.side.innerHTML = `<div class="section"><div class="empty">Aucune personne à afficher. Choisissez les entités suivies dans Paramètres → Appareils et services → Déplacements → Configurer.</div></div>`;
      return;
    }
    const saved = storage.get("entity");
    this._entity = this._entities.some((e) => e.entity_id === saved) ? saved : this._entities[0].entity_id;
    const select = this._els.entity;
    select.innerHTML = this._entities
      .map((e) => `<option value="${escapeHtml(e.entity_id)}">${escapeHtml(e.name)}</option>`)
      .join("");
    select.value = this._entity;
    select.parentElement.hidden = this._entities.length < 2;
    this._load();
  }

  _checkVersion(serverVersion) {
    const banner = this._els.banner;
    if (!serverVersion || compareVersions(serverVersion, PANEL_VERSION) === 0) {
      banner.hidden = true;
      return;
    }
    banner.textContent =
      compareVersions(serverVersion, PANEL_VERSION) > 0
        ? `Déplacements ${serverVersion} est installé mais l'affichage date de la version ${PANEL_VERSION} : rechargez la page (ou fermez puis rouvrez l'app).`
        : `La mise à jour de Déplacements (${PANEL_VERSION}) n'est pas encore active : redémarrez Home Assistant.`;
    banner.hidden = false;
  }

  _goto(period, date) {
    const today = todayIn(this._tz);
    this._period = period;
    this._date = date > today ? today : date;
    storage.set("period", period);
    this._updateToolbar();
    this._load();
  }

  async _load() {
    this._updateToolbar();
    if (!this._entity) return;
    const id = ++this._request;
    this._setOverlay("Chargement…");
    const request = { entity_id: this._entity, period: this._period, date: this._date };
    const wantHeat = this._heatMode && this._period !== "day";
    // Le style « Traces » demande des traces plus fines ; un serveur plus ancien
    // ne connaît pas ce paramètre : on retombe alors sur les traces de la vue.
    const wantLines = wantHeat && this._heatStyle === "lines";
    const heatCall = (lines) =>
      this._hass.callWS({ type: "deplacements/heat", ...request, ...(lines ? { lines: true } : {}) });
    try {
      const [data, heat] = await Promise.all([
        this._hass.callWS({ type: "deplacements/view", ...request }),
        wantHeat ? heatCall(wantLines).catch((err) => (wantLines ? heatCall(false) : Promise.reject(err))) : null,
      ]);
      if (id !== this._request) return;
      this._data = data;
      this._heatData = heat;
      this._render();
    } catch (err) {
      if (id === this._request) this._showError(err);
    }
  }

  async _downloadGpx() {
    if (!this._entity) return;
    const params = new URLSearchParams({ entity_id: this._entity, period: this._period, date: this._date });
    this._els.gpx.disabled = true;
    try {
      const { path } = await this._hass.callWS({
        type: "auth/sign_path",
        path: `/api/deplacements/gpx?${params.toString()}`,
        expires: 120,
      });
      const link = document.createElement("a");
      link.href = path;
      link.download = "";
      document.body.appendChild(link);
      link.click();
      link.remove();
    } catch (err) {
      this._showError(err);
    } finally {
      this._els.gpx.disabled = false;
    }
  }

  // ---------------------------------------------------------------- barre d'outils
  _periodLabel() {
    const d = this._date;
    const fmt = (s, opts) =>
      premier(new Intl.DateTimeFormat("fr-FR", { timeZone: "UTC", ...opts }).format(parseIso(s)));
    if (this._period === "day") return fmt(d, { weekday: "long", day: "numeric", month: "long", year: "numeric" });
    if (this._period === "week") {
      const first = periodStart("week", d);
      const last = addDays(first, 6);
      const sameMonth = first.slice(0, 7) === last.slice(0, 7);
      const a = sameMonth ? fmt(first, { day: "numeric" }) : fmt(first, { day: "numeric", month: "short" });
      return `${a} – ${fmt(last, { day: "numeric", month: "short", year: "numeric" })}`;
    }
    if (this._period === "month") return fmt(d, { month: "long", year: "numeric" });
    return d.slice(0, 4);
  }

  _updateToolbar() {
    if (!this._els) return;
    const today = todayIn(this._tz);
    this._els.tabs.forEach((tab) => tab.setAttribute("aria-selected", String(tab.dataset.period === this._period)));
    const label = this._periodLabel();
    this._els.label.textContent = label.charAt(0).toUpperCase() + label.slice(1);
    this._els.picker.value = this._date;
    this._els.picker.max = today;
    this._els.next.disabled = periodStart(this._period, shiftPeriod(this._period, this._date, 1)) > today;
    this._els.today.disabled = periodStart(this._period, this._date) === periodStart(this._period, today);
  }

  // ---------------------------------------------------------------- affichage
  _setOverlay(text) {
    this._els.overlay.classList.toggle("show", !!text);
    this._els.overlay.querySelector("span").textContent = text || "";
  }

  _showError(err) {
    const message = err?.message || err?.code || String(err);
    this._setOverlay("");
    this._els.side.innerHTML = `<div class="section"><div class="error">Erreur : ${escapeHtml(message)}</div></div>`;
  }

  _fmtTime(ts) {
    this._timeFmt ??= new Intl.DateTimeFormat("fr-FR", { hour: "2-digit", minute: "2-digit", timeZone: this._tz });
    return this._timeFmt.format(new Date(ts * 1000));
  }

  _fmtDate(iso, opts = { weekday: "long", day: "numeric", month: "long" }) {
    return premier(new Intl.DateTimeFormat("fr-FR", { timeZone: "UTC", ...opts }).format(parseIso(iso)));
  }

  _toggleHeat() {
    this._heatMode = !this._heatMode;
    storage.set("heat", this._heatMode ? "1" : "0");
    this._load();
  }

  // Changement de style : on garde le cadrage de la carte
  _setHeatStyle(id) {
    this._heatStyle = heatStyle(id).id;
    storage.set("heatStyle", this._heatStyle);
    if (!this._heatData || !this._data) return;
    if (this._heatStyle === "lines" && !this._heatData.lines) {
      this._keepView = true;
      this._load();
      return;
    }
    this._showHeat(this._heatData, this._data);
  }

  // Calque de chaleur du style choisi (+ légende). Renvoie le calque ajouté.
  _showHeat(heat, data) {
    if (this._heatLayer) this._layer.removeLayer(this._heatLayer);
    this._heatLayer = null;
    const style = this._heatStyle;
    let layer = null;
    if (style === "lines") {
      const days =
        heat.lines || (data.tracks || []).map((track) => track.lines || (track.coords ? [track.coords] : []));
      layer = new HeatLinesLayer(days, (max) => this._heatLegend.update({ max }));
    } else if (heat.cells.length) {
      const Layer = style === "hex" ? HeatHexLayer : HeatBlurLayer;
      layer = new Layer(heat.cells, heat.max, heat.cell_m);
    }
    this._heatLegend.update({ style, days: heat.days, max: style === "lines" ? 0 : heat.max });
    this._heatLegend.addTo(this._map);
    if (!layer || !layer.getBounds().isValid()) return null;
    this._heatLayer = layer.addTo(this._layer);
    return layer;
  }

  _render() {
    const data = this._data;
    this._layer.clearLayers();
    this._heatLegend.remove();
    this._heatControl.setState(this._heatMode, data.period !== "day");
    this._stopMarkers = [];
    this._placeMarkers = [];
    if (data.period === "day") this._renderDay(data);
    else this._renderPeriod(data);
  }

  // Pointillés entre deux tronçons séparés par un trou de positions
  _gapLinks(lines, style) {
    for (let i = 1; i < lines.length; i++) {
      const prev = lines[i - 1];
      L.polyline([prev[prev.length - 1], lines[i][0]], { ...style, dashArray: "4 8", interactive: false }).addTo(
        this._layer,
      );
    }
  }

  _cards(cards) {
    this._els.cards.innerHTML = cards
      .map(
        (c) => `<div class="card"><div class="label">${c.label}</div><div class="value">${c.value}</div>${
          c.sub ? `<div class="sub">${c.sub}</div>` : ""
        }</div>`,
      )
      .join("");
  }

  _fit(bounds) {
    const keepView = this._keepView;
    this._keepView = false;
    if (bounds.isValid()) {
      if (!keepView) this._map.fitBounds(bounds, { padding: [32, 32], maxZoom: 16, animate: false });
      this._setOverlay("");
    } else {
      this._setOverlay("Aucune position pour cette période");
    }
  }

  // ----- journée
  _renderDay(data) {
    const s = data.summary;
    this._cards([
      { label: "Distance", value: fmtDistance(s.distance) },
      { label: "En déplacement", value: fmtDuration(s.moving) },
      { label: "Arrêts", value: String(s.stops) },
      {
        label: "Positions GPS",
        value: String(s.points),
        sub: s.first ? `${this._fmtTime(s.first)} → ${this._fmtTime(s.last)}` : "",
      },
    ]);

    const bounds = L.latLngBounds([]);
    const path = (data.path || []).map((p) => [p[0], p[1]]);
    const cuts = [0, ...(data.breaks || []), path.length];
    const lines = cuts.slice(1).map((end, i) => path.slice(cuts[i], end)).filter((l) => l.length);
    this._gapLinks(lines, { color: this._accent, weight: 2, opacity: 0.7 });
    const solid = lines.filter((l) => l.length > 1);
    if (solid.length) {
      L.polyline(solid, { color: "#ffffff", weight: 7, opacity: 0.7 }).addTo(this._layer);
      L.polyline(solid, { color: this._accent, weight: 4, opacity: 0.95 }).addTo(this._layer);
    }
    path.forEach((p) => bounds.extend(p));
    (data.stops || []).forEach((stop, i) => {
      const marker = L.circleMarker([stop.lat, stop.lon], {
        radius: 9,
        color: "#fff",
        weight: 2,
        fillColor: "#ff9800",
        fillOpacity: 0.95,
      })
        .bindPopup(
          `<b>${escapeHtml(stop.name || "Arrêt")}</b><br>${this._fmtTime(stop.start)} – ${this._fmtTime(stop.end)}<br>${fmtDuration(stop.end - stop.start)}`,
        )
        .addTo(this._layer);
      this._stopMarkers[i] = marker;
      bounds.extend([stop.lat, stop.lon]);
    });
    if (path.length) {
      const first = data.path[0];
      const last = data.path[data.path.length - 1];
      L.circleMarker(path[0], { radius: 5, color: "#fff", weight: 2, fillColor: "#2e7d32", fillOpacity: 1 })
        .bindTooltip(`Début de journée · ${this._fmtTime(first[2])}`)
        .addTo(this._layer);
      L.circleMarker(path[path.length - 1], { radius: 5, color: "#fff", weight: 2, fillColor: "#c62828", fillOpacity: 1 })
        .bindTooltip(`Dernière position · ${this._fmtTime(last[2])}`)
        .addTo(this._layer);
    }
    this._fit(bounds);

    // Colonne latérale : distance par heure + chronologie
    const hours = data.hours || [];
    const chart = this._barChart(
      hours.map((v, h) => ({
        value: v,
        label: h % 3 === 0 ? String(h) : "",
        title: `${pad(h)}h – ${pad((h + 1) % 24)}h : ${fmtDistance(v)}`,
      })),
    );
    let stopIndex = 0;
    const timeline = (data.timeline || [])
      .map((item) => {
        if (item.type === "stop") {
          const idx = stopIndex++;
          return `<div class="tl stop" data-stop="${idx}"><div class="rail"><div class="dot"></div></div><div class="body">
            <div class="t1">${escapeHtml(item.name || "Arrêt")}</div>
            <div class="t2">${this._fmtTime(item.start)} – ${this._fmtTime(item.end)} · ${fmtDuration(item.end - item.start)}</div></div></div>`;
        }
        const duration = item.end - item.start;
        return `<div class="tl move"><div class="rail"><div class="dot"></div></div><div class="body">
          <div class="t1">Trajet · ${fmtDistance(item.distance)}</div>
          <div class="t2">${this._fmtTime(item.start)} – ${this._fmtTime(item.end)}${duration > 0 ? ` · ${fmtDuration(duration)}` : ""}</div></div></div>`;
      })
      .join("");
    this._els.side.innerHTML = `
      <div class="section"><h3>Distance par heure <small>${fmtDistance(Math.max(0, ...hours))} max</small></h3>${chart}</div>
      <div class="section"><h3>Chronologie</h3>${
        timeline ? `<div class="timeline">${timeline}</div>` : `<div class="empty">Aucun déplacement enregistré.</div>`
      }</div>`;
  }

  // ----- semaine / mois / année
  _renderPeriod(data) {
    const s = data.summary;
    const elapsed = s.days || 0;
    this._cards([
      { label: "Distance totale", value: fmtDistance(s.distance) },
      {
        label: "Moyenne par jour actif",
        value: s.active_days ? fmtDistance(s.distance / s.active_days) : "–",
      },
      { label: "Jours avec déplacement", value: `${s.active_days} / ${elapsed}` },
      { label: "En déplacement", value: fmtDuration(s.moving) },
      {
        label: "Record",
        value: s.best_day ? fmtDistance(s.best_day.distance) : "–",
        sub: s.best_day ? this._fmtDate(s.best_day.date, { weekday: "short", day: "numeric", month: "short" }) : "",
      },
    ]);

    // Couleurs : par jour de semaine (semaine), par jour (mois), par mois (année)
    const colorFor = (iso) => {
      if (data.period === "week") return palette(weekdayIndex(iso), 7);
      if (data.period === "month") return palette(Number(iso.slice(8, 10)) - 1, 31);
      return palette(Number(iso.slice(5, 7)) - 1, 12);
    };
    const bounds = L.latLngBounds([]);
    const yearly = data.period === "year";
    const heat = this._heatData;
    this._heatLayer = null;
    if (heat) {
      const layer = this._showHeat(heat, data);
      if (layer) bounds.extend(layer.getBounds());
    }
    for (const track of heat ? [] : data.tracks || []) {
      const color = colorFor(track.date);
      const allLines = track.lines || (track.coords ? [track.coords] : []);
      const lines = allLines.filter((l) => l.length > 1);
      this._gapLinks(allLines, { color, weight: 1.5, opacity: 0.6 });
      if (!lines.length) continue;
      const line = L.polyline(lines, {
        color,
        weight: yearly ? 2.5 : 3.5,
        opacity: yearly ? 0.55 : 0.85,
      })
        .bindPopup(
          `<b>${escapeHtml(this._fmtDate(track.date))}</b><br>${fmtDistance(track.distance)}<br>` +
            `<button class="popup-btn" data-goto-period="day" data-goto-date="${track.date}">Voir la journée</button>`,
        )
        .addTo(this._layer);
      bounds.extend(line.getBounds());
    }
    const places = data.places || [];
    const maxDuration = Math.max(1, ...places.map((p) => p.duration));
    (heat ? [] : places).forEach((place, i) => {
      const radius = 5 + 13 * Math.sqrt(place.duration / maxDuration);
      const marker = L.circleMarker([place.lat, place.lon], {
        radius,
        color: "#fff",
        weight: 2,
        fillColor: "#8e24aa",
        fillOpacity: 0.85,
      })
        .bindPopup(
          `<b>${escapeHtml(placeName(place))}</b><br>${fmtDuration(place.duration)} · ${place.visits} visite${place.visits > 1 ? "s" : ""}`,
        )
        .addTo(this._layer);
      this._placeMarkers[i] = marker;
      bounds.extend([place.lat, place.lon]);
    });
    this._fit(bounds);

    // Colonne latérale
    const today = todayIn(this._tz);
    let html = "";
    if (data.period === "year") {
      html += `<div class="section"><h3>Calendrier</h3>${this._calendar(data.days, today)}</div>`;
      const months = data.months || [];
      const chart = this._barChart(
        months.map((m) => {
          const iso = `${data.first_day.slice(0, 4)}-${pad(m.month)}-01`;
          const future = iso > today;
          return {
            value: future ? null : m.distance,
            label: MONTH_INITIALS[m.month - 1],
            color: palette(m.month - 1, 12),
            title: `${MONTH_SHORT[m.month - 1]} : ${fmtDistance(m.distance)} · ${m.active_days} j actifs`,
            goto: future ? null : { period: "month", date: iso },
          };
        }),
      );
      html += `<div class="section"><h3>Distance par mois <small>${fmtDistance(Math.max(0, ...months.map((m) => m.distance)))} max</small></h3>${chart}</div>`;
    } else {
      const days = data.days || [];
      const chart = this._barChart(
        days.map((d, i) => {
          const dom = Number(d.date.slice(8, 10));
          let label = "";
          if (data.period === "week") label = WEEKDAY_INITIALS[i];
          else if (dom === 1 || dom % 5 === 0) label = String(dom);
          return {
            value: d.distance,
            label,
            color: colorFor(d.date),
            title: `${this._fmtDate(d.date, { weekday: "short", day: "numeric", month: "short" })} : ${fmtDistance(d.distance)}`,
            goto: d.distance == null ? null : { period: "day", date: d.date },
          };
        }),
      );
      const max = Math.max(0, ...days.map((d) => d.distance || 0));
      html += `<div class="section"><h3>Distance par jour <small>${fmtDistance(max)} max</small></h3>${chart}</div>`;
    }
    html += `<div class="section"><h3>Lieux les plus fréquentés</h3>${this._placesList(places, maxDuration)}</div>`;
    this._els.side.innerHTML = html;
  }

  _barChart(items) {
    const max = Math.max(0, ...items.map((i) => i.value || 0));
    return `<div class="chart">${items
      .map((item) => {
        const future = item.value == null;
        const pct = future || max === 0 ? 0 : (100 * item.value) / max;
        const cls = future ? "future" : item.value > 0 ? "" : "zero";
        const style = item.color && !cls ? ` style="height:${pct}%;background:${item.color}"` : ` style="height:${pct}%"`;
        const goto = item.goto ? ` data-goto-period="${item.goto.period}" data-goto-date="${item.goto.date}"` : "";
        return `<div class="col${item.goto ? "" : " nolink"}"${goto} title="${escapeHtml(item.title || "")}">
          <div class="area"><div class="fill ${cls}"${style}></div></div><div class="lbl">${item.label}</div></div>`;
      })
      .join("")}</div>`;
  }

  _calendar(days, today) {
    if (!days?.length) return "";
    const cell = 11;
    const gap = 2;
    const step = cell + gap;
    const left = 14;
    const top = 14;
    const offset = weekdayIndex(days[0].date);
    const weeks = Math.ceil((offset + days.length) / 7);
    const values = days.map((d) => d.distance || 0).filter((v) => v > 0).sort((a, b) => a - b);
    const q = (p) => values[Math.min(values.length - 1, Math.floor(p * values.length))] || 0;
    const thresholds = [q(0.25), q(0.5), q(0.75)];
    const level = (v) => (v <= 0 ? 0 : v <= thresholds[0] ? 1 : v <= thresholds[1] ? 2 : v <= thresholds[2] ? 3 : 4);
    const opacity = [0, 0.3, 0.5, 0.75, 1];
    let svg = "";
    let lastMonth = -1;
    days.forEach((d, i) => {
      const pos = offset + i;
      const x = left + Math.floor(pos / 7) * step;
      const y = top + (pos % 7) * step;
      const month = Number(d.date.slice(5, 7)) - 1;
      // Étiquette du mois sur la première colonne qui lui appartient
      if (i === 0 || (month !== lastMonth && pos % 7 === 0)) {
        svg += `<text x="${x}" y="${top - 4}">${MONTH_SHORT[month]}</text>`;
        lastMonth = month;
      }
      const future = d.date > today || d.distance == null;
      const lv = future ? 0 : level(d.distance);
      const fill = lv ? `fill:${this._accent};fill-opacity:${opacity[lv]}` : `fill:var(--dp-border);fill-opacity:${future ? 0.35 : 1}`;
      const title = future ? this._fmtDate(d.date) : `${this._fmtDate(d.date)} : ${fmtDistance(d.distance)}`;
      svg += `<rect class="${future ? "" : "day"}" x="${x}" y="${y}" width="${cell}" height="${cell}" rx="2" style="${fill}"${
        future ? "" : ` data-goto-period="day" data-goto-date="${d.date}"`
      }><title>${escapeHtml(title)}</title></rect>`;
    });
    [0, 2, 4].forEach((r) => {
      svg += `<text x="0" y="${top + r * step + cell - 2}">${WEEKDAY_INITIALS[r]}</text>`;
    });
    const width = left + weeks * step;
    const height = top + 7 * step;
    const legend = opacity
      .map((o, i) => `<i style="background:${i ? this._accent : "var(--dp-border)"};opacity:${i ? o : 1}"></i>`)
      .join("");
    return `<svg class="calendar" viewBox="0 0 ${width} ${height}" role="img" aria-label="Calendrier des distances">${svg}</svg>
      <div class="legend">moins ${legend} plus</div>`;
  }

  _placesList(places, maxDuration) {
    if (!places.length) return `<div class="empty">Aucun arrêt détecté.</div>`;
    return `<div class="places">${places
      .slice(0, 10)
      .map(
        (p, i) => `<div class="place" data-place="${i}">
          <div class="name${p.name ? "" : " unnamed"}" title="${p.name ? "" : "Créez une zone dans Home Assistant pour nommer ce lieu"}">${escapeHtml(placeName(p))}</div>
          <div class="meta">${fmtDuration(p.duration)} · ${p.visits} visite${p.visits > 1 ? "s" : ""}</div>
          <div class="bar"><i style="width:${(100 * p.duration) / maxDuration}%"></i></div></div>`,
      )
      .join("")}</div>`;
  }

  // ---------------------------------------------------------------- fenêtre « Données »
  async _openData() {
    this._els.modal.hidden = false;
    window.addEventListener("keydown", this._onKeyDown);
    this._els.dlgBody.innerHTML = `<div class="empty">Chargement…</div>`;
    this._els.modal.querySelector(".dlg-close").focus();
    await this._refreshData();
  }

  _closeData() {
    this._els.modal.hidden = true;
    window.removeEventListener("keydown", this._onKeyDown);
  }

  async _refreshData(message = "") {
    try {
      this._storage = await this._hass.callWS({ type: "deplacements/storage" });
    } catch (err) {
      this._els.dlgBody.innerHTML = `<div class="error">Erreur : ${escapeHtml(err?.message || err)}</div>`;
      return;
    }
    this._renderData(message);
  }

  _renderData(message) {
    const info = this._storage;
    const admin = !!info.is_admin;
    const bytesPerPoint = admin && info.total_points ? info.size / info.total_points : null;
    const day = (ts) => this._fmtDate(todayFromTs(ts, this._tz), { day: "numeric", month: "short", year: "numeric" });
    const lines = info.entities
      .map((e) => {
        const span = e.first && e.last ? (e.last - e.first) / 86400 : 0;
        const perDay = span >= 1 ? e.count / span : null;
        const perYear = perDay && bytesPerPoint ? perDay * 365 * bytesPerPoint : null;
        const details = [
          `${fmtNumber(e.count, 0)} positions`,
          e.first ? `depuis le ${day(e.first)}` : "aucune donnée",
          perDay ? `≈ ${fmtNumber(perDay, 0)} par jour` : "",
          perYear ? `≈ ${fmtBytes(perYear)} par an` : "",
        ].filter(Boolean);
        return `<div class="stat-line"><div class="who">${escapeHtml(e.name)}</div><div class="det">${details.join(" · ")}</div></div>`;
      })
      .join("");
    const today = todayIn(this._tz);
    const options = [
      ...info.entities.map(
        (e) => `<option value="${escapeHtml(e.entity_id)}"${e.entity_id === this._entity ? " selected" : ""}>${escapeHtml(e.name)}</option>`,
      ),
      `<option value="">Toutes les personnes</option>`,
    ].join("");
    this._els.dlgBody.innerHTML = `
      ${admin ? `<div class="total"><span>Taille de la base<br>deplacements.db</span><b>${fmtBytes(info.size)}</b></div>` : ""}
      <div>${lines || `<div class="empty">Aucune donnée.</div>`}</div>
      ${
        admin
          ? `<h3>Supprimer l'historique ancien</h3>
        <div class="form-row"><label for="purge-date">Positions antérieures au</label>
          <input type="date" id="purge-date" class="purge-date" max="${today}"></div>
        <div class="form-row"><label for="purge-entity">Personne</label>
          <select id="purge-entity" class="purge-entity">${options}</select></div>
        <p class="hint">Le jour choisi et les suivants sont conservés. La suppression est définitive, puis la base est compactée pour libérer l'espace disque.</p>
        <div class="purge-zone"><button class="btn danger purge-check">Supprimer…</button></div>`
          : `<p class="hint">Seul un administrateur peut supprimer l'historique.</p>`
      }
      ${message ? `<div class="result-ok">${message}</div>` : ""}`;
  }

  _resetPurgeConfirm() {
    const zone = this._els.dlgBody.querySelector(".purge-zone");
    if (zone && !zone.querySelector(".purge-check")) {
      zone.innerHTML = `<button class="btn danger purge-check">Supprimer…</button>`;
    }
  }

  _purgeTarget() {
    const body = this._els.dlgBody;
    const before = body.querySelector(".purge-date")?.value;
    const entityId = body.querySelector(".purge-entity")?.value || null;
    const who = entityId
      ? this._storage.entities.find((e) => e.entity_id === entityId)?.name || entityId
      : "toutes les personnes";
    return { before, entityId, who };
  }

  async _onDataClick(ev) {
    const button = ev.target.closest("button");
    if (!button) return;
    const zone = this._els.dlgBody.querySelector(".purge-zone");
    const { before, entityId, who } = this._purgeTarget();
    if (button.classList.contains("purge-cancel")) {
      this._resetPurgeConfirm();
      return;
    }
    if (button.classList.contains("purge-check")) {
      if (!before) {
        zone.innerHTML = `<div class="error">Choisissez une date.</div><button class="btn danger purge-check">Supprimer…</button>`;
        return;
      }
      button.disabled = true;
      try {
        const { count } = await this._hass.callWS({
          type: "deplacements/purge",
          entity_id: entityId,
          before,
          dry_run: true,
        });
        const dateLabel = this._fmtDate(before, { day: "numeric", month: "long", year: "numeric" });
        zone.innerHTML = count
          ? `<div class="confirm-box"><div><b>${fmtNumber(count, 0)} positions</b> de ${escapeHtml(who)} antérieures au ${dateLabel} vont être supprimées définitivement.</div>
              <div class="row"><button class="btn purge-cancel">Annuler</button><button class="btn danger purge-run">Confirmer la suppression</button></div></div>`
          : `<div class="hint">Aucune position de ${escapeHtml(who)} antérieure au ${dateLabel}.</div><button class="btn danger purge-check">Supprimer…</button>`;
      } catch (err) {
        zone.innerHTML = `<div class="error">Erreur : ${escapeHtml(err?.message || err)}</div><button class="btn danger purge-check">Supprimer…</button>`;
      }
      return;
    }
    if (button.classList.contains("purge-run")) {
      zone.querySelectorAll("button").forEach((b) => (b.disabled = true));
      button.textContent = "Suppression…";
      try {
        const res = await this._hass.callWS({ type: "deplacements/purge", entity_id: entityId, before });
        await this._refreshData(
          `${fmtNumber(res.deleted, 0)} positions supprimées · base : ${fmtBytes(res.size_before)} → ${fmtBytes(res.size_after)}`,
        );
        this._load();
      } catch (err) {
        zone.innerHTML = `<div class="error">Erreur : ${escapeHtml(err?.message || err)}</div>`;
      }
    }
  }

  _onSideClick(ev) {
    const target = ev.target.closest("[data-goto-date], [data-stop], [data-place]");
    if (!target) return;
    if (target.dataset.gotoDate) {
      this._goto(target.dataset.gotoPeriod, target.dataset.gotoDate);
      return;
    }
    const marker =
      target.dataset.stop != null ? this._stopMarkers[Number(target.dataset.stop)] : this._placeMarkers[Number(target.dataset.place)];
    if (marker) {
      this._map.setView(marker.getLatLng(), Math.max(this._map.getZoom(), 15));
      marker.openPopup();
    }
  }
}

if (!customElements.get(PANEL_TAG)) {
  customElements.define(PANEL_TAG, DeplacementsPanel);
}
