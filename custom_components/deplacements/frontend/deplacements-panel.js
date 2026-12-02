/*
 * Panneau « Déplacements » pour Home Assistant.
 * Carte (Leaflet embarqué) + statistiques par jour, semaine, mois et année.
 */
import * as L from "./leaflet/leaflet.esm.js";

const LEAFLET_CSS = new URL("./leaflet/leaflet.css", import.meta.url).href;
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
:host([narrow]) .actions { flex-basis: 100%; justify-content: flex-end; }
:host([narrow]) .picker { flex: 1; }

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

const ICONS = {
  menu: "M3,6H21V8H3V6M3,11H21V13H3V11M3,16H21V18H3V16Z",
  prev: "M15.41,16.58L10.83,12L15.41,7.41L14,6L8,12L14,18L15.41,16.58Z",
  next: "M8.59,16.58L13.17,12L8.59,7.41L10,6L16,12L10,18L8.59,16.58Z",
  down: "M7,10L12,15L17,10H7Z",
  close: "M19,6.41L17.59,5L12,10.59L6.41,5L5,6.41L10.59,12L5,17.59L6.41,19L12,13.41L17.59,19L19,17.59L13.41,12L19,6.41Z",
};
const svgIcon = (path) => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${path}"/></svg>`;

// ------------------------------------------------------------------ panneau
class DeplacementsPanel extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._period = PERIODS.some((p) => p.id === storage.get("period")) ? storage.get("period") : "day";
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
            <button class="btn data" title="Volume des données et suppression de l'historique">Données</button>
            <button class="btn gpx" title="Exporter la période au format GPX">GPX</button>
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
    try {
      const data = await this._hass.callWS({
        type: "deplacements/view",
        entity_id: this._entity,
        period: this._period,
        date: this._date,
      });
      if (id !== this._request) return;
      this._data = data;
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

  _render() {
    const data = this._data;
    this._layer.clearLayers();
    this._stopMarkers = [];
    this._placeMarkers = [];
    if (data.period === "day") this._renderDay(data);
    else this._renderPeriod(data);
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
    if (bounds.isValid()) {
      this._map.fitBounds(bounds, { padding: [32, 32], maxZoom: 16, animate: false });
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
    if (path.length > 1) {
      L.polyline(path, { color: "#ffffff", weight: 7, opacity: 0.7 }).addTo(this._layer);
      L.polyline(path, { color: this._accent, weight: 4, opacity: 0.95 }).addTo(this._layer);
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
    for (const track of data.tracks || []) {
      const line = L.polyline(track.coords, {
        color: colorFor(track.date),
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
    places.forEach((place, i) => {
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

if (!customElements.get("deplacements-panel")) {
  customElements.define("deplacements-panel", DeplacementsPanel);
}
