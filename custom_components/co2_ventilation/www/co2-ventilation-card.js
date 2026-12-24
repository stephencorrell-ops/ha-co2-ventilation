/* CO2 Ventilation card \u2014 ships with the co2_ventilation integration. */
(() => {

const CARD_VERSION = "0.19.1";
const PLATFORM = "co2_ventilation";
const COLORS = ["#3987e5", "#1baf7a", "#eda100", "#eb6834", "#9085e9", "#e87ba4", "#008300", "#e66767"];
const STATUS_TEXT = {
  starting: "Starting up",
  disabled: "Auto off",
  idle: "CO\u2082 OK",
  ventilating: "Ventilating",
  min_run_hold: "Finishing minimum run",
  manual: "Fan on manually",
  no_data: "No sensor data",
};
const RANGES = [[6, "6 h"], [24, "24 h"], [168, "7 d"]];
const rangeText = (h) => `Last ${RANGES.find(([x]) => x === h)?.[1].replace("7 d", "7 days").replace(" h", " hours") || h + " hours"}`;
const SLIDER_KEYS = ["on", "off", "min", "son", "shigh", "soff", "smax", "ht", "hof", "hmin", "habv", "hext", "fon", "foff", "fhold", "fout"];
// Units shown beside the sliders (the off-above temperature uses its entity's unit).
const SLIDER_UNIT = { on: "ppm", off: "ppm", min: "min", son: "+%", shigh: "+%", soff: "+%", smax: "min", ht: "%", hof: "%", hmin: "%", hext: "min", fon: "\u00b0F", foff: "\u00b0F", fhold: "min" };
// Each setpoint section is folded into a summary row until you tap Edit.
const SECTION_OF = { on: "co2", off: "co2", min: "co2", son: "sh", shigh: "sh", soff: "sh", smax: "sh", ht: "hu", hof: "hu", hmin: "hu", habv: "hu", hext: "hu", fon: "fi", foff: "fi", fhold: "fi", fout: "fi" };
// What the house humidifier is doing (the Humidifier sensor).
const HUMIDIFIER_TEXT = {
  off: "Off",
  humidifying: "Running",
  holding: "Running, holding the fan on",
  waiting: "Waiting for the fan",
  satisfied: "At target",
  too_warm: "Off, too warm outside",
  cooling: "Off, air conditioning",
  spent: "Extra fan run used, waiting for the fan",
  no_data: "No reading",
  disabled: "Off",
};
// What Fireplace On is doing (the Fireplace sensor).
const FIREPLACE_TEXT = {
  disabled: "Off",
  pick_room: "Pick the room the fireplace is in",
  learning: "Learning from history",
  no_data: "No reading",
  no_outdoor: "No outdoor reading",
  too_warm: "Too warm outside to start",
  watching: "Watching",
  waiting: "Warming, about to start the fan",
  running: "Running the fan",
  stopped: "Stopped by hand until the room cools",
};
const FIRE_OPEN_KEY = "co2-ventilation-card:fireplace-open";
// One decimal for sliders that move in half steps, else whole numbers.
const fmtStep = (v, step) => (Number(step) % 1 ? Number(v).toFixed(1) : String(Math.round(v)));
const deg = (v) => (Number.isFinite(v) ? `${v.toFixed(1)}\u00b0` : "\u2014");
const degDiff = (v) => (Number.isFinite(v) ? `${v > 0 ? "+" : v < 0 ? "\u2212" : ""}${Math.abs(v).toFixed(1)}\u00b0` : "\u2014");
const FOLD_AFTER = 120; // seconds without a touch before an open section folds back up
const SPEED_LABELS = { low: "Low", medium_low: "Med-low", medium: "Medium", medium_high: "Med-high", high: "High" };
const SPEED_LEVEL = { low: 1, medium_low: 2, medium: 3, medium_high: 4 };
// Seconds per turn for the spinning fan icon: faster at higher speeds.
const SPIN_SECONDS = { low: 1.6, medium_low: 1.1, medium: 0.75, medium_high: 0.6, high: 0.45 };
// System status row: what's running (from the HVAC activity sensor).
const ACTIVITY = {
  idle: { text: "Idle", color: null },
  heat_pump: { text: "Heat pump heating", color: "#eb6834" },
  heat_pump_aux: { text: "Heat pump + heat strips", color: "#e34948" },
  aux_heat: { text: "Heat strips", color: "#e34948" },
  cooling: { text: "Cooling", color: "#2a78d6" },
  defrost: { text: "Defrost, heat strips on", color: "#e34948" },
  fan_only: { text: "Fan only", color: "#888780" },
  ventilating: { text: "Ventilating", color: "#1baf7a" },
  fan_manual: { text: "Fan on", color: "#6250d6" },
  fan_remote: { text: "Fan on", color: "#6250d6" },
};
const SPIN_CSS = `
  @keyframes co2spin { to { transform: rotate(360deg); } }
  ha-icon.fan { transform-origin: 50% 50%; transition: color .3s; }
  ha-icon.fan.spin { animation: co2spin var(--spin, 1.1s) linear infinite; color: var(--state-fan-active-color, var(--primary-color)); }
  @media (prefers-reduced-motion: reduce) { ha-icon.fan.spin { animation: none; } }`;
const setSpin = (el, on, seconds) => {
  if (!el) return;
  el.classList.toggle("spin", on);
  const v = `${seconds}s`;
  if (el.style.getPropertyValue("--spin") !== v) el.style.setProperty("--spin", v);
};
const STATUS_TONE = {
  ventilating: "on",
  min_run_hold: "on",
  manual: "on",
  disabled: "muted",
  starting: "muted",
  no_data: "warn",
  idle: "ok",
};

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

class Co2VentilationCard extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._history = null;
    this._historyAt = 0;
    this._dragging = false;
    this._built = false;
  }

  static getStubConfig() {
    return {};
  }

  setConfig(config) {
    this._config = { hours: 24, show_chart: true, ...config };
    this._hours = Number(this._config.hours) || 24;
    this._built = false;
    this._history = null;
    this._historyAt = 0;
    if (this._hass) this._render();
  }

  set hass(hass) {
    this._hass = hass;
    if (!this._config || this._dragging) return;
    this._render();
    if (this._config.show_chart && Date.now() - this._historyAt > 5 * 60 * 1000) {
      this._historyAt = Date.now();
      this._loadHistory();
    }
  }

  getCardSize() {
    return this._config?.show_chart === false ? 5 : 9;
  }

  getGridOptions() {
    return { columns: "full", rows: "auto" };
  }

  // ---------- entity discovery ----------

  _entities() {
    const hass = this._hass;
    const reg = Object.values(hass.entities || {}).filter((e) => e.platform === PLATFORM);
    let status = this._config.entity;
    if (!status) status = reg.find((e) => e.translation_key === "status")?.entity_id;
    if (!status) status = Object.keys(hass.states).find((id) => id.startsWith("sensor.") && hass.states[id].attributes?.fan_entity && hass.states[id].attributes?.co2_sensors);
    if (!status || !hass.states[status]) return null;

    const device = hass.entities?.[status]?.device_id;
    const mine = reg.filter((e) => !device || e.device_id === device);
    const byKey = (key, fallbackSuffix) =>
      mine.find((e) => e.translation_key === key)?.entity_id ||
      Object.keys(hass.states).find((id) => id.endsWith(fallbackSuffix) && id.split(".")[1].startsWith(status.split(".")[1].replace(/_status$/, "")));

    const attrs = hass.states[status].attributes;
    const sensors = this._config.sensors || [...(attrs.co2_sensors || []), ...(this._config.extra_sensors || [])];
    return {
      status,
      fan: attrs.fan_entity,
      sensors,
      auto: byKey("auto", "_auto_ventilation"),
      on: byKey("on_setpoint", "_fan_on_at"),
      off: byKey("off_setpoint", "_fan_off_at"),
      min: byKey("min_run", "_minimum_run_time"),
      highest: byKey("highest_co2", "_highest_co2"),
      speed: byKey("speed", "_ventilation_speed"),
      remote: byKey("remote_fan", "_remote_fan"),
      activity: byKey("hvac_activity", "_hvac_activity"),
      shower: byKey("shower", "_shower_ventilation"),
      showerDiff: byKey("shower_humidity_diff", "_bathroom_humidity_above_house"),
      son: byKey("shower_on_delta", "_shower_on_above_house"),
      shigh: byKey("shower_high_until", "_shower_high_until"),
      soff: byKey("shower_off_delta", "_shower_off_below"),
      smax: byKey("shower_max_run_minutes", "_shower_maximum_run"),
      humctl: byKey("humidifier", "_humidifier_control"),
      humst: byKey("humidifier_state", "_humidifier"),
      ht: byKey("humidifier_target", "_base_humidity_target"),
      hof: byKey("humidifier_offset", "_window_fog_offset"),
      hmin: byKey("humidifier_min_target", "_lowest_humidity_target"),
      habv: byKey("humidifier_off_above", "_humidifier_off_above"),
      hext: byKey("humidifier_extra_run_minutes", "_humidifier_extra_fan_run"),
      firectl: byKey("fireplace", "_fireplace_on"),
      firest: byKey("fireplace_state", "_fireplace"),
      fireroom: byKey("fireplace_room", "_fireplace_room"),
      firespeed: byKey("fireplace_speed", "_fireplace_fan_speed"),
      fon: byKey("fireplace_on_delta", "_fireplace_fan_on_above_usual"),
      foff: byKey("fireplace_off_delta", "_fireplace_fan_off_below"),
      fhold: byKey("fireplace_hold_minutes", "_fireplace_must_last"),
      fout: byKey("fireplace_outdoor_below", "_fireplace_only_when_outside_is_below"),
    };
  }

  _updateHumidityBar(running, diff, peak, mode, eta) {
    const $ = (id) => this.shadowRoot.getElementById(id);
    const bar = $("hbar");
    if (!bar) return;
    bar.hidden = !running;
    if (!running) return;
    const e = this._entities();
    const off = this._num(e.soff, 5), on = this._num(e.son, 10), high = this._num(e.shigh, 20);
    const scale = Math.max(30, high + 10);
    const pos = (v) => `${(Math.min(Math.max(v, 0), scale) / scale) * 100}%`;
    $("hfill").style.width = pos(diff);
    $("hfill").style.background = mode === "high" ? "var(--primary-color)" : "color-mix(in srgb, var(--primary-color) 45%, transparent)";
    $("htoff").style.left = pos(off);
    $("hton").style.left = pos(on);
    $("hthigh").style.left = pos(high);
    $("hpeak").style.left = pos(Number.isFinite(peak) ? peak : diff);
    $("htrack").setAttribute("aria-valuenow", String(Math.round(diff)));
    let txt = "estimating\u2026";
    if (Number.isFinite(eta)) txt = eta < 1 ? "off soon" : eta >= 60 ? `~${Math.floor(eta / 60)} h ${Math.round(eta % 60)} min` : `~${Math.round(eta)} min left`;
    $("heta").textContent = txt;
  }

  _num(id, fallback = null) {
    const v = parseFloat(this._hass.states[id]?.state);
    return Number.isFinite(v) ? v : fallback;
  }

  // Where a sensor is: its Home Assistant area (its own, else its device's),
  // else its name without "CO2".
  _area(id) {
    const hass = this._hass;
    const ent = hass.entities?.[id];
    const areaId = ent?.area_id || (ent?.device_id && hass.devices?.[ent.device_id]?.area_id);
    return hass.areas?.[areaId]?.name || this._name(id);
  }

  _name(id) {
    const st = this._hass.states[id];
    let n = st?.attributes?.friendly_name || id;
    return n.replace(/\s*(carbon dioxide|co2|co\u2082)\s*$/i, "").replace(/\s*(carbon dioxide|co2|co\u2082)\s*/gi, " ").trim() || n;
  }

  // ---------- actions ----------

  _toast(message) {
    this.dispatchEvent(new CustomEvent("hass-notification", { detail: { message }, bubbles: true, composed: true }));
  }

  _moreInfo(entityId) {
    this.dispatchEvent(new CustomEvent("hass-more-info", { detail: { entityId }, bubbles: true, composed: true }));
  }

  async _call(domain, service, data) {
    try {
      await this._hass.callService(domain, service, data);
    } catch (err) {
      this._toast(err?.message || String(err));
      this._render(true);
    }
  }

  // ---------- history ----------

  async _loadHistory() {
    const e = this._entities();
    if (!e) return;
    const ids = [...new Set([...e.sensors, e.fan].filter(Boolean))];
    const end = new Date();
    const hours = this._hours;
    const start = new Date(end.getTime() - hours * 3600 * 1000);
    try {
      const res = await this._hass.callWS({
        type: "history/history_during_period",
        start_time: start.toISOString(),
        end_time: end.toISOString(),
        entity_ids: ids,
        minimal_response: true,
        no_attributes: true,
        significant_changes_only: false,
      });
      const out = {};
      for (const id of ids) {
        out[id] = (res[id] || []).map((p) => ({
          t: (p.lu ?? p.lc ?? Date.parse(p.last_updated || p.last_changed) / 1000) * 1000,
          s: p.s ?? p.state,
        }));
      }
      if (hours !== this._hours) return; // a newer range was picked while this loaded
      this._history = { start: start.getTime(), end: end.getTime(), data: out };
    } catch (err) {
      if (hours !== this._hours) return;
      this._history = { error: err?.message || "History unavailable" };
    }
    this._renderChart();
  }

  // ---------- render ----------

  _render(force = false) {
    if (!this._config || !this._hass) return;
    const e = this._entities();
    if (!e) {
      this.shadowRoot.innerHTML = `<ha-card><div style="padding:16px">CO2 Ventilation isn't set up yet. Add the integration under Settings \u2192 Devices &amp; services.</div></ha-card>`;
      this._built = false;
      return;
    }
    this._e = e;
    if (!this._built || force) this._build();
    this._update();
  }

  _build() {
    const e = this._e;
    this.shadowRoot.innerHTML = `
<style>
  :host { --ok:#0ca30c; --warn:#e8a200; --bad:#d03b3b; }${SPIN_CSS}
  ha-card { padding: 16px; }
  .head { display:flex; align-items:center; gap:10px; margin-bottom:14px; }
  .head ha-icon { color:var(--secondary-text-color); }
  .row.sec { border-top:1px solid var(--divider-color); margin-top:4px; padding-top:10px; }
  .sys { display:flex; align-items:center; gap:14px; border:1px solid var(--divider-color); border-radius:12px; padding:10px 14px; margin-bottom:14px; transition:background .3s, border-color .3s; }
  .sys ha-icon.fan { --mdc-icon-size:30px; color:var(--disabled-text-color, var(--secondary-text-color)); flex-shrink:0; }
  .sys ha-icon.fan.spin { color:var(--sys-color, var(--primary-color)); }
  .sys-t { flex:1; min-width:0; }
  .sys-what { font-size:16px; font-weight:500; color:var(--primary-text-color); }
  .sys-who { font-size:13px; color:var(--secondary-text-color); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .sys-spd { text-align:right; flex-shrink:0; }
  .sys-spd .k { font-size:12px; color:var(--secondary-text-color); }
  .sys-spd .v { font-size:14px; font-weight:500; color:var(--primary-text-color); }
  .title { font-size:18px; font-weight:500; flex:1; color:var(--primary-text-color); }
  .pill { font-size:12px; padding:4px 10px; border-radius:999px; white-space:nowrap; }
  .pill.on { background:rgba(237,161,0,.18); color:var(--warning-color,#b37500); }
  .pill.ok { background:rgba(12,163,12,.14); color:var(--success-color,#0a7d0a); }
  .pill.warn { background:rgba(208,59,59,.14); color:var(--error-color,#b02a2a); }
  .pill.muted { background:var(--secondary-background-color); color:var(--secondary-text-color); }
  .rooms { display:grid; grid-template-columns:repeat(auto-fill,minmax(110px,1fr)); gap:8px; margin-bottom:14px; }
  .room { background:var(--secondary-background-color); border-radius:12px; padding:10px 12px; cursor:pointer; }
  .room .n { font-size:12px; color:var(--secondary-text-color); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; display:flex; align-items:center; gap:6px; }
  .room .dot { width:8px; height:8px; border-radius:2px; flex-shrink:0; }
  .room .v { font-size:20px; font-weight:500; color:var(--primary-text-color); margin-top:2px; }
  .room .v small { font-size:11px; color:var(--secondary-text-color); font-weight:400; }
  .bar { height:5px; border-radius:3px; background:var(--divider-color); margin-top:6px; overflow:hidden; }
  .bar span { display:block; height:100%; border-radius:3px; transition:width .3s; }
  .ctl { border-top:1px solid var(--divider-color); padding-top:6px; }
  .row { display:flex; align-items:center; gap:10px; min-height:40px; }
  .row ha-icon { color:var(--secondary-text-color); --mdc-icon-size:20px; }
  .row .l { flex:0 0 108px; font-size:14px; color:var(--primary-text-color); }
  .row .grow { flex:1; }
  .row input[type=range] { flex:1; accent-color:var(--primary-color); min-width:60px; }
  .row .val { min-width:64px; text-align:right; font-size:13px; color:var(--secondary-text-color); font-variant-numeric:tabular-nums; }
  .tg { width:40px; height:22px; border-radius:11px; border:none; position:relative; cursor:pointer; padding:0; flex-shrink:0; background:var(--disabled-color,#9e9e9e); transition:background .15s; }
  .tg::after { content:""; position:absolute; top:3px; left:3px; width:16px; height:16px; border-radius:50%; background:#fff; transition:left .15s; }
  .tg.on { background:var(--primary-color); }
  .tg.on::after { left:21px; }
  .sub { font-size:12px; color:var(--secondary-text-color); }
  .hbar { display:flex; align-items:center; gap:10px; margin:-4px 0 6px 30px; }
  .hbar[hidden] { display:none; }
  .htrack { position:relative; flex:1; height:8px; border-radius:4px; background:var(--secondary-background-color); border:1px solid var(--divider-color); }
  .hfill { position:absolute; left:0; top:0; bottom:0; border-radius:4px; transition:width .4s, background .4s; }
  .htick { position:absolute; top:-3px; bottom:-3px; width:1.5px; background:var(--secondary-text-color); opacity:.55; }
  .hpeak { position:absolute; top:-4px; bottom:-4px; width:2px; margin-left:-1px; border-radius:1px; background:var(--primary-text-color); transition:left .4s; }
  .heta { flex:0 0 auto; min-width:64px; text-align:right; font-size:12px; color:var(--secondary-text-color); font-variant-numeric:tabular-nums; }
  .setpts .sum { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; min-width:0; }
  .sliders[hidden] { display:none; }
  .curve { padding:4px 0 2px 32px; font-size:12px; }
  .val { display:flex; align-items:center; justify-content:flex-end; gap:4px; }
  .val input { width:58px; box-sizing:border-box; text-align:right; font:inherit; font-size:14px; color:var(--primary-text-color); background:var(--secondary-background-color); border:1px solid var(--divider-color); border-radius:6px; padding:4px 6px; -moz-appearance:textfield; }
  .val input::-webkit-outer-spin-button, .val input::-webkit-inner-spin-button { -webkit-appearance:none; margin:0; }
  .val input:focus { outline:none; border-color:var(--primary-color); }
  .fhead { display:flex; align-items:center; gap:10px; flex:1; min-width:0; min-height:40px; padding:0; border:none; background:none; color:inherit; font:inherit; text-align:left; cursor:pointer; }
  .fhead .l { flex:0 0 auto; }
  .fhead .sub { flex:1; min-width:0; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .fbody[hidden] { display:none; }
  .fstat { padding:0 0 6px 30px; }
  .ftab { width:100%; border-collapse:collapse; font-size:13px; color:var(--primary-text-color); font-variant-numeric:tabular-nums; margin-bottom:4px; }
  .ftab th { font-weight:400; font-size:12px; color:var(--secondary-text-color); text-align:right; padding:4px 0 4px 8px; }
  .ftab td { text-align:right; padding:6px 0 6px 8px; border-top:1px solid var(--divider-color); white-space:nowrap; }
  .ftab th:first-child, .ftab td:first-child { text-align:left; padding-left:0; white-space:normal; }
  .ftab tr.fire td { font-weight:500; }
  .row select { flex:1; min-width:0; font:inherit; font-size:14px; color:var(--primary-text-color); background:var(--secondary-background-color); border:1px solid var(--divider-color); border-radius:6px; padding:6px; }
  .lock { border:1px solid var(--divider-color); background:transparent; color:var(--primary-text-color); border-radius:16px; padding:4px 12px; font:inherit; font-size:13px; cursor:pointer; display:flex; align-items:center; gap:6px; }
  .lock ha-icon { --mdc-icon-size:18px; color:inherit; }
  .lock { flex-shrink:0; }
  .lock[aria-expanded=true] { border-color:var(--primary-color); color:var(--primary-color); }
  .seg { display:flex; flex-wrap:wrap; gap:4px; flex:1; justify-content:flex-end; }
  #remote button { padding:4px 9px; }
  .seg button { border:1px solid var(--divider-color); background:transparent; color:var(--primary-text-color); border-radius:16px; padding:4px 12px; font:inherit; font-size:13px; cursor:pointer; }
  .seg button.on { background:var(--primary-color); border-color:var(--primary-color); color:var(--text-primary-color,#fff); }
  .chart { margin-top:12px; border-top:1px solid var(--divider-color); padding-top:10px; }
  .rbar { display:flex; align-items:center; justify-content:space-between; gap:8px; margin-bottom:6px; }
  .rbar .seg { flex:0 0 auto; }
  .legend { display:flex; flex-wrap:wrap; gap:4px 12px; font-size:12px; color:var(--secondary-text-color); margin-bottom:4px; }
  .legend span { display:flex; align-items:center; gap:4px; }
  .legend i { width:10px; height:10px; border-radius:2px; display:inline-block; }
  svg text { font-size:11px; fill:var(--secondary-text-color); font-family:inherit; }
</style>
<ha-card>
  <div class="head">
    <div class="title">${esc(this._config.title || "CO\u2082 ventilation")}</div>
    <span class="pill" id="status"></span>
  </div>
  <div class="sys" id="sys" role="status">
    <ha-icon icon="mdi:fan" class="fan" id="fanicon"></ha-icon>
    <div class="sys-t"><div class="sys-what" id="syswhat"></div><div class="sys-who" id="syswho"></div></div>
    <div class="sys-spd"><div class="k">Fan speed</div><div class="v" id="sysspd"></div></div>
  </div>
  <div class="rooms" id="rooms"></div>
  <div class="ctl">
    <div class="row"><ha-icon icon="mdi:robot"></ha-icon><span class="l">Auto</span><span class="grow sub" id="autosub"></span><button class="tg" id="auto" aria-label="Auto ventilation"></button></div>
    <div class="row"><ha-icon icon="mdi:fan"></ha-icon><span class="l">HVAC fan</span><span class="grow sub" id="fansub"></span><button class="tg" id="fan" aria-label="HVAC fan"></button></div>
    ${e.speed ? `<div class="row"><ha-icon icon="mdi:fan-speed-1" id="speedicon"></ha-icon><span class="l">CO\u2082 speed</span><div class="seg" id="speed" role="group" aria-label="Ventilation speed">${(this._hass.states[e.speed]?.attributes?.options || Object.keys(SPEED_LABELS)).map((o) => `<button data-o="${esc(o)}">${esc(SPEED_LABELS[o] || o)}</button>`).join("")}</div></div>` : ""}
    ${e.remote ? `<div class="row"><ha-icon icon="mdi:remote" id="remoteicon"></ha-icon><span class="l">Remote fan</span><div class="seg" id="remote" role="group" aria-label="Remote fan">${(this._hass.states[e.remote]?.attributes?.options || ["off", ...Object.keys(SPEED_LEVEL)]).map((o) => `<button data-o="${esc(o)}">${esc(o === "off" ? "Off" : SPEED_LABELS[o] || o)}</button>`).join("")}</div></div>` : ""}
    ${e.shower ? `<div class="row"><ha-icon icon="mdi:shower-head"></ha-icon><span class="l">Shower</span><span class="grow sub" id="showersub"></span><button class="tg" id="shower" aria-label="Shower ventilation"></button></div>
    <div class="hbar" id="hbar" hidden><div class="htrack" role="meter" aria-label="Bathroom humidity above house" id="htrack"><div class="hfill" id="hfill"></div><div class="htick" id="htoff"></div><div class="htick" id="hton"></div><div class="htick" id="hthigh"></div><div class="hpeak" id="hpeak"></div></div><span class="heta" id="heta"></span></div>` : ""}
    ${e.humctl ? `<div class="row"><ha-icon icon="mdi:air-humidifier"></ha-icon><span class="l">Humidifier</span><span class="grow sub" id="humsub"></span><button class="tg" id="humctl" aria-label="Humidifier control"></button></div>` : ""}
    <div class="setpts" id="set_co2">
      <div class="row"><ha-icon icon="mdi:tune-variant"></ha-icon><span class="l">Setpoints</span><span class="grow sub sum" id="sum_co2"></span>
        <button class="lock" id="ed_co2" aria-expanded="false" aria-controls="sl_co2" aria-label="Edit CO\u2082 setpoints"><ha-icon icon="mdi:pencil"></ha-icon><span>Edit</span></button></div>
      <div class="sliders" id="sl_co2" hidden>
      ${this._sliderRow("on", "mdi:arrow-collapse-up", "Fan on at", e.on)}
      ${this._sliderRow("off", "mdi:arrow-collapse-down", "Fan off at", e.off)}
      ${this._sliderRow("min", "mdi:timer-outline", "Minimum run", e.min)}
      </div>
    </div>
    ${e.son ? `<div class="setpts" id="set_sh">
      <div class="row sec"><ha-icon icon="mdi:shower-head"></ha-icon><span class="l">Shower</span><span class="grow sub sum" id="sum_sh"></span>
        <button class="lock" id="ed_sh" aria-expanded="false" aria-controls="sl_sh" aria-label="Edit shower setpoints"><ha-icon icon="mdi:pencil"></ha-icon><span>Edit</span></button></div>
      <div class="sliders" id="sl_sh" hidden>
      ${this._sliderRow("son", "mdi:water-plus", "On above", e.son)}
      ${this._sliderRow("shigh", "mdi:fan-chevron-down", "High until", e.shigh)}
      ${this._sliderRow("soff", "mdi:water-minus", "Off below", e.soff)}
      ${this._sliderRow("smax", "mdi:timer-stop-outline", "Max run", e.smax)}
      </div>
    </div>` : ""}
    ${e.ht ? `<div class="setpts" id="set_hu">
      <div class="row sec"><ha-icon icon="mdi:water-percent"></ha-icon><span class="l">Humidity</span><span class="grow sub sum" id="sum_hu"></span>
        <button class="lock" id="ed_hu" aria-expanded="false" aria-controls="sl_hu" aria-label="Edit humidifier settings"><ha-icon icon="mdi:pencil"></ha-icon><span>Edit</span></button></div>
      <div class="sliders" id="sl_hu" hidden>
      ${this._sliderRow("ht", "mdi:water-percent", "Target at 30\u00b0F+", e.ht)}
      ${this._sliderRow("hof", "mdi:window-closed-variant", "Window fog offset", e.hof)}
      ${this._sliderRow("hmin", "mdi:water-minus", "Lowest target", e.hmin)}
      ${this._sliderRow("habv", "mdi:thermometer-off", "Off above", e.habv)}
      ${this._sliderRow("hext", "mdi:fan-clock", "Extra fan run", e.hext)}
      <div class="sub curve" id="hcurve"></div>
      </div>
    </div>` : ""}
    ${e.firest ? `<div class="setpts" id="set_fi">
      <div class="row sec"><button class="fhead" id="fihead" aria-controls="fibody"><ha-icon icon="mdi:fireplace"></ha-icon><span class="l">Fireplace On</span><span class="sub" id="fisum"></span><ha-icon id="fichev" icon="mdi:chevron-down"></ha-icon></button>
        <button class="tg" id="firectl" aria-label="Fireplace On"></button></div>
      <div class="fbody" id="fibody">
      <div class="sub fstat" id="fistat"></div>
      <table class="ftab"><thead><tr><th>Sensor</th><th>Now</th><th>Usually</th><th>Vs usual</th></tr></thead><tbody id="firows"></tbody></table>
      <div class="row"><ha-icon icon="mdi:home-thermometer"></ha-icon><span class="l">Started by</span><select id="fireroom" aria-label="Sensor that starts it"></select></div>
      <div class="row"><ha-icon icon="mdi:tune-variant"></ha-icon><span class="l">Settings</span><span class="grow sub sum" id="sum_fi"></span>
        <button class="lock" id="ed_fi" aria-expanded="false" aria-controls="sl_fi" aria-label="Edit fireplace settings"><ha-icon icon="mdi:pencil"></ha-icon><span>Edit</span></button></div>
      <div class="sliders" id="sl_fi" hidden>
      ${this._sliderRow("fon", "mdi:thermometer-plus", "Fan on at", e.fon)}
      ${this._sliderRow("foff", "mdi:thermometer-minus", "Fan off below", e.foff)}
      ${this._sliderRow("fhold", "mdi:timer-outline", "Must last", e.fhold)}
      ${this._sliderRow("fout", "mdi:thermometer-chevron-down", "Outside below", e.fout)}
      <div class="row"><ha-icon icon="mdi:fan"></ha-icon><span class="l">Fan speed</span><select id="firespeed" aria-label="Fireplace fan speed"></select></div>
      </div>
      </div>
    </div>` : ""}
  </div>
  ${this._config.show_chart ? `<div class="chart"><div class="rbar"><span class="sub" id="rangetxt"></span><span class="seg" id="range" role="group" aria-label="Chart range">${RANGES.map(([h, l]) => `<button data-h="${h}">${l}</button>`).join("")}</span></div><div class="legend" id="legend"></div><div id="svg"></div></div>` : ""}
</ha-card>`;
    const $ = (id) => this.shadowRoot.getElementById(id);
    $("auto").addEventListener("click", () => e.auto && this._call("switch", "toggle", { entity_id: e.auto }));
    $("shower")?.addEventListener("click", () => this._call("switch", "toggle", { entity_id: e.shower }));
    $("humctl")?.addEventListener("click", () => this._call("switch", "toggle", { entity_id: e.humctl }));
    $("fan").addEventListener("click", () => {
      if (!e.fan) return;
      const pct = this._speedPercentage();
      if (this._hass.states[e.fan]?.state !== "on" && pct != null) {
        this._call("fan", "turn_on", { entity_id: e.fan, percentage: pct });
      } else {
        this._call("homeassistant", "toggle", { entity_id: e.fan });
      }
    });
    $("speed")?.querySelectorAll("button").forEach((b) =>
      b.addEventListener("click", () => this._call("select", "select_option", { entity_id: e.speed, option: b.dataset.o }))
    );
    $("remote")?.querySelectorAll("button").forEach((b) =>
      b.addEventListener("click", () => this._call("select", "select_option", { entity_id: e.remote, option: b.dataset.o }))
    );
    if ($("fihead")) {
      let open = true;
      try { open = localStorage.getItem(FIRE_OPEN_KEY) !== "0"; } catch (_) { /* storage blocked */ }
      this._setFireOpen(open);
      $("fihead").addEventListener("click", () => {
        this._setFireOpen(!this._fireOpen);
        try { localStorage.setItem(FIRE_OPEN_KEY, this._fireOpen ? "1" : "0"); } catch (_) { /* storage blocked */ }
      });
      $("firectl").addEventListener("click", () => this._call("switch", "toggle", { entity_id: e.firectl }));
      for (const id of ["fireroom", "firespeed"]) {
        $(id).addEventListener("change", () => {
          if ($(id).value) this._call("select", "select_option", { entity_id: e[id], option: $(id).value });
        });
      }
    }
    $("range")?.querySelectorAll("button").forEach((b) =>
      b.addEventListener("click", () => {
        const h = Number(b.dataset.h);
        if (h === this._hours) return;
        this._hours = h;
        this._history = null;
        this._historyAt = Date.now();
        this._updateRange();
        this._renderChart();
        this._loadHistory();
      })
    );
    this._updateRange();
    this._open = { co2: false, sh: false, hu: false, fi: false };
    clearTimeout(this._foldTimer);
    for (const sec of ["co2", "sh", "hu", "fi"]) $(`ed_${sec}`)?.addEventListener("click", () => this._setOpen(sec, !this._open[sec]));
    for (const key of SLIDER_KEYS) {
      const input = $(`s_${key}`);
      if (!input) continue;
      const unit = ` ${SLIDER_UNIT[key]}`;
      const sec = SECTION_OF[key];
      input.addEventListener("pointerdown", () => {
        this._dragging = true;
        this._armFold();
      });
      input.addEventListener("input", () => {
        this._dragging = true;
        $(`v_${key}`).value = fmtStep(input.value, input.step);
      });
      input.addEventListener("change", async () => {
        this._dragging = false;
        if (!this._open[sec]) {
          this._render(true);
          return;
        }
        this._armFold();
        await this._call("number", "set_value", { entity_id: e[key], value: Number(input.value) });
      });
      const box = $(`v_${key}`);
      box.addEventListener("focus", () => {
        this._armFold();
        box.select();
      });
      box.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") box.blur();
        if (ev.key === "Escape") {
          box.value = fmtStep(this._num(e[key]), input.step);
          box.blur();
        }
      });
      box.addEventListener("change", async () => {
        if (!this._open[sec]) return this._render(true);
        const lo = Number(input.min), hi = Number(input.max), step = Number(input.step) || 1;
        let v = Number(box.value);
        if (!Number.isFinite(v) || box.value === "") {
          box.value = fmtStep(this._num(e[key]), input.step);
          return;
        }
        v = Math.min(hi, Math.max(lo, Math.round(v / step) * step));
        box.value = fmtStep(v, step);
        input.value = v;
        this._armFold();
        await this._call("number", "set_value", { entity_id: e[key], value: v });
      });
      input.addEventListener("blur", () => (this._dragging = false));
    }
    this._built = true;
    this._renderChart();
  }

  // System status row: what the HVAC is running, who asked for it, and the
  // speed the blower is actually at (the highest energized tap wins).
  _updateSystem(fanOn, onSetpoint) {
    const e = this._e, hass = this._hass;
    const $ = (id) => this.shadowRoot.getElementById(id);
    const act = hass.states[e.activity];
    let key, who = [], speed, a = {};
    if (act) {
      a = act.attributes || {};
      key = act.state in ACTIVITY ? act.state : "idle";
      speed = a.fan_speed || null;
    } else {
      // Older integration without the activity sensor: fall back to the fan.
      key = fanOn ? (hass.states[e.status]?.state === "manual" ? "fan_manual" : "ventilating") : "idle";
      speed = fanOn ? this._runningSpeed() : null;
      a = { called_by: fanOn ? [key === "fan_manual" ? "manual" : "co2"] : [] };
    }
    const callers = a.called_by || [];
    const nest = a.thermostat_name || "thermostat";
    const thermo = callers.includes("thermostat");
    const co2 = callers.includes("co2");
    const hum = callers.includes("humidity");
    const remote = callers.includes("remote");
    const humidHold = callers.includes("humidifier");
    const fire = callers.includes("fireplace");
    const manual = callers.includes("manual") || remote;
    const how = remote ? "by remote" : "by hand";

    let what = key === "fan_only" && a.g_label ? a.g_label : ACTIVITY[key].text;
    if (thermo && (co2 || hum || fire)) what += " + ventilating";
    else if (thermo && manual) what += " + fan on";
    else if (key === "ventilating" && hum && !co2) what = "Clearing shower humidity";
    else if (key === "ventilating" && fire && !co2) what = "Spreading fireplace heat";
    else if (key === "ventilating" && humidHold) what = "Humidifying";
    if (a.humidifying && what !== "Humidifying") what += " + humidifying";

    // The room that started the CO2 run (falls back to the highest reading on
    // an older integration), and its reading now.
    const trig = a.co2_trigger || a.co2_source;
    const room = trig ? this._area(trig) : "";
    const trigPpm = trig ? this._num(trig) : null;
    const ppm = trigPpm ?? (Number.isFinite(a.co2_ppm) ? a.co2_ppm : null);
    const co2Txt = `CO\u2082 in ${room || "the house"}${ppm != null ? ` \u00b7 ${Math.round(ppm)} ppm` : ""}`;
    const spLabel = speed ? SPEED_LABELS[speed] || speed : "";
    const humTxt = Number.isFinite(a.humidity_diff) ? `bathroom +${Math.round(a.humidity_diff)}%` : "";
    const names = [thermo && nest, remote && "remote", co2 && (room ? `CO\u2082 in ${room}` : "CO\u2082"), hum && "shower humidity", fire && "the fireplace"].filter(Boolean);
    if (names.length > 1) who = [`Called by ${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`, spLabel && `${spLabel} wins`];
    else if (fire) {
      const above = hass.states[e.firest]?.attributes?.above_usual;
      who = ["Called by the fireplace", Number.isFinite(above) ? `room ${degDiff(above)} vs usual` : ""];
    }
    else if (hum) who = ["Called by shower humidity", humTxt, a.shower_mode === "low" ? "drying out" : ""];
    else if (thermo && manual) who = [`Called by ${nest}`, `fan also on ${how}`];
    else if (thermo) who = [key === "fan_only" ? (a.g_label ? "Fan call on G" : `Called by ${nest} fan`) : `Called by ${nest}`, key.includes("aux") ? "aux heat" : ""];
    else if (co2) who = [`Called by ${co2Txt}`];
    else if (manual) who = [`Turned on ${how}`, "CO\u2082 won't turn it off"];
    else who = ["Nothing calling", `CO\u2082 under ${Math.round(onSetpoint)} ppm`];
    if (a.humidifying) {
      const hs = hass.states[e.humst]?.attributes || {};
      if (humidHold && names.length <= 1) {
        const hold = hs.hold_remaining_min;
        who = [Number.isFinite(hold) ? `Holding the fan on \u00b7 ${hold} min left` : "Holding the fan on"];
      }
      if (Number.isFinite(hs.house_humidity) && Number.isFinite(hs.target)) who.push(`house ${Math.round(hs.house_humidity)}%, target ${Math.round(hs.target)}%`);
    }
    const whoTxt = who.filter(Boolean).join(" \u00b7 ");

    const color = ACTIVITY[key].color;
    const box = $("sys");
    box.style.background = color ? `${color}1f` : "";
    box.style.borderColor = color ? `${color}66` : "";
    box.style.setProperty("--sys-color", color || "var(--primary-color)");
    if ($("syswhat").textContent !== what) $("syswhat").textContent = what;
    if ($("syswho").textContent !== whoTxt) $("syswho").textContent = whoTxt;
    $("syswho").title = whoTxt;
    $("sysspd").textContent = spLabel || "Off";
    const running = key !== "idle";
    setSpin($("fanicon"), running, SPIN_SECONDS[speed] || 1.1);
    $("fanicon").setAttribute("aria-label", running ? `Fan running${spLabel ? ` at ${spLabel}` : ""}` : "Fan off");
  }

  _updateRange() {
    const txt = this.shadowRoot.getElementById("rangetxt");
    if (txt) txt.textContent = rangeText(this._hours);
    this.shadowRoot.getElementById("range")?.querySelectorAll("button").forEach((b) => {
      const on = Number(b.dataset.h) === this._hours;
      b.classList.toggle("on", on);
      b.setAttribute("aria-pressed", on ? "true" : "false");
    });
  }

  // Which speed the fan is actually running at, from its percentage; falls back
  // to the selected ventilation speed. Null for a plain on/off fan.
  _runningSpeed() {
    const e = this._e, st = this._hass.states[e.fan];
    if (!e.speed || !e.fan?.startsWith("fan.")) return null;
    const step = parseFloat(st?.attributes?.percentage_step);
    const pct = parseFloat(st?.attributes?.percentage);
    const keys = Object.keys(SPEED_LEVEL);
    if (Number.isFinite(step) && step > 0 && step < 100 && Number.isFinite(pct) && pct > 0) {
      const level = Math.max(1, Math.round(pct / step));
      return keys[level - 1] || "high";
    }
    return this._hass.states[e.speed]?.state || null;
  }

  // Same math as the integration: speed N of the fan's steps, as a percentage.
  _speedPercentage() {
    const e = this._e;
    if (!e?.speed || !e.fan?.startsWith("fan.")) return null;
    const step = parseFloat(this._hass.states[e.fan]?.attributes?.percentage_step);
    if (!Number.isFinite(step) || step <= 0 || step >= 100) return null;
    const count = Math.max(1, Math.round(100 / step));
    if (count <= 1) return null;
    const level = Math.min(SPEED_LEVEL[this._hass.states[e.speed]?.state] || 1, count);
    return Math.floor((level * 100) / count);
  }

  // Open (Edit) or fold (Done) a setpoint section. An open section folds
  // itself back up after FOLD_AFTER seconds without a touch.
  _setOpen(sec, open) {
    const $ = (id) => this.shadowRoot.getElementById(id);
    const btn = $(`ed_${sec}`), box = $(`sl_${sec}`);
    if (!btn || !box) return;
    this._open[sec] = open;
    box.hidden = !open;
    btn.setAttribute("aria-expanded", open ? "true" : "false");
    btn.querySelector("ha-icon").setAttribute("icon", open ? "mdi:check" : "mdi:pencil");
    btn.querySelector("span").textContent = open ? "Done" : "Edit";
    if (!open) this._dragging = false;
    if (open) this._armFold();
    else if (!Object.values(this._open).some(Boolean)) clearTimeout(this._foldTimer);
  }

  // Collapse the Fireplace On section to one line, or open it.
  _setFireOpen(open) {
    const $ = (id) => this.shadowRoot.getElementById(id);
    this._fireOpen = open;
    $("fibody").hidden = !open;
    $("fihead").setAttribute("aria-expanded", open ? "true" : "false");
    $("fichev").setAttribute("icon", open ? "mdi:chevron-up" : "mdi:chevron-down");
    if (!open && this._open?.fi) this._setOpen("fi", false);
    if (this._built) this._updateFireplace();
  }

  _updateFireplace() {
    const e = this._e, hass = this._hass;
    const $ = (id) => this.shadowRoot.getElementById(id);
    const st = hass.states[e.firest];
    const a = st?.attributes || {};
    const on = hass.states[e.firectl]?.state === "on";
    $("firectl").classList.toggle("on", on);
    $("firectl").setAttribute("aria-pressed", on ? "true" : "false");
    let what = FIREPLACE_TEXT[st?.state] || st?.state || "";
    if (st?.state === "waiting" && Number.isFinite(a.start_in_min)) what = a.start_in_min > 0 ? `Warming, fan starts in ${a.start_in_min} min` : "Warming, starting the fan";
    const x = a.above_usual;
    if (Number.isFinite(x) && ["watching", "waiting", "running", "stopped", "too_warm"].includes(st?.state)) what += ` \u00b7 room ${degDiff(x)} vs usual`;
    $("fisum").textContent = this._fireOpen ? "" : what;
    $("fistat").textContent = [what, Number.isFinite(a.outdoor_average) ? `outside ${deg(a.outdoor_average)}` : ""].filter(Boolean).join(" \u00b7 ");
    const rows = (a.sensors || [])
      .map((s) => `<tr class="${s.entity_id === a.room ? "fire" : ""}"><td>${esc(hass.states[s.entity_id]?.attributes?.friendly_name || s.entity_id)}</td><td>${deg(s.now)}</td><td>${Number.isFinite(s.usual) ? degDiff(s.usual) : "learning"}</td><td>${degDiff(s.above_usual)}</td></tr>`)
      .join("");
    if (this._fireRows !== rows || !$("firows").innerHTML) {
      this._fireRows = rows;
      $("firows").innerHTML = rows;
    }
    for (const [id, label] of [["fireroom", (o) => o], ["firespeed", (o) => SPEED_LABELS[o] || o]]) {
      const sel = $(id), s = hass.states[e[id]];
      const opts = s?.attributes?.options || [];
      const cur = opts.includes(s?.state) ? s.state : "";
      const html = (cur ? "" : `<option value="">Pick one</option>`) + opts.map((o) => `<option value="${esc(o)}">${esc(label(o))}</option>`).join("");
      if (sel._html !== html) {
        sel._html = html;
        sel.innerHTML = html;
      }
      if (this.shadowRoot.activeElement !== sel || !sel._cur || sel._cur !== cur) sel.value = cur;
      sel._cur = cur;
    }
    const n = (k, step) => (this._num(e[k]) == null ? "\u2014" : fmtStep(this._num(e[k]), step));
    $("sum_fi").textContent = `On +${n("fon", 0.5)}\u00b0 \u00b7 off +${n("foff", 0.5)}\u00b0 \u00b7 ${n("fhold", 1)} min \u00b7 outside below ${n("fout", 1)}\u00b0`;
  }

  _armFold() {
    clearTimeout(this._foldTimer);
    this._foldTimer = setTimeout(() => {
      this._dragging = false;
      for (const sec of Object.keys(this._open || {})) if (this._open[sec]) this._setOpen(sec, false);
      this._render();
    }, FOLD_AFTER * 1000);
  }

  _sliderRow(key, icon, label, entityId) {
    if (!entityId) return "";
    const a = this._hass.states[entityId]?.attributes || {};
    return `<div class="row"><ha-icon icon="${icon}"></ha-icon><span class="l">${label}</span>
      <input type="range" id="s_${key}" min="${a.min ?? 0}" max="${a.max ?? 100}" step="${a.step ?? 1}">
      <span class="val"><input type="number" id="v_${key}" inputmode="numeric" min="${a.min ?? 0}" max="${a.max ?? 100}" step="${a.step ?? 1}" aria-label="${label}"><span>${SLIDER_UNIT[key] || a.unit_of_measurement || ""}</span></span></div>`;
  }

  _update() {
    const e = this._e;
    const hass = this._hass;
    const $ = (id) => this.shadowRoot.getElementById(id);
    const on = this._num(e.on, 900);
    const off = this._num(e.off, 700);

    const st = hass.states[e.status]?.state;
    const pill = $("status");
    pill.textContent = STATUS_TEXT[st] || st || "";
    pill.className = `pill ${STATUS_TONE[st] || "muted"}`;

    const rooms = e.sensors
      .map((id, i) => {
        const v = this._num(id);
        const pct = v == null ? 0 : Math.max(4, Math.min(100, ((v - 400) / (Math.max(on * 1.4, 1200) - 400)) * 100));
        const tone = v == null ? "var(--disabled-color)" : v >= on ? "var(--bad)" : v >= off ? "var(--warn)" : "var(--ok)";
        return `<div class="room" data-id="${esc(id)}"><div class="n"><span class="dot" style="background:${COLORS[i % COLORS.length]}"></span>${esc(this._name(id))}</div>
        <div class="v">${v == null ? "\u2014" : Math.round(v)} <small>ppm</small></div>
        <div class="bar"><span style="width:${pct}%;background:${tone}"></span></div></div>`;
      })
      .join("");
    const roomsEl = $("rooms");
    if (roomsEl.innerHTML !== rooms) {
      roomsEl.innerHTML = rooms;
      roomsEl.querySelectorAll(".room").forEach((el) => el.addEventListener("click", () => this._moreInfo(el.dataset.id)));
    }

    const autoOn = hass.states[e.auto]?.state === "on";
    $("auto").classList.toggle("on", autoOn);
    $("autosub").textContent = autoOn ? "" : "Fan won't change on its own";
    const fanOn = hass.states[e.fan]?.state === "on";
    $("fan").classList.toggle("on", fanOn);
    this._updateSystem(fanOn, on);
    if ($("shower")) {
      const showerOn = hass.states[e.shower]?.state === "on";
      $("shower").classList.toggle("on", showerOn);
      const d = hass.states[e.showerDiff];
      const diff = parseFloat(d?.state);
      const mode = d?.attributes?.mode;
      const modeTxt = { high: "running high", low: "running low", lockout: "hit max run, waiting to dry" }[mode] || "";
      const exhaust = d?.attributes?.exhaust_fan;
      let exhaustTxt = "";
      if (exhaust && showerOn) {
        if (hass.states[exhaust]?.state === "on" && (mode === "high" || mode === "low")) exhaustTxt = "exhaust fan on";
        else if (!d.attributes.exhaust_allowed) exhaustTxt = "exhaust off, no recent cooling";
      }
      const peak = d?.attributes?.peak;
      const running = showerOn && (mode === "high" || mode === "low") && Number.isFinite(diff);
      const peakTxt = running && Number.isFinite(peak) ? `peak +${Math.round(peak)}` : "";
      const parts = [Number.isFinite(diff) ? `Bathroom ${diff >= 0 ? "+" : ""}${Math.round(diff)}%${running ? "" : " vs. house"}` : "No reading", showerOn ? modeTxt : "Off", peakTxt, exhaustTxt];
      $("showersub").textContent = parts.filter(Boolean).join(" \u00b7 ");
      this._updateHumidityBar(running, diff, peak, mode, d?.attributes?.eta_off_min);
    }
    const remaining = hass.states[e.status]?.attributes?.min_run_remaining_s || 0;
    $("fansub").textContent = st === "min_run_hold" && remaining ? `${Math.ceil(remaining / 60)} min left` : fanOn ? "Running" : "Off";
    const speedEl = $("speed");
    if (speedEl) {
      const cur = hass.states[e.speed]?.state;
      speedEl.querySelectorAll("button").forEach((b) => {
        b.classList.toggle("on", b.dataset.o === cur);
        b.setAttribute("aria-pressed", b.dataset.o === cur ? "true" : "false");
      });
      $("speedicon")?.setAttribute("icon", `mdi:fan-speed-${SPEED_LEVEL[cur] || 1}`);
    }
    const remoteEl = $("remote");
    if (remoteEl) {
      const cur = hass.states[e.remote]?.state;
      remoteEl.querySelectorAll("button").forEach((b) => {
        b.classList.toggle("on", b.dataset.o === cur);
        b.setAttribute("aria-pressed", b.dataset.o === cur ? "true" : "false");
      });
    }

    for (const key of SLIDER_KEYS) {
      const input = $(`s_${key}`);
      if (!input || !e[key]) continue;
      const v = this._num(e[key]);
      if (v == null) continue;
      input.value = v;
      const box = $(`v_${key}`);
      if (this.shadowRoot.activeElement !== box) box.value = fmtStep(v, input.step);
    }

    // Folded summaries of the setpoint sections.
    const r = (k, d) => {
      const v = this._num(e[k]);
      return v == null ? d : Math.round(v);
    };
    if ($("sum_co2")) $("sum_co2").textContent = `On ${r("on", "\u2014")} \u00b7 off ${r("off", "\u2014")} ppm \u00b7 min ${r("min", "\u2014")} min`;
    if ($("humctl")) {
      const ctlOn = hass.states[e.humctl]?.state === "on";
      $("humctl").classList.toggle("on", ctlOn);
      const hs = hass.states[e.humst];
      const ha = hs?.attributes || {};
      const pct = (v) => (Number.isFinite(v) ? `${Math.round(v)}%` : "");
      const hold = ha.hold_remaining_min;
      const parts = [
        ctlOn ? HUMIDIFIER_TEXT[hs?.state] || hs?.state || "" : "Control off",
        Number.isFinite(ha.house_humidity) ? `house ${pct(ha.house_humidity)}` : "",
        hs?.state === "holding" && Number.isFinite(hold) ? `${hold} min left` : "",
      ];
      $("humsub").textContent = parts.filter(Boolean).join(" \u00b7 ");
    }
    if ($("sum_hu")) {
      const ha = hass.states[e.humst]?.attributes || {};
      const tu = hass.states[e.habv]?.attributes?.unit_of_measurement || "\u00b0F";
      const out = Number.isFinite(ha.outdoor_temperature) ? ` at ${Math.round(ha.outdoor_temperature)}\u00b0F out` : "";
      $("sum_hu").textContent = `Target ${Number.isFinite(ha.target) ? Math.round(ha.target) + "%" : "\u2014"}${out} \u00b7 off above ${r("habv", "\u2014")}${tu.replace(/^\u00b0?/, "\u00b0")}`;
      // The curve, from the current settings (same math as the integration).
      const t = this._num(e.ht), o = this._num(e.hof) ?? 0, lo = this._num(e.hmin) ?? 0;
      if (t != null && $("hcurve")) {
        const at = (f) => Math.round(Math.max(t + o - Math.max(30 - f, 0) * 0.5, lo));
        $("hcurve").textContent = [30, 20, 10, 0, -10].map((f) => `${f}\u00b0F ${at(f)}%`).join(" \u00b7 ");
      }
    }
    if ($("fihead")) this._updateFireplace();
    if ($("sum_sh")) $("sum_sh").textContent = `On +${r("son", "\u2014")}% \u00b7 high +${r("shigh", "\u2014")}% \u00b7 off +${r("soff", "\u2014")}% \u00b7 max ${r("smax", "\u2014")} min`;

    const legend = $("legend");
    if (legend) {
      const html =
        e.sensors.map((id, i) => `<span><i style="background:${COLORS[i % COLORS.length]}"></i>${esc(this._name(id))}</span>`).join("") +
        `<span><i style="background:rgba(237,161,0,.35)"></i>Fan on</span>`;
      if (legend.innerHTML !== html) legend.innerHTML = html;
    }
    const key = `${on}|${off}|${this._history?.end}`;
    if (key !== this._chartKey || Date.now() - (this._chartAt || 0) > 60000) {
      this._chartKey = key;
      this._chartAt = Date.now();
      this._renderChart();
    }
  }

  _renderChart() {
    const box = this.shadowRoot.getElementById("svg");
    if (!box) return;
    const h = this._history;
    if (!h) {
      box.innerHTML = `<div class="sub" style="padding:24px 0;text-align:center">Loading history\u2026</div>`;
      return;
    }
    if (h.error) {
      box.innerHTML = `<div class="sub" style="padding:24px 0;text-align:center">${esc(h.error)}</div>`;
      return;
    }
    const e = this._e;
    const W = 600, H = 220, L = 40, R = 8, T = 8, B = 22;
    const on = this._num(e.on, 900), off = this._num(e.off, 700);
    const end = Date.now();
    const hours = this._hours;
    const start = end - hours * 3600 * 1000;
    const x = (t) => L + ((t - start) / (end - start)) * (W - L - R);

    // Bucket averages (5 min, or 30 min over 7 days), carrying the last value forward.
    const step = (hours > 24 ? 30 : 5) * 60 * 1000;
    const series = e.sensors.map((id) => {
      const pts = (h.data[id] || []).map((p) => ({ t: p.t, v: parseFloat(p.s) })).filter((p) => Number.isFinite(p.v));
      const out = [];
      let j = 0, last = null;
      for (let t = start; t <= end; t += step) {
        let sum = 0, n = 0;
        while (j < pts.length && pts[j].t < t + step) {
          if (pts[j].t >= t) { sum += pts[j].v; n++; }
          last = pts[j].v; j++;
        }
        const v = n ? sum / n : last;
        if (v != null && t + step > (pts[0]?.t ?? Infinity)) out.push([t + step / 2, v]);
      }
      const now = this._num(id);
      if (now != null) out.push([end, now]);
      return out;
    });
    let maxV = Math.max(on + 100, 1000);
    for (const s of series) for (const [, v] of s) maxV = Math.max(maxV, v);
    maxV = Math.ceil(maxV / 100) * 100;
    const minV = 400;
    const y = (v) => T + (1 - (Math.max(minV, v) - minV) / (maxV - minV)) * (H - T - B);

    let svg = `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="CO2 by room over the ${rangeText(hours).toLowerCase()} with fan run time shaded">`;

    // fan on spans
    const fanPts = (h.data[e.fan] || []).filter((p) => p.s === "on" || p.s === "off");
    for (let i = 0; i < fanPts.length; i++) {
      if (fanPts[i].s !== "on") continue;
      const a = Math.max(fanPts[i].t, start);
      const b = i + 1 < fanPts.length ? fanPts[i + 1].t : end;
      svg += `<rect x="${x(a).toFixed(1)}" y="${T}" width="${Math.max(1, x(b) - x(a)).toFixed(1)}" height="${H - T - B}" fill="rgba(237,161,0,0.18)"/>`;
    }
    if (this._hass.states[e.fan]?.state === "on" && !fanPts.length) {
      svg += `<rect x="${L}" y="${T}" width="${W - L - R}" height="${H - T - B}" fill="rgba(237,161,0,0.18)"/>`;
    }

    // grid
    for (let v = minV; v <= maxV; v += 200) {
      svg += `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" stroke="var(--divider-color)" stroke-width="1"/>`;
      svg += `<text x="${L - 6}" y="${y(v) + 4}" text-anchor="end">${v}</text>`;
    }
    const hourMs = 3600 * 1000;
    const tickEvery = hours > 24 ? 24 : hours > 12 ? 4 : 1;
    const first = new Date(start);
    first.setMinutes(0, 0, 0);
    for (let t = first.getTime() + hourMs; t < end; t += hourMs) {
      const d = new Date(t);
      if (d.getHours() % tickEvery) continue;
      const label = tickEvery === 24 ? d.toLocaleDateString([], { weekday: "short" }) : d.getHours() === 0 ? d.toLocaleDateString([], { month: "short", day: "numeric" }) : d.toLocaleTimeString([], { hour: "numeric" });
      if (x(t) < L + 18 || x(t) > W - R - 22) continue; // would be cut off at the edge
      svg += `<text x="${x(t)}" y="${H - 6}" text-anchor="middle">${esc(label)}</text>`;
    }

    // setpoints
    svg += `<line x1="${L}" x2="${W - R}" y1="${y(on)}" y2="${y(on)}" stroke="#d03b3b" stroke-dasharray="5 4" stroke-width="1.5"/>`;
    svg += `<line x1="${L}" x2="${W - R}" y1="${y(off)}" y2="${y(off)}" stroke="#0ca30c" stroke-dasharray="5 4" stroke-width="1.5"/>`;
    svg += `<text x="${W - R - 2}" y="${y(on) - 4}" text-anchor="end" style="fill:#d03b3b">On ${Math.round(on)}</text>`;
    svg += `<text x="${W - R - 2}" y="${y(off) + 13}" text-anchor="end" style="fill:#0ca30c">Off ${Math.round(off)}</text>`;

    // lines
    series.forEach((s, i) => {
      if (s.length < 2) return;
      const d = s.map(([t, v], k) => `${k ? "L" : "M"}${x(t).toFixed(1)},${y(v).toFixed(1)}`).join("");
      svg += `<path d="${d}" fill="none" stroke="${COLORS[i % COLORS.length]}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;
    });
    svg += `</svg>`;
    box.innerHTML = svg;
  }
}

if (!customElements.get("co2-ventilation-card")) {
  customElements.define("co2-ventilation-card", Co2VentilationCard);
  window.customCards = window.customCards || [];
  window.customCards.push({
    type: "co2-ventilation-card",
    name: "CO2 Ventilation",
    description: "Room CO2, fan control and speed, setpoint sliders, and a 6 hour, 24 hour or 7 day chart.",
    preview: false,
    documentationURL: "https://github.com/stephencorrell-ops/ha-co2-ventilation",
  });
  console.info(`%c CO2-VENTILATION-CARD %c ${CARD_VERSION} `, "background:#1baf7a;color:#fff", "");
}

// ======================================================================
// Thermostat history card
// ======================================================================

// Chart lanes. The ventilation fan is split by who turned it on: CO2 or
// shower humidity ("vent"), a remote, or by hand. Remote and by-hand runs
// share the Remote lane.
// Lanes drawn in the activity chart. The Fan speed lane takes the old Fan
// lane's place: it shades every blower run by the speed it ran at.
const LANES = ["heat", "strips", "cool", "speed", "vent", "remote"];
const LEGEND_MODES = ["heat", "strips", "cool", "vent", "remote"];
// Blower speeds, slowest first. High only runs with the heat strips.
const FAN_SPEEDS = ["low", "medium_low", "medium", "medium_high", "high"];
// Shades of the theme's text color, so faster always stands out more, in
// light and dark themes alike.
const SPEED_MIX = { low: 22, medium_low: 38, medium: 55, medium_high: 74, high: 95 };
const SPEED_COLOR = Object.fromEntries(Object.entries(SPEED_MIX).map(([k, p]) => [k, `color-mix(in srgb, var(--primary-text-color) ${p}%, transparent)`]));
const MODE_COLOR = { heat: "#eb6834", strips: "#e34948", cool: "#2a78d6", fan: "#888780", vent: "#1baf7a", remote: "#6250d6", hand: "#6250d6", humid: "#3aa9d6", fire: "#c9850a" };
const MODE_LABEL = { heat: "Heat pump", strips: "Heat strips", cool: "Cooling", fan: "Fan only", vent: "CO₂ ventilation", remote: "Fan on by remote", hand: "Fan on by hand", humid: "Humidifier", fire: "Fireplace fan" };
const MODE_LANE = { heat: "Heat", strips: "Strips", cool: "Cool", speed: "Fan speed", vent: "Vent", remote: "Remote", humid: "Humid", fire: "Fire" };
// Humidifier sensor states that mean it's running.
const HUMID_RUNNING = ["humidifying", "holding"];
const laneOf = (m) => (m === "hand" ? "remote" : m);
// Which lane a running ventilation fan goes in, from the Fan turned on by
// sensor (or, before it existed, the status sensor's "manual").
// A fan held on only for the humidifier isn't ventilation: no Vent lane (the
// Humid lane and the Fan speed lane show it).
const ventKind = (caller, status) =>
  caller === "humidifier" ? null : caller === "fireplace" ? "fire" : caller === "remote" ? "remote" : caller === "manual" ? "hand" : caller ? "vent" : status === "manual" ? "hand" : "vent";

// Decide what the system is doing from the 24 V calls (O is on in cooling).
// Y + O + W2 is a defrost cycle (heat pump reversed, strips on), not cooling.
// vent is false when the ventilation fan is off, otherwise its lane key.
const modesFrom = (g, y, o, w2, vent) => {
  const m = [];
  if (y && !o) m.push("heat");
  if (y && o && !w2) m.push("cool");
  if (w2) m.push("strips");
  if (g && !y && !w2) m.push("fan");
  if (vent) m.push(vent === true ? "vent" : vent);
  return m;
};

const fmtDur = (ms) => {
  const mins = Math.round(ms / 60000);
  if (mins < 60) return `${mins} m`;
  const h = Math.floor(mins / 60), m = mins % 60;
  return m ? `${h} h ${m} m` : `${h} h`;
};

const localISO = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

const fmtHours = (h) => {
  if (!Number.isFinite(h)) return "—";
  return h < 10 ? h.toFixed(1) : Math.round(h).toLocaleString();
};

class Co2ThermostatCard extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._history = null;
    this._historyAt = 0;
    this._built = false;
    this._hover = null;
  }

  static getStubConfig() {
    return {};
  }

  setConfig(config) {
    this._config = { hours: 24, ...config };
    this._hours = this._config.hours;
    this._built = false;
    this._history = null;
    this._historyAt = 0;
    if (this._hass) this._render();
  }

  set hass(hass) {
    this._hass = hass;
    if (!this._config) return;
    this._render();
    if (Date.now() - this._historyAt > 5 * 60 * 1000) {
      this._historyAt = Date.now();
      this._loadHistory();
    }
  }

  getCardSize() {
    return 12;
  }

  getGridOptions() {
    return { columns: "full", rows: "auto" };
  }

  // ---------- entities ----------

  _entities() {
    const hass = this._hass;
    const reg = Object.values(hass.entities || {}).filter((e) => e.platform === PLATFORM);
    let status = this._config.entity;
    if (!status) status = reg.find((e) => e.translation_key === "status")?.entity_id;
    if (!status) status = Object.keys(hass.states).find((id) => id.startsWith("sensor.") && hass.states[id].attributes?.thermostat && hass.states[id].attributes?.fan_entity);
    if (!status || !hass.states[status]) return null;
    const device = hass.entities?.[status]?.device_id;
    const mine = reg.filter((e) => !device || e.device_id === device);
    const byKey = (key) => mine.find((e) => e.translation_key === key)?.entity_id;
    const a = hass.states[status].attributes;
    const t = a.thermostat || {};
    return {
      status,
      t,
      climate: t.climate_entity,
      temp: t.temperature_sensor,
      hum: t.humidity_sensor,
      g: t.call_g,
      y: t.call_y,
      o: t.call_ob,
      w2: t.call_w2,
      vent: a.fan_entity,
      highest: byKey("highest_co2"),
      speed: byKey("speed"),
      activity: byKey("hvac_activity"),
      caller: byKey("fan_caller"),
      fspeed: byKey("fan_speed"),
      humst: byKey("humidifier_state"),
      firest: byKey("fireplace_state"),
      htarget: byKey("humidity_target"),
      on: byKey("on_setpoint"),
      off: byKey("off_setpoint"),
      filter: byKey("filter_runtime"),
      total: byKey("total_runtime"),
      reset: byKey("reset_filter"),
      fdate: byKey("filter_changed"),
    };
  }

  _on(id) {
    return !!id && this._hass.states[id]?.state === "on";
  }

  _num(id) {
    const v = parseFloat(this._hass.states[id]?.state);
    return Number.isFinite(v) ? v : null;
  }

  _attr(id, key) {
    const v = parseFloat(this._hass.states[id]?.attributes?.[key]);
    return Number.isFinite(v) ? v : null;
  }

  _tempUnit() {
    const e = this._e;
    return this._hass.states[e.temp]?.attributes?.unit_of_measurement || this._hass.config?.unit_system?.temperature || "°F";
  }

  _currentTemp() {
    const e = this._e;
    return e.temp ? this._num(e.temp) : this._attr(e.climate, "current_temperature");
  }

  _currentHum() {
    const e = this._e;
    return e.hum ? this._num(e.hum) : this._attr(e.climate, "current_humidity");
  }

  _setpointText() {
    const c = this._hass.states[this._e.climate];
    if (!c) return "";
    const a = c.attributes, u = this._tempUnit();
    if (Number.isFinite(a.target_temp_low) && Number.isFinite(a.target_temp_high)) return `Set ${a.target_temp_low}–${a.target_temp_high} ${u}`;
    if (Number.isFinite(a.temperature)) return `Set ${a.temperature} ${u}`;
    return c.state === "off" ? "Thermostat off" : "";
  }

  // ---------- actions ----------

  async _call(domain, service, data) {
    try {
      await this._hass.callService(domain, service, data);
    } catch (err) {
      this.dispatchEvent(new CustomEvent("hass-notification", { detail: { message: err?.message || String(err) }, bubbles: true, composed: true }));
    }
  }

  _moreInfo(entityId) {
    if (entityId) this.dispatchEvent(new CustomEvent("hass-more-info", { detail: { entityId }, bubbles: true, composed: true }));
  }

  // ---------- history ----------

  async _loadHistory() {
    const e = this._entities();
    if (!e) return;
    this._e = e;
    const end = new Date();
    const start = new Date(end.getTime() - this._hours * 3600 * 1000);
    const plain = [e.g, e.y, e.o, e.w2, e.vent, e.caller, e.fspeed, e.humst, e.htarget, e.status, e.temp, e.hum, e.highest].filter(Boolean);
    const ws = (ids, attrs) =>
      this._hass.callWS({
        type: "history/history_during_period",
        start_time: start.toISOString(),
        end_time: end.toISOString(),
        entity_ids: ids,
        minimal_response: !attrs,
        no_attributes: !attrs,
        significant_changes_only: false,
      });
    try {
      const [res, cres] = await Promise.all([
        plain.length ? ws([...new Set(plain)], false) : {},
        e.climate ? ws([e.climate], true) : {},
      ]);
      const series = (rows) =>
        (rows || []).map((p) => ({
          t: (p.lu ?? p.lc ?? Date.parse(p.last_updated || p.last_changed) / 1000) * 1000,
          s: p.s ?? p.state,
          a: p.a ?? p.attributes,
        }));
      const data = {};
      for (const id of plain) data[id] = series(res[id]);
      const climate = series(cres[e.climate]);
      // Remember the last attributes on rows where only the state changed.
      let lastA = {};
      for (const p of climate) p.a = lastA = p.a ? { ...lastA, ...p.a } : lastA;
      this._history = { start: start.getTime(), end: end.getTime(), data, climate };
    } catch (err) {
      this._history = { error: err?.message || "History unavailable" };
    }
    this._renderChart();
  }

  // Value of a step series at time t.
  _at(points, t) {
    if (!points?.length) return null;
    let v = null;
    for (const p of points) {
      if (p.t > t) break;
      v = p;
    }
    return v ?? points[0];
  }

  _segments() {
    const h = this._history, e = this._e;
    if (!h?.data) return [];
    const ids = { g: e.g, y: e.y, o: e.o, w2: e.w2, vent: e.vent, caller: e.caller, status: e.status };
    const times = new Set([h.start, h.end]);
    for (const id of Object.values(ids)) for (const p of h.data[id] || []) if (p.t > h.start && p.t < h.end) times.add(p.t);
    const ts = [...times].sort((a, b) => a - b);
    const segs = [];
    const isOn = (id, t) => !!id && this._at(h.data[id], t)?.s === "on";
    // State at t, but only if it was recorded by then (no back-filling from
    // the first row, so runs before the caller sensor existed fall back).
    const stateAt = (id, t) => {
      const pts = id && h.data[id];
      if (!pts?.length || pts[0].t > t) return null;
      const s = this._at(pts, t)?.s;
      return s === "unknown" || s === "unavailable" ? null : s;
    };
    // When the current "on" run of an entity started (null if it's off at t).
    const runStart = (id, t) => {
      const pts = (id && h.data[id]) || [];
      let start = null;
      for (const p of pts) {
        if (p.t > t) break;
        if (p.s === "on") start ??= p.t;
        else start = null;
      }
      return start;
    };
    // G leaks on from the motor taps during ventilation; it only counts as a
    // real call if it came on before the vent fan (same rule as the integration).
    const gCall = (t) => {
      const g = runStart(e.g, t);
      if (g == null) return false;
      const v = runStart(e.vent, t);
      return v == null || g < v;
    };
    for (let i = 0; i < ts.length - 1; i++) {
      const a = ts[i], b = ts[i + 1], mid = a + 1;
      const vent = isOn(e.vent, mid) && ventKind(stateAt(e.caller, mid), stateAt(e.status, mid));
      const modes = modesFrom(gCall(mid), isOn(e.y, mid), isOn(e.o, mid), isOn(e.w2, mid), vent);
      for (const m of modes) {
        const last = segs.findLast?.((s) => s.m === m) ?? [...segs].reverse().find((s) => s.m === m);
        if (last && last.b === a) last.b = b;
        else segs.push({ m, a, b });
      }
    }
    return segs;
  }

  // Blower speed runs from the Fan speed sensor's history: [{ sp, a, b }].
  // Empty until that sensor has recorded something.
  _speedSegments() {
    const h = this._history, e = this._e;
    const pts = (e?.fspeed && h?.data?.[e.fspeed]) || [];
    const end = Math.max(h?.end || 0, Date.now());
    const out = [];
    pts.forEach((p, i) => {
      if (!FAN_SPEEDS.includes(p.s)) return;
      const a = Math.max(p.t, h.start);
      const b = i + 1 < pts.length ? pts[i + 1].t : end;
      if (b <= a) return;
      const last = out[out.length - 1];
      if (last && last.sp === p.s && last.b === a) last.b = b;
      else out.push({ sp: p.s, a, b });
    });
    return out;
  }

  // Humidifier runs from the Humidifier sensor's history: [{ a, b }].
  _humidSegments() {
    const h = this._history, e = this._e;
    const pts = (e?.humst && h?.data?.[e.humst]) || [];
    const end = Math.max(h?.end || 0, Date.now());
    const out = [];
    pts.forEach((p, i) => {
      if (!HUMID_RUNNING.includes(p.s)) return;
      const a = Math.max(p.t, h.start);
      const b = i + 1 < pts.length ? pts[i + 1].t : end;
      if (b <= a) return;
      const last = out[out.length - 1];
      if (last && last.b === a) last.b = b;
      else out.push({ a, b });
    });
    return out;
  }

  _speedNow() {
    const e = this._e, hass = this._hass;
    const s = hass.states[e.fspeed]?.state;
    if (FAN_SPEEDS.includes(s)) return s;
    if (s === "off") return null;
    return hass.states[e.activity]?.attributes?.fan_speed || null;
  }

  // ---------- render ----------

  _render() {
    if (!this._config || !this._hass) return;
    const e = this._entities();
    if (!e) {
      this.shadowRoot.innerHTML = `<ha-card><div style="padding:16px">CO2 Ventilation isn't set up yet. Add the integration under Settings → Devices &amp; services.</div></ha-card>`;
      this._built = false;
      return;
    }
    this._e = e;
    if (!this._built) this._build();
    this._update();
  }

  _build() {
    const e = this._e;
    const configured = e.climate || e.g || e.y || e.w2;
    this.shadowRoot.innerHTML = `
<style>
  ha-card { padding: 16px; }
  .head { display:flex; align-items:center; gap:10px; margin-bottom:12px; }
  .head ha-icon { color:var(--secondary-text-color); }${SPIN_CSS}
  .title { font-size:18px; font-weight:500; flex:1; color:var(--primary-text-color); }
  .pill { font-size:12px; padding:4px 10px; border-radius:999px; white-space:nowrap; background:var(--secondary-background-color); color:var(--secondary-text-color); }
  .calls { display:flex; flex-wrap:wrap; gap:6px; margin-bottom:12px; }
  .chip { display:inline-flex; align-items:center; gap:6px; font-size:12px; padding:4px 10px; border-radius:999px; border:1px solid var(--divider-color); color:var(--disabled-text-color, var(--secondary-text-color)); }
  .chip b { font-weight:500; }
  .chip i { width:7px; height:7px; border-radius:50%; background:var(--divider-color); }
  .chip.on { color:var(--primary-text-color); background:var(--secondary-background-color); }
  .chip.on i { background:#1baf7a; }
  .stats { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:8px; margin-bottom:12px; }
  .stat { background:var(--secondary-background-color); border-radius:12px; padding:10px 12px; cursor:pointer; min-width:0; }
  .stat .k { font-size:12px; color:var(--secondary-text-color); }
  .stat .v { font-size:22px; font-weight:500; color:var(--primary-text-color); font-variant-numeric:tabular-nums; }
  .stat .v small { font-size:13px; font-weight:400; color:var(--secondary-text-color); }
  .stat .s { font-size:12px; color:var(--secondary-text-color); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .bar { display:flex; align-items:center; justify-content:space-between; border-top:1px solid var(--divider-color); padding-top:10px; margin-bottom:4px; }
  .sub { font-size:13px; color:var(--secondary-text-color); }
  .seg { display:flex; gap:4px; }
  .seg button, .btn { border:1px solid var(--divider-color); background:transparent; color:var(--primary-text-color); border-radius:16px; padding:3px 11px; font:inherit; font-size:12px; cursor:pointer; }
  .seg button.on { background:var(--primary-color); border-color:var(--primary-color); color:var(--text-primary-color,#fff); }
  .legend { display:flex; flex-wrap:wrap; gap:4px 14px; font-size:12px; color:var(--secondary-text-color); margin:6px 0 2px; }
  .legend span { display:flex; align-items:center; gap:4px; }
  .legend i { width:10px; height:10px; border-radius:2px; display:inline-block; }
  .chart { position:relative; touch-action:pan-y; }
  .tip { position:absolute; top:0; pointer-events:none; background:var(--card-background-color); border:1px solid var(--divider-color); border-radius:8px; padding:6px 9px; font-size:12px; color:var(--secondary-text-color); line-height:1.5; white-space:nowrap; display:none; }
  .tip b { color:var(--primary-text-color); font-weight:500; }
  .totals { display:grid; grid-template-columns:repeat(var(--cols, 4),minmax(0,1fr)); gap:8px; border-top:1px solid var(--divider-color); padding-top:10px; margin-top:4px; }
  .totals div { font-size:12px; color:var(--secondary-text-color); min-width:0; }
  .totals .n { display:flex; align-items:center; gap:5px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .totals .n i { width:8px; height:8px; border-radius:2px; flex-shrink:0; }
  .totals .v { font-size:15px; font-weight:500; color:var(--primary-text-color); font-variant-numeric:tabular-nums; }
  .run { border-top:1px solid var(--divider-color); margin-top:10px; padding-top:10px; display:grid; grid-template-columns:minmax(0,1fr) minmax(0,1fr) auto; gap:8px 12px; align-items:center; }
  .run .k { font-size:12px; color:var(--secondary-text-color); display:flex; align-items:center; gap:6px; }
  .run .v { font-size:20px; font-weight:500; color:var(--primary-text-color); font-variant-numeric:tabular-nums; }
  .run .v small { font-size:13px; font-weight:400; color:var(--secondary-text-color); }
  .run .s { font-size:12px; color:var(--secondary-text-color); }
  .speeds { margin-top:10px; }
  .speeds .k { font-size:12px; color:var(--secondary-text-color); margin-bottom:6px; }
  .speeds .grid { display:grid; grid-template-columns:repeat(5,minmax(0,1fr)); gap:8px; }
  .speeds .t { background:var(--secondary-background-color); border-radius:10px; padding:8px 10px; min-width:0; }
  .speeds .n { font-size:12px; color:var(--secondary-text-color); display:flex; align-items:center; gap:5px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .speeds .n i { width:8px; height:8px; border-radius:2px; flex-shrink:0; }
  .speeds .v { font-size:15px; font-weight:500; color:var(--primary-text-color); font-variant-numeric:tabular-nums; }
  .dot { width:8px; height:8px; border-radius:50%; background:var(--divider-color); display:inline-block; }
  .dot.on { background:#1baf7a; }
  .btn.warn { border-color:var(--error-color,#d03b3b); color:var(--error-color,#d03b3b); }
  .btn.solid { background:var(--error-color,#d03b3b); border-color:var(--error-color,#d03b3b); color:#fff; }
  .link { background:none; border:none; padding:0; font:inherit; font-size:12px; color:var(--primary-color); cursor:pointer; }
  .panel { grid-column:1 / -1; display:none; align-items:center; flex-wrap:wrap; gap:8px; background:var(--secondary-background-color); border-radius:10px; padding:10px 12px; font-size:13px; color:var(--primary-text-color); }
  .panel.open { display:flex; }
  .panel .msg { flex:1 1 220px; }
  .panel input[type=date] { font:inherit; font-size:13px; color:var(--primary-text-color); background:var(--card-background-color); border:1px solid var(--divider-color); border-radius:6px; padding:4px 6px; color-scheme:light dark; }
  .panel .err { flex-basis:100%; font-size:12px; color:var(--error-color,#d03b3b); }
  .note { font-size:13px; color:var(--secondary-text-color); padding:4px 0 8px; }
  svg text { font-size:11px; fill:var(--secondary-text-color); font-family:inherit; }
  @media (max-width: 480px) { .stats { grid-template-columns:1fr 1fr; } .totals { grid-template-columns:1fr 1fr; } .speeds .grid { grid-template-columns:repeat(3,minmax(0,1fr)); } }
</style>
<ha-card>
  <div class="head"><ha-icon icon="mdi:thermostat"></ha-icon><div class="title">${esc(this._config.title || "Thermostat")}</div><ha-icon icon="mdi:fan" class="fan" id="fanicon"></ha-icon><span class="pill" id="pill"></span></div>
  ${configured ? "" : `<div class="note">Pick your thermostat and its call inputs under CO2 Ventilation → Configure → Thermostat to fill in this card.</div>`}
  <div class="calls" id="calls"></div>
  <div class="stats">
    <div class="stat" id="st_temp"><div class="k">Temperature</div><div class="v" id="v_temp"></div><div class="s" id="s_temp"></div></div>
    <div class="stat" id="st_hum"><div class="k">Humidity</div><div class="v" id="v_hum"></div><div class="s" id="s_hum"></div></div>
    <div class="stat" id="st_co2"><div class="k">Highest CO₂</div><div class="v" id="v_co2"></div><div class="s" id="s_co2"></div></div>
  </div>
  <div class="bar"><span class="sub" id="rangetxt"></span><span class="seg" id="range">${RANGES.map(([h, l]) => `<button data-h="${h}">${l}</button>`).join("")}</span></div>
  <div class="legend" id="legend">${this._legend()}</div>
  <div class="chart" id="chart"><div id="svg"></div><div class="tip" id="tip"></div></div>
  <div class="totals" id="totals"></div>
  ${e.filter || e.total ? `<div class="run">
    <div><div class="k"><span class="dot" id="rundot"></span>Since filter change</div><div class="v" id="v_filter"></div><div class="s"><span id="s_filter"></span>${e.fdate ? ` \u00b7 <button class="link" id="editdate">Change date</button>` : ""}</div></div>
    <div><div class="k">Total fan runtime</div><div class="v" id="v_total"></div><div class="s">Since the motor was installed</div></div>
    ${e.reset ? `<button class="btn" id="reset">Reset filter</button>` : "<span></span>"}
    <div class="panel" id="confirm" role="alertdialog" aria-label="Confirm filter reset">
      <span class="msg">Reset the filter runtime to 0 h and set the last change to today?</span>
      <button class="btn" id="confirm_no">Cancel</button><button class="btn solid" id="confirm_yes">Reset</button>
    </div>
    <div class="panel" id="datepanel">
      <span class="msg">Last filter change</span>
      <input type="date" id="dateinput" aria-label="Last filter change date">
      <button class="btn" id="date_no">Cancel</button><button class="btn" id="date_yes">Save</button>
      <span class="err" id="dateerr"></span>
    </div>
  </div>` : ""}
  ${e.fspeed ? `<div class="speeds"><div class="k" id="speedstxt">Fan time by speed</div><div class="grid" id="speedtiles"></div></div>` : ""}
</ha-card>`;
    const $ = (id) => this.shadowRoot.getElementById(id);
    $("range").querySelectorAll("button").forEach((b) =>
      b.addEventListener("click", () => {
        this._hours = Number(b.dataset.h);
        this._history = null;
        this._historyAt = Date.now();
        this._update();
        this._renderChart();
        this._loadHistory();
      })
    );
    $("st_temp").addEventListener("click", () => this._moreInfo(e.temp || e.climate));
    $("st_hum").addEventListener("click", () => this._moreInfo(e.hum || e.climate));
    $("st_co2").addEventListener("click", () => this._moreInfo(e.highest));
    const panel = (id, open) => $(id)?.classList.toggle("open", open);
    $("reset")?.addEventListener("click", () => {
      panel("datepanel", false);
      panel("confirm", true);
    });
    $("confirm_no")?.addEventListener("click", () => panel("confirm", false));
    $("confirm_yes")?.addEventListener("click", () => {
      panel("confirm", false);
      this._call("button", "press", { entity_id: e.reset });
    });
    $("editdate")?.addEventListener("click", () => {
      panel("confirm", false);
      const input = $("dateinput");
      const today = localISO(new Date());
      input.max = today;
      const cur = this._hass.states[e.fdate]?.state;
      input.value = /^\d{4}-\d{2}-\d{2}$/.test(cur || "") ? cur : today;
      $("dateerr").textContent = "";
      panel("datepanel", true);
      input.focus();
    });
    $("dateinput")?.addEventListener("input", () => ($("dateerr").textContent = ""));
    $("date_no")?.addEventListener("click", () => panel("datepanel", false));
    $("date_yes")?.addEventListener("click", async () => {
      const v = $("dateinput").value;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) {
        $("dateerr").textContent = "Pick a date first.";
        return;
      }
      if (v > localISO(new Date())) {
        $("dateerr").textContent = "The date can't be in the future.";
        return;
      }
      panel("datepanel", false);
      await this._call("date", "set_value", { entity_id: e.fdate, date: v });
    });
    const chart = $("chart");
    const move = (ev) => {
      const svg = chart.querySelector("svg");
      if (!svg || !this._geom) return;
      const r = svg.getBoundingClientRect();
      const px = ((ev.clientX - r.left) / r.width) * this._geom.W;
      if (px < this._geom.L || px > this._geom.W - this._geom.R) return this._hideTip();
      this._hover = this._geom.t(px);
      this._showTip(px, r);
    };
    chart.addEventListener("pointermove", move);
    chart.addEventListener("pointerdown", move);
    chart.addEventListener("pointerleave", () => this._hideTip());
    this._built = true;
    this._renderChart();
  }

  // Name for a G-only call from the integration settings (e.g. "Fan/Humidifier").
  _gLabel() {
    return this._hass?.states[this._e?.activity]?.attributes?.g_label || null;
  }

  _ml(m) {
    return m === "fan" ? this._gLabel() || MODE_LABEL.fan : MODE_LABEL[m];
  }

  _legend() {
    const modes = [...LEGEND_MODES, ...(this._e?.humst ? ["humid"] : []), ...(this._e?.firest ? ["fire"] : [])].map((m) => `<span><i style="background:${MODE_COLOR[m]}"></i>${esc(m === "remote" ? "Remote or by hand" : this._ml(m))}</span>`).join("");
    const speeds = this._e?.fspeed ? `<span>Fan speed ${FAN_SPEEDS.map((sp) => `<i style="background:${SPEED_COLOR[sp]}" title="${SPEED_LABELS[sp]}"></i>`).join("")} low to high</span>` : "";
    return modes + speeds;
  }

  // Is G really calling? The integration filters out leakage from the motor
  // taps during ventilation (calls.g); older versions fall back to the input.
  _gNow() {
    const calls = this._hass.states[this._e.activity]?.attributes?.calls;
    return calls && typeof calls.g === "boolean" ? calls.g : this._on(this._e.g);
  }

  // Lane key for the ventilation fan right now, or false if it's off.
  _ventNow() {
    const e = this._e;
    if (!this._on(e.vent)) return false;
    return ventKind(this._hass.states[e.caller]?.state, this._hass.states[e.status]?.state);
  }

  _update() {
    const e = this._e, hass = this._hass;
    const $ = (id) => this.shadowRoot.getElementById(id);
    if (!$("pill")) return;

    const ventKey = this._ventNow();
    const vent = !!ventKey;
    const modes = modesFrom(this._gNow(), this._on(e.y), this._on(e.o), this._on(e.w2), ventKey);
    const main = modes.filter((m) => m !== ventKey);
    const pill = $("pill");
    const defrost = this._on(e.y) && this._on(e.o) && this._on(e.w2);
    const extra = ventKey && ventKey !== "vent" ? ` + ${ventKey === "remote" ? "remote" : ventKey === "fire" ? "fireplace" : "fan by hand"}` : "";
    const humidOn = HUMID_RUNNING.includes(hass.states[e.humst]?.state);
    let label = defrost ? "Defrost, heat strips on" : main.length ? main.map((m) => this._ml(m)).join(" + ") + extra : vent ? MODE_LABEL[ventKey] : humidOn ? "Humidifying" : "Idle";
    if (humidOn && label !== "Humidifying") label += " + humidifying";
    const color = MODE_COLOR[main[0] || ventKey || (humidOn ? "humid" : "")];
    const spNow = this._speedNow();
    pill.textContent = spNow ? `${label} \u00b7 ${SPEED_LABELS[spNow]}` : label;
    pill.style.background = color ? `${color}26` : "";
    pill.style.color = color ? "var(--primary-text-color)" : "";

    const speed = hass.states[e.speed]?.state;
    // The blower runs for any thermostat call or the ventilation fan. Heat and
    // cooling run it at full speed; ventilation alone at the chosen speed.
    const blower = this._gNow() || this._on(e.y) || this._on(e.w2) || vent;
    const fullSpeed = this._on(e.y) || this._on(e.w2);
    const actual = hass.states[e.activity]?.attributes?.fan_speed;
    setSpin($("fanicon"), blower, actual ? SPIN_SECONDS[actual] || 0.9 : fullSpeed ? 0.6 : vent && !this._gNow() ? SPIN_SECONDS[speed] || 1.1 : 0.9);
    $("fanicon").setAttribute("aria-label", blower ? "Blower running" : "Blower off");
    $("fanicon").title = blower ? "Blower running" : "Blower off";
    const speedTxt = SPEED_LABELS[speed] || "";
    const chips = [
      [e.g, "G", this._gLabel() || "Fan"],
      [e.y, "Y", "Compressor"],
      [e.o, "O", "Cool valve"],
      [e.w2, "W2", "Heat strips"],
      [e.vent, "Vent", ventKey === "remote" ? "Remote" : ventKey === "hand" ? "By hand" : ventKey === "fire" ? "Fireplace" : speedTxt || "CO₂ fan"],
    ]
      .filter(([id]) => id)
      .map(([id, k, n]) => `<span class="chip ${(id === e.g ? this._gNow() : this._on(id)) ? "on" : ""}" title="${esc(id)}"><i></i><b>${k}</b> ${esc(n)}</span>`)
      .join("");
    if ($("calls").innerHTML !== chips) $("calls").innerHTML = chips;
    const legend = this._legend();
    if ($("legend") && $("legend").innerHTML !== legend) $("legend").innerHTML = legend;

    const u = this._tempUnit();
    const temp = this._currentTemp(), hum = this._currentHum(), co2 = this._num(e.highest);
    $("v_temp").innerHTML = temp == null ? "—" : `${temp.toFixed(1)}<small> ${esc(u)}</small>`;
    $("s_temp").textContent = this._setpointText();
    $("v_hum").innerHTML = hum == null ? "—" : `${Math.round(hum)}<small> %</small>`;
    const hvacAction = hass.states[e.climate]?.attributes?.hvac_action;
    $("s_hum").textContent = hvacAction ? `Nest: ${String(hvacAction).replace(/_/g, " ")}` : "";
    $("v_co2").innerHTML = co2 == null ? "—" : `${Math.round(co2)}<small> ppm</small>`;
    const src = hass.states[e.highest]?.attributes?.source;
    $("s_co2").textContent = src ? (hass.states[src]?.attributes?.friendly_name || src).replace(/\s*(carbon dioxide|co2)\s*$/i, "") : "";

    $("rangetxt").textContent = `Last ${RANGES.find(([h]) => h === this._hours)?.[1].replace("7 d", "7 days").replace(" h", " hours") || this._hours + " hours"}`;
    $("range").querySelectorAll("button").forEach((b) => b.classList.toggle("on", Number(b.dataset.h) === this._hours));

    if ($("v_filter")) {
      const f = this._num(e.filter), tot = this._num(e.total);
      $("v_filter").innerHTML = `${fmtHours(f)}<small> h</small>`;
      $("v_total").innerHTML = `${fmtHours(tot)}<small> h</small>`;
      const changed = hass.states[e.fdate]?.state;
      const reset = hass.states[e.filter]?.attributes?.last_reset_at;
      if (/^\d{4}-\d{2}-\d{2}$/.test(changed || "")) {
        const [yy, mm, dd] = changed.split("-").map(Number);
        const d = new Date(yy, mm - 1, dd);
        const days = Math.round((new Date().setHours(0, 0, 0, 0) - d.getTime()) / 86400000);
        const ago = days <= 0 ? "today" : days === 1 ? "1 day ago" : `${days} days ago`;
        $("s_filter").textContent = `Changed ${d.toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" })}, ${ago}`;
      } else if (reset) {
        $("s_filter").textContent = `Since ${new Date(reset).toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" })}`;
      } else {
        $("s_filter").textContent = "Change date not set";
      }
      $("rundot").classList.toggle("on", !!hass.states[e.total]?.attributes?.running);
    }

    // Keep the live end of the chart fresh once a minute.
    if (Date.now() - (this._chartAt || 0) > 60000) this._renderChart();
  }

  _renderChart() {
    const box = this.shadowRoot.getElementById("svg");
    if (!box) return;
    this._chartAt = Date.now();
    const h = this._history;
    if (!h) {
      box.innerHTML = `<div class="sub" style="padding:40px 0;text-align:center">Loading history…</div>`;
      return;
    }
    if (h.error) {
      box.innerHTML = `<div class="sub" style="padding:40px 0;text-align:center">${esc(h.error)}</div>`;
      return;
    }
    const e = this._e;
    const W = 640, L = 62, R = 10;
    const start = h.start, end = Math.max(h.end, Date.now());
    const x = (t) => L + ((t - start) / (end - start)) * (W - L - R);
    this._geom = { W, L, R, t: (px) => start + ((px - L) / (W - L - R)) * (end - start) };
    const segs = this._segments();
    this._segs = segs;

    const num = (id) => (h.data[id] || []).map((p) => ({ t: p.t, v: parseFloat(p.s) })).filter((p) => Number.isFinite(p.v));
    const fromClimate = (key) => (h.climate || []).map((p) => ({ t: p.t, v: parseFloat(p.a?.[key]) })).filter((p) => Number.isFinite(p.v));
    const temp = e.temp ? num(e.temp) : fromClimate("current_temperature");
    const hum = e.hum ? num(e.hum) : fromClimate("current_humidity");
    const co2 = num(e.highest);
    const setLo = fromClimate("target_temp_low"), setHi = fromClimate("target_temp_high"), setOne = fromClimate("temperature");
    const nowAdd = (arr, v) => (v != null ? [...arr, { t: end, v }] : arr);
    this._lines = {
      temp: nowAdd(temp, this._currentTemp()),
      hum: nowAdd(hum, this._currentHum()),
      co2: nowAdd(co2, this._num(e.highest)),
    };

    // 13-px activity lanes, then the three panels and the time axis.
    const lanes = [...LANES, ...(e.humst ? ["humid"] : []), ...(e.firest ? ["fire"] : [])];
    const P = 13 * (lanes.length - 5); // panels shift down for lanes past the fifth
    let svg = `<svg viewBox="0 0 ${W} ${430 + P}" width="100%" role="img" aria-label="Thermostat activity over the last ${this._hours} hours, with temperature, humidity and CO2 below on the same time axis">`;

    // Activity lanes
    svg += `<text x="${L}" y="11">Activity</text>`;
    const speedSegs = this._speedSegments();
    this._speedSegs = speedSegs;
    const humidSegs = this._humidSegments();
    this._humidSegs = humidSegs;
    lanes.forEach((m, i) => {
      const y0 = 18 + i * 13;
      svg += `<text x="${L - 6}" y="${y0 + 9}" text-anchor="end">${MODE_LANE[m]}</text>`;
      svg += `<rect x="${L}" y="${y0 + 1}" width="${W - L - R}" height="10" rx="2" fill="var(--divider-color)" opacity=".45"/>`;
      if (m === "speed") {
        for (const s of speedSegs) svg += `<rect x="${x(s.a).toFixed(1)}" y="${y0 + 1}" width="${Math.max(1.5, x(s.b) - x(s.a)).toFixed(1)}" height="10" rx="2" style="fill:${SPEED_COLOR[s.sp]}"><title>${SPEED_LABELS[s.sp]}</title></rect>`;
        return;
      }
      if (m === "humid") {
        for (const s of humidSegs) svg += `<rect x="${x(s.a).toFixed(1)}" y="${y0 + 1}" width="${Math.max(1.5, x(s.b) - x(s.a)).toFixed(1)}" height="10" rx="2" fill="${MODE_COLOR.humid}"/>`;
        return;
      }
      for (const s of segs) if (laneOf(s.m) === m) svg += `<rect x="${x(s.a).toFixed(1)}" y="${y0 + 1}" width="${Math.max(1.5, x(s.b) - x(s.a)).toFixed(1)}" height="10" rx="2" fill="${MODE_COLOR[m]}"/>`;
    });

    const u = this._tempUnit();
    const on = this._num(e.on), off = this._num(e.off);
    const setRefs = [];
    const setSeries = [];
    if (setLo.length && setHi.length) setSeries.push([setLo, "#eb6834"], [setHi, "#2a78d6"]);
    else if (setOne.length) setSeries.push([setOne, "#888780"]);
    svg += this._panel(`Temperature (${u})`, this._lines.temp, 106 + P, 72, "#eb6834", segs, x, start, end, setSeries, 1);
    // The humidifier's target, dashed, when it has history.
    const target = e.htarget ? num(e.htarget) : [];
    const humSeries = target.length ? [[nowAdd(target, this._num(e.htarget)), "#2a78d6"]] : [];
    svg += this._panel("Humidity (%)", this._lines.hum, 204 + P, 60, "#2a78d6", segs, x, start, end, humSeries, 0);
    if (on != null) setRefs.push([on, "#d03b3b", `On ${Math.round(on)}`]);
    if (off != null) setRefs.push([off, "#0ca30c", `Off ${Math.round(off)}`]);
    svg += this._panel("Highest CO₂ (ppm)", this._lines.co2, 290 + P, 92, "#1baf7a", segs, x, start, end, [], 0, setRefs);

    // Time axis: every hour (6 h), every 4 hours on the clock (24 h), or
    // each midnight (7 d). Walk hour by hour so the 4-hour marks land on
    // 12, 4, 8... whatever hour it is now (and stay right across DST).
    const stepH = this._hours <= 6 ? 1 : this._hours <= 24 ? 4 : 24;
    const axisY = 410 + P;
    const first = new Date(start);
    first.setMinutes(0, 0, 0);
    for (let t = first.getTime() + 3600000; t < end; t += 3600000) {
      const d = new Date(t);
      if (d.getMinutes() || d.getHours() % stepH) continue;
      const px = x(t);
      // Skip labels that would be cut off at the left edge or run into "Now".
      if (px < L + 14 || px > W - R - 40) continue;
      const lbl = stepH === 24 ? d.toLocaleDateString([], { weekday: "short" }) : d.getHours() === 0 ? d.toLocaleDateString([], { month: "short", day: "numeric" }) : d.toLocaleTimeString([], { hour: "numeric" });
      svg += `<line x1="${px.toFixed(1)}" x2="${px.toFixed(1)}" y1="${axisY - 15}" y2="${axisY - 11}" stroke="var(--divider-color)" stroke-width="1"/>`;
      svg += `<text x="${px.toFixed(1)}" y="${axisY}" text-anchor="middle">${esc(lbl)}</text>`;
    }
    svg += `<text x="${W - R}" y="${axisY}" text-anchor="end">Now</text>`;
    svg += `<line id="cross" x1="0" x2="0" y1="18" y2="${384 + P}" stroke="var(--secondary-text-color)" stroke-width="1" stroke-dasharray="2 3" visibility="hidden"/>`;
    svg += `</svg>`;
    box.innerHTML = svg;

    // Runtime totals for the window
    const totals = {};
    for (const s of segs) totals[laneOf(s.m)] = (totals[laneOf(s.m)] || 0) + (s.b - s.a);
    // Remote shows only when it ran in this window, to keep the row short.
    if (e.humst) totals.humid = humidSegs.reduce((n, s) => n + (s.b - s.a), 0);
    const show = ["heat", "strips", "cool", "vent", ...(totals.remote ? ["remote"] : []), ...(e.humst ? ["humid"] : []), ...(e.firest ? ["fire"] : [])];
    const tot = this.shadowRoot.getElementById("totals");
    if (tot) tot.style.setProperty("--cols", show.length);
    if (tot) tot.innerHTML = show.map((m) => `<div><div class="n"><i style="background:${MODE_COLOR[m]}"></i>${esc(m === "remote" ? "Remote / by hand" : this._ml(m))}</div><div class="v">${fmtDur(totals[m] || 0)}</div></div>`).join("");

    // Fan time at each speed in the window. Blank until the Fan speed sensor
    // has history; if it started partway through, say from when.
    const tiles = this.shadowRoot.getElementById("speedtiles");
    if (tiles) {
      const bySpeed = {};
      for (const s of speedSegs) bySpeed[s.sp] = (bySpeed[s.sp] || 0) + (s.b - s.a);
      const pts = h.data[e.fspeed] || [];
      const recorded = pts.length > 0;
      const from = recorded && pts[0].t > start + 60000 ? pts[0].t : null;
      const txt = this.shadowRoot.getElementById("speedstxt");
      if (txt) txt.textContent = `Fan time by speed${from ? ` \u00b7 recorded since ${new Date(from).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}` : ""}`;
      tiles.innerHTML = FAN_SPEEDS.map((sp) => `<div class="t"><div class="n"><i style="background:${SPEED_COLOR[sp]}"></i>${SPEED_LABELS[sp]}</div><div class="v">${recorded ? fmtDur(bySpeed[sp] || 0) : "\u2014"}</div></div>`).join("");
    }
  }

  _panel(title, pts, y0, ph, color, segs, x, start, end, setSeries, decimals, refs = []) {
    let s = `<text x="${this._geom.L}" y="${y0 - 5}">${title}</text>`;
    for (const sg of segs) if (sg.m !== "fan") s += `<rect x="${x(sg.a).toFixed(1)}" y="${y0}" width="${Math.max(1, x(sg.b) - x(sg.a)).toFixed(1)}" height="${ph}" fill="${MODE_COLOR[sg.m]}" opacity="${["vent", "remote", "hand", "fire"].includes(sg.m) ? 0.1 : 0.13}"/>`;
    const vals = [...pts.map((p) => p.v), ...setSeries.flatMap(([a]) => a.map((p) => p.v)), ...refs.map(([v]) => v)];
    if (!pts.length) {
      s += `<rect x="${this._geom.L}" y="${y0}" width="${640 - this._geom.L - this._geom.R}" height="${ph}" fill="none" stroke="var(--divider-color)"/>`;
      s += `<text x="${(640 + this._geom.L) / 2}" y="${y0 + ph / 2 + 4}" text-anchor="middle">No data</text>`;
      return s;
    }
    let lo = Math.min(...vals), hi = Math.max(...vals);
    const pad = Math.max((hi - lo) * 0.12, decimals ? 0.5 : 2);
    lo -= pad;
    hi += pad;
    if (!decimals) {
      // Round the axis to tidy numbers (e.g. 550 / 750 / 950 ppm).
      const base = hi - lo > 300 ? 50 : hi - lo > 60 ? 10 : 2;
      lo = Math.floor(lo / (2 * base)) * 2 * base;
      hi = Math.ceil(hi / (2 * base)) * 2 * base;
    }
    const y = (v) => y0 + (1 - (v - lo) / (hi - lo)) * ph;
    for (let i = 0; i <= 2; i++) {
      const v = lo + ((hi - lo) * i) / 2;
      s += `<line x1="${this._geom.L}" x2="${640 - this._geom.R}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}" stroke="var(--divider-color)" stroke-width="1"/>`;
      s += `<text x="${this._geom.L - 6}" y="${(y(v) + 4).toFixed(1)}" text-anchor="end">${decimals ? v.toFixed(1) : Math.round(v)}</text>`;
    }
    for (const [v, c, t] of refs) {
      s += `<line x1="${this._geom.L}" x2="${640 - this._geom.R}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}" stroke="${c}" stroke-dasharray="4 4" stroke-width="1.2"/>`;
      s += `<text x="${this._geom.L + 4}" y="${(y(v) - 3).toFixed(1)}" style="fill:${c}">${t}</text>`;
    }
    const step = (arr) => {
      let d = "", prev = null;
      for (const p of arr) {
        if (p.t < start) { prev = p; continue; }
        if (!d) d = `M${x(start).toFixed(1)},${y((prev || p).v).toFixed(1)}`;
        d += `H${x(p.t).toFixed(1)}V${y(p.v).toFixed(1)}`;
        prev = p;
      }
      if (prev) d = (d || `M${x(start).toFixed(1)},${y(prev.v).toFixed(1)}`) + `H${x(end).toFixed(1)}`;
      return d;
    };
    for (const [arr, c] of setSeries) s += `<path d="${step(arr)}" fill="none" stroke="${c}" stroke-width="1.2" stroke-dasharray="4 4"/>`;
    const inRange = pts.filter((p) => p.t >= start);
    const before = pts.filter((p) => p.t < start).pop();
    const line = [...(before ? [{ t: start, v: before.v }] : []), ...inRange];
    if (line.length > 1) s += `<path d="${line.map((p, i) => `${i ? "L" : "M"}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join("")}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;
    const last = line[line.length - 1];
    if (last) s += `<circle cx="${x(last.t).toFixed(1)}" cy="${y(last.v).toFixed(1)}" r="4" fill="${color}" stroke="var(--card-background-color)" stroke-width="2"/>`;
    return s;
  }

  _showTip(px, rect) {
    const t = this._hover;
    const tip = this.shadowRoot.getElementById("tip");
    const cross = this.shadowRoot.getElementById("cross");
    if (!tip || !cross || t == null) return;
    cross.setAttribute("x1", px);
    cross.setAttribute("x2", px);
    cross.setAttribute("visibility", "visible");
    const near = (arr) => {
      let best = null;
      for (const p of arr || []) if (p.t <= t) best = p;
      return best ?? arr?.[0];
    };
    const modes = (this._segs || []).filter((s) => s.a <= t && s.b > t).map((s) => this._ml(s.m));
    const sp = (this._speedSegs || []).find((s) => s.a <= t && s.b > t)?.sp;
    if ((this._humidSegs || []).some((s) => s.a <= t && s.b > t)) modes.push("humidifying");
    const tv = near(this._lines.temp), hv = near(this._lines.hum), cv = near(this._lines.co2);
    const d = new Date(t);
    const when = this._hours > 24 ? d.toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" }) : d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    tip.innerHTML = `<b>${esc(when)}</b><br>${esc(modes.join(" + ") || "Idle")}${sp ? ` \u00b7 fan ${esc(SPEED_LABELS[sp])}` : ""}<br>${tv ? `${tv.v.toFixed(1)} ${esc(this._tempUnit())}` : "—"} · ${hv ? `${Math.round(hv.v)} %` : "—"}<br>CO₂ ${cv ? Math.round(cv.v) : "—"} ppm`;
    tip.style.display = "block";
    const scale = rect.width / this._geom.W;
    const left = px * scale;
    const w = tip.offsetWidth;
    tip.style.left = `${left + 10 + w > rect.width ? left - w - 10 : left + 10}px`;
    tip.style.top = `${119 * scale}px`;
  }

  _hideTip() {
    this._hover = null;
    const tip = this.shadowRoot.getElementById("tip");
    const cross = this.shadowRoot.getElementById("cross");
    if (tip) tip.style.display = "none";
    if (cross) cross.setAttribute("visibility", "hidden");
  }
}

if (!customElements.get("co2-thermostat-card")) {
  customElements.define("co2-thermostat-card", Co2ThermostatCard);
  window.customCards = window.customCards || [];
  window.customCards.push({
    type: "co2-thermostat-card",
    name: "CO2 Ventilation: thermostat history",
    description: "What the thermostat is calling for, 24-hour activity with temperature, humidity and CO2, and fan runtime with a filter reset.",
    preview: false,
    documentationURL: "https://github.com/stephencorrell-ops/ha-co2-ventilation",
  });
}
})();
