// clickview UI: plain JavaScript, no build step, no framework.
// Routing is hash based: #/<cluster>/<page>[?query]
// Every page is built from SQL over ClickHouse system tables, sent through
// POST /api/clusters/<cluster>/query. When the cluster has several nodes the
// UI reads clusterAllReplicas('<remote_cluster>', system.X) so each row
// carries the node it came from (displayName()).
"use strict";

const state = {
  config: null,
  cluster: null,
  topo: null,          // { cluster, nodes, shards, candidates } from /topology
  page: "overview",
  timers: [],          // cleared on every page change
};

// ---------------------------------------------------------------- helpers

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const main = () => $("#main");
// What the signed-in user may do here. The server enforces the same rules;
// the UI only greys out buttons that would be refused.
const role = () => state.config?.role || "viewer";
const canWrite = () => !state.cluster?.read_only && role() === "admin";
const canOperate = () => !state.cluster?.read_only && (role() === "admin" || role() === "operator");

// SQL literals and identifiers.
const lit = (s) => "'" + String(s).replace(/\\/g, "\\\\").replace(/'/g, "\\'") + "'";
const ident = (s) => "`" + String(s).replace(/\\/g, "\\\\").replace(/`/g, "\\`") + "`";
const fq = (db, t) => `${ident(db)}.${ident(t)}`;
// Every node, or just the connected one when there is no remote cluster.
const S = (t) => (state.topo?.cluster ? `clusterAllReplicas(${lit(state.topo.cluster)}, system.${t})` : `system.${t}`);
// One replica per shard: for logical totals (rows) that must not count replicas twice.
const S1 = (t) => (state.topo?.cluster ? `cluster(${lit(state.topo.cluster)}, system.${t})` : `system.${t}`);
const onCluster = () => (state.topo?.cluster ? ` ON CLUSTER ${lit(state.topo.cluster)}` : "");
const multiNode = () => (state.topo?.nodes?.length || 0) > 1;
const SYSTEM_DBS = ["system", "INFORMATION_SCHEMA", "information_schema"];

function fmtNum(n) {
  if (n === null || n === undefined || n === "") return "–";
  return Number(n).toLocaleString("en-US");
}
function fmtQty(n) {
  if (n === null || n === undefined || n === "") return "–";
  n = Number(n);
  const u = ["", "K", "M", "B", "T", "Q"];
  let i = 0;
  while (Math.abs(n) >= 1000 && i < u.length - 1) { n /= 1000; i++; }
  return (i === 0 ? n.toFixed(0) : n.toFixed(n < 10 ? 2 : 1)) + u[i];
}
function fmtBytes(b) {
  if (b === null || b === undefined || b === "") return "–";
  b = Number(b);
  const u = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
  let i = 0;
  while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
  return (i === 0 ? b : b.toFixed(b < 10 ? 2 : 1)) + " " + u[i];
}
function fmtDurMs(ms) {
  ms = Number(ms) || 0;
  if (ms === 0) return "0s";
  if (ms < 1) return (ms * 1000).toFixed(0) + "µs";
  if (ms < 1000) return ms.toFixed(0) + "ms";
  const s = ms / 1000;
  if (s < 60) return s.toFixed(1) + "s";
  const m = Math.floor(s / 60), rs = Math.floor(s % 60);
  if (m < 60) return `${m}m ${String(rs).padStart(2, "0")}s`;
  const h = Math.floor(m / 60), rm = m % 60;
  if (h < 48) return `${h}h ${String(rm).padStart(2, "0")}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}
const fmtSec = (s) => fmtDurMs(Number(s) * 1000);
const fmtTime = (v) => (v ? new Date(String(v).replace(" ", "T")).toLocaleString() : "–");
const fmtClock = (ms) => new Date(Number(ms)).toLocaleTimeString();
const ratio = (c, u) => (Number(c) > 0 ? (Number(u) / Number(c)).toFixed(1) + "×" : "–");
const pct = (a, b) => (Number(b) > 0 ? (100 * Number(a)) / Number(b) : 0);

function bar(p, warn = 75, crit = 90, extra = "") {
  const v = Math.max(0, Math.min(100, Number(p) || 0));
  const cls = v >= crit ? "crit" : v >= warn ? "warn" : "";
  return `<div class="barcell"><div class="bar ${cls} ${extra}"><i style="width:${v}%"></i></div><span>${v.toFixed(0)}%</span></div>`;
}
function progress(frac, label) {
  const v = Math.max(0, Math.min(1, Number(frac) || 0));
  return `<div class="progress"><i style="width:${(v * 100).toFixed(1)}%"></i><span>${label ?? (v * 100).toFixed(0) + "%"}</span></div>`;
}

function toast(msg, isErr = false) {
  const t = document.createElement("div");
  t.className = "toast" + (isErr ? " err" : "");
  t.textContent = msg;
  $("#toasts").appendChild(t);
  setTimeout(() => t.remove(), isErr ? 8000 : 3500);
}

function every(ms, fn) {
  const id = setInterval(fn, ms);
  state.timers.push(id);
  return id;
}

// JSON with syntax highlighting.
function jsonHTML(v) {
  const s = typeof v === "string" ? v : JSON.stringify(v, null, 2);
  return esc(s).replace(/(&quot;(?:\\.|[^&]|&(?!quot;))*?&quot;)(\s*:)?|\b(true|false)\b|\bnull\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g,
    (m, str, colon, bool) => {
      if (str) return colon ? `<span class="k">${str}</span>${colon}` : `<span class="s">${str}</span>`;
      if (bool) return `<span class="b">${m}</span>`;
      if (m === "null") return `<span class="z">null</span>`;
      return `<span class="n">${m}</span>`;
    });
}

// SQL with light syntax highlighting.
const SQL_KW = /^(SELECT|FROM|WHERE|GROUP|BY|ORDER|LIMIT|OFFSET|HAVING|WITH|AS|AND|OR|NOT|IN|IS|NULL|JOIN|LEFT|RIGHT|INNER|OUTER|FULL|CROSS|ARRAY|ON|USING|UNION|ALL|DISTINCT|INSERT|INTO|VALUES|CREATE|TABLE|DATABASE|VIEW|MATERIALIZED|ALTER|DROP|TRUNCATE|OPTIMIZE|FINAL|SETTINGS|FORMAT|ENGINE|PARTITION|PRIMARY|KEY|TTL|DELETE|UPDATE|SYSTEM|KILL|QUERY|MUTATION|CLUSTER|CASE|WHEN|THEN|ELSE|END|DESC|ASC|SHOW|DESCRIBE|EXPLAIN|EXISTS|INTERVAL|PREWHERE|SAMPLE|GLOBAL|ANY|BACKUP|RESTORE|TO|IF|DEFAULT|CODEC)$/i;
function sqlHTML(sql) {
  const out = [];
  const re = /(--[^\n]*|\/\*[\s\S]*?\*\/)|('(?:\\.|[^'\\])*')|(\b\d+(?:\.\d+)?\b)|([A-Za-z_][A-Za-z0-9_]*)|([\s\S])/g;
  let m;
  while ((m = re.exec(sql))) {
    if (m[1]) out.push(`<span class="cmt">${esc(m[1])}</span>`);
    else if (m[2]) out.push(`<span class="str">${esc(m[2])}</span>`);
    else if (m[3]) out.push(`<span class="num">${m[3]}</span>`);
    else if (m[4]) out.push(SQL_KW.test(m[4]) ? `<span class="kw">${esc(m[4])}</span>` : esc(m[4]));
    else out.push(esc(m[5]));
  }
  return `<div class="sql">${out.join("")}</div>`;
}
const oneLine = (sql, n = 160) => { const s = String(sql || "").replace(/\s+/g, " ").trim(); return s.length > n ? s.slice(0, n) + "…" : s; };

// ---------------------------------------------------------------- preferences (localStorage)
//
// Everything clickview remembers is read and written in localStorage under
// keys starting with "clickview.". prefsync.js keeps these keys on the server
// for the signed-in user (the storage: backend), so they follow the user to
// any browser; localStorage is the working copy:
//
//   clickview.prefs                    page choices: filters, checkboxes, ranges, limits, refresh…
//   clickview.consoleTabs              SQL console tabs
//   clickview.history                  SQL console history (last 40)
//   clickview.rf.<cluster>.<db>.<t>    dynamic fields of a table (Explore)
//   clickview.cols.<cluster>.<db>.<t>  columns shown for a table (Explore)
//   clickview.explore.<cluster>        last table opened in Explore
//   clickview.time.<cluster>.<db>.<t>  time field chosen for a table (Explore; "" = none)
//
// No credentials are ever stored: the ClickHouse passwords stay in the
// server's YAML config. Settings → Export writes these keys to a JSON file
// (with passwords found in saved SQL redacted) and Import restores them.

// The tool used to be called chadmin: carry its saved settings over once.
(() => {
  try {
    const has = (pre) => { for (let i = 0; i < localStorage.length; i++) if (localStorage.key(i).startsWith(pre)) return true; return false; };
    if (has("clickview.") || !has("chadmin.")) return;
    const keys = [];
    for (let i = 0; i < localStorage.length; i++) if (localStorage.key(i).startsWith("chadmin.")) keys.push(localStorage.key(i));
    keys.forEach((k) => localStorage.setItem("clickview." + k.slice(8), localStorage.getItem(k)));
  } catch (_) { /* storage blocked */ }
})();

const PREFS_KEY = "clickview.prefs";
const prefs = (() => {
  let data = {};
  try { data = JSON.parse(localStorage.getItem(PREFS_KEY) || "{}") || {}; } catch (_) { data = {}; }
  const save = () => { try { localStorage.setItem(PREFS_KEY, JSON.stringify(data)); } catch (_) { /* full or blocked */ } };
  return {
    get: (k, def) => (k in data ? data[k] : def),
    set: (k, v) => { data[k] = v; save(); },
    reload: () => { try { data = JSON.parse(localStorage.getItem(PREFS_KEY) || "{}") || {}; } catch (_) { data = {}; } },
  };
})();

// persisted wraps a page's UI state object so the listed keys are restored
// at startup and saved whenever they change (ui.range = "7d" saves it).
function persisted(name, obj, keys) {
  for (const k of keys || Object.keys(obj)) {
    const v = prefs.get(`${name}.${k}`);
    if (v !== undefined) obj[k] = v;
  }
  return new Proxy(obj, {
    set(target, k, v) {
      target[k] = v;
      if (!keys || keys.includes(k)) prefs.set(`${name}.${String(k)}`, v);
      return true;
    },
  });
}

// Inputs marked data-pref="page.name" keep their value: it is restored as
// soon as the page's HTML is inserted (before the page reads it) and saved
// on every change.
function applyPrefs(root) {
  root.querySelectorAll("[data-pref]").forEach((el) => {
    const v = prefs.get(el.dataset.pref);
    if (v === undefined) return;
    if (el.type === "checkbox") el.checked = !!v;
    else if (el.tagName !== "SELECT" || [...el.options].some((o) => o.value === String(v))) el.value = v;
  });
}
document.addEventListener("change", (e) => {
  const el = e.target.closest?.("[data-pref]");
  if (el) prefs.set(el.dataset.pref, el.type === "checkbox" ? el.checked : el.value);
});
{
  const desc = Object.getOwnPropertyDescriptor(Element.prototype, "innerHTML");
  const mainEl = document.getElementById("main");
  Object.defineProperty(mainEl, "innerHTML", {
    get() { return desc.get.call(this); },
    set(v) { desc.set.call(this, v); applyPrefs(this); },
  });
}

// ---- export / import

// What an exported file may contain, and how to check each value.
const ident_ = (s) => typeof s === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(s);
const PREF_SCHEMA = [
  { re: /^clickview\.prefs$/, ok: (v) => v && typeof v === "object" && !Array.isArray(v) && Object.values(v).every((x) => ["string", "number", "boolean"].includes(typeof x) || x === null || (typeof x === "object" && JSON.stringify(x).length < 2000)), what: "page preferences" },
  { re: /^clickview\.consoleTabs$/, ok: (v) => v && Array.isArray(v.tabs) && v.tabs.length <= MAX_TABS && v.tabs.every((t) => typeof t.id === "string" && typeof t.name === "string" && typeof t.sql === "string"), what: "SQL console tabs" },
  { re: /^clickview\.history$/, ok: (v) => Array.isArray(v) && v.length <= 100 && v.every((x) => typeof x === "string"), what: "SQL console history" },
  { re: /^clickview\.rf\.[^.]+\.[^.]+\..+$/, ok: (v) => Array.isArray(v) && v.length <= 200 && v.every((f) => ident_(f.name) && typeof f.expr === "string" && f.expr.length < 5000 && (f.type ?? "") in RF_TYPES), what: "dynamic fields" },
  { re: /^clickview\.cols\.[^.]+\.[^.]+\..+$/, ok: (v) => Array.isArray(v) && v.every((x) => typeof x === "string"), what: "Explore columns" },
  { re: /^clickview\.explore\.[^.]+$/, ok: (v) => typeof v === "string" && v.length < 600, what: "last Explore table" },
  { re: /^clickview\.time\.[^.]+\.[^.]+\..+$/, ok: (v) => typeof v === "string" && v.length < 300, what: "Explore time fields" },
];
// Values that are plain strings in localStorage rather than JSON.
const RAW_KEYS = /^clickview\.(explore|time)\./;
const prefKind = (k) => PREF_SCHEMA.find((s) => s.re.test(k));

// redactSQL removes secrets that a saved statement may hold:
//   CREATE USER x IDENTIFIED BY 'p'          -> IDENTIFIED BY '***'
//   password = 'p', secret_access_key = 'k'  -> … = '***'
//   s3('url', 'key', 'secret'), mysql('h', 'db', 't', 'user', 'pass'),
//   remote(…, 'user', 'pass'), postgresql(…), url(…) … -> literals after the first become '***'
function redactSQL(s) {
  if (typeof s !== "string") return s;
  let out = s.replace(/(IDENTIFIED\s+(?:WITH\s+\w+\s+)?BY\s+)'(?:\\.|[^'\\])*'/gi, "$1'***'")
    .replace(/((?:password|passwd|secret|secret_access_key|aws_secret_access_key|access_key_id|api_key)\s*=\s*)'(?:\\.|[^'\\])*'/gi, "$1'***'");
  out = out.replace(/\b(s3|s3Cluster|gcs|azureBlobStorage|azureBlobStorageCluster|mysql|postgresql|mongodb|redis|remote|remoteSecure|cluster|url|hdfs|jdbc|odbc|sqlite|deltaLake|iceberg|hudi)\s*\(((?:[^()']|'(?:\\.|[^'\\])*'|\([^()]*\))*)\)/gi, (m, fn, args) => {
    let n = 0;
    return `${fn}(${args.replace(/'(?:\\.|[^'\\])*'/g, (lit) => (n++ === 0 || /^(cluster|remote|remoteSecure)$/i.test(fn) && n <= 3 ? lit : "'***'"))})`;
  });
  return out;
}

function buildExport() {
  const data = {};
  let redacted = 0;
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (!k.startsWith("clickview.") || !prefKind(k)) continue;
    const raw = localStorage.getItem(k);
    let v = raw;
    if (!RAW_KEYS.test(k)) { try { v = JSON.parse(raw); } catch (_) { continue; } }
    const red = (x) => { const r = redactSQL(x); if (r !== x) redacted++; return r; };
    if (k === "clickview.history") v = v.map(red);
    if (k === "clickview.consoleTabs") v = { ...v, tabs: v.tabs.map((t) => ({ ...t, sql: red(t.sql) })) };
    data[k] = v;
  }
  const doc = { app: "clickview", format: 1, version: state.config.version, exported_at: new Date().toISOString(),
    note: "clickview browser settings. Contains no credentials: ClickHouse passwords live in the server config, and passwords found in saved SQL are replaced by '***'.", data };
  return { doc, redacted };
}

function exportSettings() {
  const { doc, redacted } = buildExport();
  const data = doc.data;
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(doc, null, 2)], { type: "application/json" }));
  a.download = `clickview-settings-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  toast(`Exported ${Object.keys(data).length} setting groups${redacted ? ` (${redacted} SQL statements had secrets redacted)` : ""}`);
}

// checkImport validates a parsed settings file and returns {ok, skipped}.
function checkImport(doc) {
  // Files exported under the old name (chadmin) are accepted too.
  if (doc && doc.app === "chadmin" && doc.data && typeof doc.data === "object") {
    doc = { ...doc, app: "clickview", data: Object.fromEntries(Object.entries(doc.data).map(([k, v]) => [k.replace(/^chadmin\./, "clickview."), v])) };
  }
  if (!doc || typeof doc !== "object" || doc.app !== "clickview" || doc.format !== 1 || !doc.data || typeof doc.data !== "object") {
    throw new Error("Not a clickview settings file (expected {\"app\": \"clickview\", \"format\": 1, \"data\": {…}})");
  }
  const ok = [], skipped = [];
  for (const [k, v] of Object.entries(doc.data)) {
    const kind = prefKind(k);
    if (!kind) { skipped.push([k, "unknown setting"]); continue; }
    if (!kind.ok(v)) { skipped.push([k, `invalid ${kind.what}`]); continue; }
    ok.push([k, v, kind.what]);
  }
  return { ok, skipped };
}

function settingsSummary() {
  const count = {};
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    const kind = k.startsWith("clickview.") && prefKind(k);
    if (!kind) continue;
    let n = 1;
    try { const v = JSON.parse(localStorage.getItem(k)); n = k === "clickview.prefs" ? Object.keys(v).length : k === "clickview.consoleTabs" ? v.tabs.length : Array.isArray(v) ? v.length : 1; } catch (_) { /* raw string */ }
    count[kind.what] = (count[kind.what] || 0) + n;
  }
  return count;
}

function showSettings() {
  const sum = settingsSummary();
  const rows = Object.entries(sum).map(([k, n]) => `<tr><td>${esc(k)}</td><td class="num">${fmtNum(n)}</td></tr>`).join("") || `<tr><td colspan="2" class="muted">Nothing saved yet.</td></tr>`;
  modal({ title: "Settings & backup", wide: false, body: `
    <p>clickview remembers your choices: filters and checkboxes on every page, time ranges and row limits,
      auto-refresh intervals, SQL console tabs and history, and the dynamic fields and columns of Explore.
      ${window.clickviewPrefs
        ? `They are saved on the clickview server for <b>${esc(window.clickviewPrefs.user)}</b> (${esc(window.clickviewPrefs.storage)} storage), so they follow you to any browser.`
        : `The server could not be reached, so for now they are kept in <b>this browser</b> only.`}</p>
    <table class="feat"><thead><tr><th>Saved here</th><th class="num">Items</th></tr></thead><tbody>${rows}</tbody></table>
    <h4>Export</h4>
    <p class="small">Downloads a JSON file you can keep as a backup or load in another browser. It <b>never contains credentials</b>:
      ClickHouse passwords stay in the server's config file, and passwords or keys found in saved SQL (<code>IDENTIFIED BY '…'</code>,
      <code>s3(…, 'key', 'secret')</code>, <code>password = '…'</code>) are replaced by <code>'***'</code>.</p>
    <h4>Import</h4>
    <p class="small">Loads such a file. Every entry is checked first; unknown or malformed ones are skipped and listed.
      <b>Merge</b> keeps what you have and adds or overwrites what the file holds; <b>Replace</b> clears clickview's saved settings first.</p>
    <div class="toolbar"><input type="file" id="imp-file" accept="application/json,.json">
      <label class="check"><input type="radio" name="imp-mode" value="merge" checked> merge</label>
      <label class="check"><input type="radio" name="imp-mode" value="replace"> replace</label>
      <button id="imp-go" disabled>Import</button></div>
    <div id="imp-out"></div>`,
    buttons: [{ label: "Reset all…", cls: "danger", onClick: async () => {
      if (!(await confirmDialog("Reset clickview settings", "<p>Forget every saved preference, console tab, history entry and dynamic field (here and on the server)? Export first if you may want them back.</p>", "Reset"))) return false;
      clearSettings(); await window.clickviewPrefs?.flush(); location.reload();
    } }, { label: "⤓ Export", cls: "primary", onClick: () => { exportSettings(); return false; } }, { label: "Close" }] });
  let parsed = null;
  $("#imp-file").onchange = async (e) => {
    const f = e.target.files[0];
    parsed = null; $("#imp-go").disabled = true;
    if (!f) return;
    if (f.size > 5 << 20) { $("#imp-out").innerHTML = `<div class="err-box">File is larger than 5 MB.</div>`; return; }
    try {
      parsed = checkImport(JSON.parse(await f.text()));
      $("#imp-out").innerHTML = `<p class="small">${parsed.ok.length} entr${parsed.ok.length === 1 ? "y" : "ies"} ready to import:
        ${[...new Set(parsed.ok.map((x) => x[2]))].map((w) => `<span class="chip">${esc(w)}</span>`).join(" ")}</p>` +
        (parsed.skipped.length ? `<div class="err-box">Skipped ${parsed.skipped.length}:\n${parsed.skipped.map(([k, why]) => `${k}: ${why}`).map(esc).join("\n")}</div>` : "");
      $("#imp-go").disabled = !parsed.ok.length;
    } catch (err) { $("#imp-out").innerHTML = `<div class="err-box">${esc(err.message)}</div>`; }
  };
  $("#imp-go").onclick = () => {
    if (!parsed) return;
    const replace = $("input[name=imp-mode]:checked").value === "replace";
    if (replace) clearSettings();
    for (const [k, v] of parsed.ok) {
      let val = v;
      // Merging keeps page preferences the file does not mention.
      if (!replace && k === PREFS_KEY) { try { val = { ...(JSON.parse(localStorage.getItem(k) || "{}") || {}), ...v }; } catch (_) { /* use the file's */ } }
      localStorage.setItem(k, RAW_KEYS.test(k) ? val : JSON.stringify(val));
    }
    prefs.reload();
    toast(`Imported ${parsed.ok.length} entries; reloading`);
    Promise.resolve(window.clickviewPrefs?.flush()).finally(() => setTimeout(() => location.reload(), 600));
  };
}

function clearSettings() {
  const keys = [];
  for (let i = 0; i < localStorage.length; i++) if (localStorage.key(i).startsWith("clickview.")) keys.push(localStorage.key(i));
  keys.forEach((k) => localStorage.removeItem(k));
  prefs.reload();
}

// ---------------------------------------------------------------- API

class ApiError extends Error {
  constructor(status, body) {
    const reason = body?.error || (typeof body === "string" ? body.slice(0, 400) : null);
    super(reason ? (body?.name ? `${body.name}: ${reason}` : reason) : `HTTP ${status}`);
    this.status = status; this.body = body;
  }
}

async function raw(method, url, body) {
  // The custom header proves the request comes from this page: the server
  // refuses changes without it, which blocks cross-site request forgery.
  const opts = { method, headers: { "X-Clickview-Request": "1" }, credentials: "same-origin" };
  if (body !== undefined && body !== null) {
    opts.body = typeof body === "string" ? body : JSON.stringify(body);
    opts.headers["Content-Type"] = "application/json";
  }
  const t0 = performance.now();
  const r = await fetch(url, opts);
  const text = await r.text();
  let data = text;
  if ((r.headers.get("Content-Type") || "").includes("json")) { try { data = text ? JSON.parse(text) : null; } catch (_) { /* keep text */ } }
  return { status: r.status, ok: r.ok, data, ms: performance.now() - t0, headers: r.headers };
}

const api = (path) => `/api/clusters/${encodeURIComponent(state.cluster.name)}/${path}`;

// sqlRaw runs one statement and returns the full ClickHouse JSON response.
async function sqlRaw(text, opts = {}) {
  const r = await raw("POST", api("query"), { sql: text, ...opts });
  if (!r.ok) throw new ApiError(r.status, r.data);
  return r;
}
// sql runs a statement and returns its rows.
async function sql(text) {
  const r = await sqlRaw(text);
  return r.data?.data || [];
}
// sqlSafe returns [] instead of failing (for optional system tables).
const sqlSafe = (text) => sql(text).catch(() => []);
// exec runs a statement that changes something and toasts the outcome.
async function exec(text, okMsg) {
  try { await sqlRaw(text); if (okMsg) toast(okMsg); return true; } catch (e) { toast(e.message, true); return false; }
}

async function loadTopology() {
  const r = await raw("GET", api("topology"));
  state.topo = r.ok ? r.data : { cluster: "", nodes: [], candidates: [], error: new ApiError(r.status, r.data).message };
  const pill = $("#cluster-topo");
  if (state.topo.cluster) {
    pill.textContent = `${state.topo.cluster} · ${state.topo.shards} shard${state.topo.shards === 1 ? "" : "s"} · ${state.topo.nodes.length} nodes`;
    pill.title = `remote_servers cluster "${state.topo.cluster}"${state.topo.detected ? " (detected automatically)" : " (from config)"} used to read every node`;
  } else {
    pill.textContent = "single node";
    pill.title = "No multi-node remote_servers cluster found (or remote_cluster: \"-\"): pages show the node clickview connects to.";
  }
}

// ---------------------------------------------------------------- modal

function modal({ title, body, buttons = [], wide = false }) {
  const m = $("#modal");
  $("#modal-title").textContent = title;
  $("#modal-body").innerHTML = body;
  $(".modal-card", m).style.width = wide ? "min(1100px, 96vw)" : "";
  const foot = $("#modal-foot");
  foot.innerHTML = "";
  return new Promise((resolve) => {
    const close = (v) => { m.hidden = true; resolve(v); };
    for (const b of buttons) {
      const el = document.createElement("button");
      el.textContent = b.label;
      el.className = b.cls || "";
      el.onclick = async () => {
        if (b.onClick) { const keep = await b.onClick(el); if (keep === false) return; }
        close(b.value);
      };
      foot.appendChild(el);
    }
    $$("[data-close]", m).forEach((x) => (x.onclick = () => close(undefined)));
    m.onclick = (e) => { if (e.target === m) close(undefined); };
    m.hidden = false;
    const first = $("input[type=text],textarea", m);
    if (first) first.focus();
  });
}

function confirmDialog(title, html, label = "Confirm", danger = true) {
  return modal({ title, body: html, buttons: [{ label: "Cancel", value: false }, { label, value: true, cls: danger ? "danger solid" : "primary" }] });
}

// confirmSQL shows the exact statement before running it.
async function confirmSQL(title, intro, statement, label = "Run", danger = true, typed = "") {
  const body = `${intro}<div class="panel" style="margin:10px 0 0">${sqlHTML(statement)}</div>` +
    (typed ? `<div class="form-row" style="margin-top:12px"><label>Type <b>${esc(typed)}</b> to confirm</label><input type="text" id="typed-confirm" autocomplete="off"></div>` : "");
  return modal({ title, body, buttons: [{ label: "Cancel", value: false }, { label, value: true, cls: danger ? "danger solid" : "primary", onClick: () => {
    if (typed && $("#typed-confirm").value !== typed) { toast("Name does not match", true); return false; }
  } }] });
}

function showJSON(title, v) {
  return modal({ title, body: `<pre class="json">${jsonHTML(v)}</pre>`, buttons: [{ label: "Close" }] });
}

// ---------------------------------------------------------------- sortable tables

// renderTable builds a sortable table. cols: [{key, label, num, sort:(row)=>value, html:(row)=>string}]
function renderTable(container, cols, rows, opts = {}) {
  const st = container._sort || (container._sort = { key: opts.sortKey || cols[0].key, dir: opts.sortDir || 1 });
  // An unknown sort key (e.g. "_none") keeps the rows in the order given (ORDER BY of the query).
  const col = cols.find((c) => c.key === st.key);
  const val = col ? col.sort || ((r) => r[col.key]) : () => 0;
  const sorted = !col ? [...rows] : [...rows].sort((a, b) => {
    let x = val(a), y = val(b);
    if (x === y) return 0;
    if (x === null || x === undefined || x === "") return 1;
    if (y === null || y === undefined || y === "") return -1;
    if (typeof x === "number" && typeof y === "number") return (x - y) * st.dir;
    return String(x).localeCompare(String(y), undefined, { numeric: true }) * st.dir;
  });
  const shown = opts.limit ? sorted.slice(0, opts.limit) : sorted;
  const head = cols.map((c) => {
    const arrow = c.key === st.key ? `<span class="arrow">${st.dir > 0 ? "▲" : "▼"}</span>` : "";
    return `<th class="${c.num ? "num " : ""}${c.nosort ? "" : "sortable"}" data-key="${c.key}" ${c.title ? `title="${esc(c.title)}"` : ""}>${c.label}${arrow}</th>`;
  }).join("");
  const body = shown.length
    ? shown.map((r, i) => `<tr ${opts.rowAttr ? opts.rowAttr(r, i) : ""}>${cols.map((c) => `<td class="${c.num ? "num" : ""} ${c.cls || ""}">${c.html ? c.html(r) : esc(r[c.key])}</td>`).join("")}</tr>`).join("")
    : `<tr><td colspan="${cols.length}" class="empty">${opts.empty || "Nothing to show"}</td></tr>`;
  const more = opts.limit && sorted.length > opts.limit ? `<p class="muted small">Showing ${opts.limit} of ${fmtNum(sorted.length)} rows.</p>` : "";
  container.innerHTML = `<div class="table-wrap"><table class="${opts.tableCls || ""}"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>${more}`;
  $$("th.sortable", container).forEach((th) => (th.onclick = () => {
    const k = th.dataset.key;
    st.dir = st.key === k ? -st.dir : (cols.find((c) => c.key === k).num ? -1 : 1);
    st.key = k;
    renderTable(container, cols, rows, opts);
  }));
  opts.onRender?.();
}

// ---------------------------------------------------------------- router

function parseHash() {
  const h = location.hash.replace(/^#\/?/, "");
  const [path, q] = h.split("?");
  const [cluster, page] = path.split("/");
  return { cluster: decodeURIComponent(cluster || ""), page: page || "overview", query: new URLSearchParams(q || "") };
}

function go(page, query) {
  location.hash = `#/${encodeURIComponent(state.cluster.name)}/${page}${query ? "?" + query : ""}`;
}

async function route() {
  const { cluster, page, query } = parseHash();
  const c = state.config.clusters.find((x) => x.name === cluster) || state.config.clusters[0];
  if (!PAGES[page] || c.name !== cluster) { state.cluster = c; return go(PAGES[page] ? page : "overview"); }
  state.timers.forEach(clearInterval);
  state.timers = [];
  const changedCluster = state.cluster?.name !== c.name || !state.topo;
  state.cluster = c;
  state.page = page;
  $("#cluster").value = c.name;
  $("#cluster-ro").hidden = !c.read_only;
  $$("#nav a[data-page]").forEach((a) => {
    a.href = `#/${encodeURIComponent(c.name)}/${a.dataset.page}`;
    a.classList.toggle("active", a.dataset.page === page);
  });
  document.title = `${PAGES[page].title} · ${c.name} · clickview`;
  main().innerHTML = `<div class="loading">Loading…</div>`;
  if (changedCluster) { await loadTopology(); refreshHealthPill(); refreshWhoami(); }
  try {
    await PAGES[page].render(main(), query);
  } catch (e) {
    main().innerHTML = `<div class="page-head"><h1>${esc(PAGES[page].title)}</h1></div><div class="err-box">${esc(e.message)}</div>`;
  }
}

function pageHead(title, extra = "", sub = "") {
  return `<div class="page-head"><h1>${esc(title)}</h1>${sub ? `<span class="muted small">${sub}</span>` : ""}<span class="spacer"></span>${extra}</div>`;
}

// Auto-refresh picker: off, 5s, 10s, 30s, 60s, 5m. The default comes from
// the YAML config (refresh.<page>); a choice made in the UI is kept until
// the page is reloaded.
const REFRESH_CHOICES = [0, 5, 10, 30, 60, 300];
const pageRefresh = persisted("refresh", {}, null);
function refreshControl(page) {
  if (!(page in pageRefresh)) {
    const def = Number(state.config[`${page}_refresh_seconds`]) || 0;
    pageRefresh[page] = REFRESH_CHOICES.includes(def) ? def : 0;
  }
  const v = pageRefresh[page];
  return `<label class="check">auto-refresh <select id="${page}-every">${REFRESH_CHOICES.map((s) =>
    `<option value="${s}" ${s === v ? "selected" : ""}>${s === 0 ? "off" : s < 60 ? s + "s" : s === 60 ? "60s" : s / 60 + "m"}</option>`).join("")}</select></label>`;
}
// Call after the page HTML is in place. reload() is awaited; ticks never overlap.
function startAutoRefresh(page, reload) {
  let last = Date.now(), busy = false;
  $(`#${page}-every`).onchange = (e) => { pageRefresh[page] = Number(e.target.value); last = Date.now(); };
  every(1000, async () => {
    const secs = pageRefresh[page];
    if (!secs || busy || Date.now() - last < secs * 1000) return;
    busy = true;
    try { await reload(); } catch (_) { /* the next tick tries again */ }
    finally { busy = false; last = Date.now(); }
  });
}
const updated = (id) => { const el = $(id); if (el) el.textContent = "updated " + new Date().toLocaleTimeString(); };

// ---------------------------------------------------------------- health checks

// healthChecks runs a handful of small queries and returns one line per
// check: {level: ok|warn|crit|unknown, what, why, page}. The worst level is
// the cluster's health colour (green / yellow / red).
async function healthChecks() {
  const checks = [];
  const add = (level, what, why, page) => checks.push({ level, what, why, page });
  const one = async (q) => (await sql(q))[0] || {};
  const run = async (fn) => { try { await fn(); } catch (e) { /* reported as unknown below */ e._skip = true; } };

  await Promise.all([
    run(async () => {
      const up = await sql(`SELECT displayName() AS node FROM ${S("one")}`);
      const expected = Math.max(state.topo?.nodes?.length || 1, 1);
      if (up.length < expected) add("crit", `${expected - up.length} of ${expected} nodes unreachable`, "clusterAllReplicas() got no answer from them (skip_unavailable_shards).", "nodes");
      else add("ok", `All ${expected} node${expected > 1 ? "s" : ""} answer`, "", "nodes");
    }),
    run(async () => {
      const r = await one(`SELECT countIf(is_readonly) AS ro, countIf(is_session_expired) AS exp, max(absolute_delay) AS delay, count() AS n FROM ${S("replicas")}`);
      if (!r.n) return;
      if (r.ro) add("crit", `${r.ro} replicated table${r.ro > 1 ? "s are" : " is"} read-only`, "The replica lost its Keeper session or metadata: inserts fail until it recovers (SYSTEM RESTART REPLICA).", "replication");
      else if (r.exp) add("crit", `${r.exp} Keeper session${r.exp > 1 ? "s" : ""} expired`, "", "replication");
      if (r.delay > 3600) add("crit", `Replication is ${fmtSec(r.delay)} behind`, "max(absolute_delay) in system.replicas", "replication");
      else if (r.delay > 300) add("warn", `Replication is ${fmtSec(r.delay)} behind`, "max(absolute_delay) in system.replicas", "replication");
      else if (!r.ro) add("ok", `Replication healthy`, `${fmtNum(r.n)} replicated tables, max delay ${fmtSec(r.delay)}`, "replication");
    }),
    run(async () => {
      const r = await one(`SELECT countIf(last_exception != '' AND num_tries > 3) AS failing, count() AS n FROM ${S("replication_queue")}`);
      if (r.failing) add("warn", `${r.failing} replication queue entr${r.failing > 1 ? "ies keep" : "y keeps"} failing`, "Entries retried more than 3 times with an exception.", "replication");
    }),
    run(async () => {
      const rows = await sql(`SELECT displayName() AS node, name, 100 * (1 - free_space / total_space) AS used FROM ${S("disks")} WHERE total_space > 0 AND NOT is_remote ORDER BY used DESC LIMIT 1`);
      const r = rows[0];
      if (!r) return;
      if (r.used >= 90) add("crit", `Disk ${r.name} on ${r.node} is ${r.used.toFixed(0)}% full`, "Merges need free space; inserts fail when the disk fills.", "nodes");
      else if (r.used >= 80) add("warn", `Disk ${r.name} on ${r.node} is ${r.used.toFixed(0)}% full`, "", "nodes");
      else add("ok", `Disks below 80%`, `fullest: ${r.name} on ${r.node} at ${r.used.toFixed(0)}%`, "nodes");
    }),
    run(async () => {
      const [r, lim] = await Promise.all([
        one(`SELECT max(value) AS m FROM ${S("asynchronous_metrics")} WHERE metric = 'MaxPartCountForPartition'`),
        one(`SELECT toUInt64OrZero(value) AS v FROM system.merge_tree_settings WHERE name = 'parts_to_delay_insert'`),
      ]);
      const limit = lim.v || 1000;
      if (r.m >= limit) add("crit", `A partition has ${fmtNum(r.m)} parts`, `parts_to_delay_insert is ${fmtNum(limit)}: inserts are being slowed down ("Too many parts" soon).`, "parts");
      else if (r.m >= limit / 3) add("warn", `A partition has ${fmtNum(r.m)} parts`, `Inserts slow down at ${fmtNum(limit)}. Batch inserts or check that merges keep up.`, "parts");
      else add("ok", `Parts per partition OK`, `max ${fmtNum(r.m)} (limit ${fmtNum(limit)})`, "parts");
    }),
    run(async () => {
      const r = await one(`SELECT count() AS n, countIf(latest_fail_reason != '') AS failing, countIf(create_time < now() - 3600) AS old
        FROM (SELECT database, table, mutation_id, min(create_time) AS create_time, anyIf(latest_fail_reason, latest_fail_reason != '') AS latest_fail_reason
          FROM ${S("mutations")} WHERE NOT is_done GROUP BY database, table, mutation_id)`);
      if (r.failing) add("crit", `${r.failing} mutation${r.failing > 1 ? "s are" : " is"} failing`, "latest_fail_reason is set; it will retry forever until killed or fixed.", "merges");
      else if (r.old) add("warn", `${r.old} mutation${r.old > 1 ? "s" : ""} running for over an hour`, "", "merges");
      else if (r.n) add("ok", `${r.n} mutation${r.n > 1 ? "s" : ""} in progress`, "", "merges");
    }),
    run(async () => {
      const r = await one(`SELECT count() AS n, sum(data_files) AS files, countIf(error_count > 0) AS errs FROM ${S("distribution_queue")}`);
      if (r.errs) add("warn", `${r.errs} Distributed table queue${r.errs > 1 ? "s have" : " has"} send errors`, "Rows inserted into Distributed tables are not reaching their shard.", "replication");
      else if (r.files > 1000) add("warn", `${fmtNum(r.files)} files waiting in Distributed queues`, "", "replication");
    }),
    run(async () => {
      const r = await one(`SELECT count() AS n, countIf(reason NOT IN ('', 'detached')) AS broken FROM ${S("detached_parts")}`);
      if (r.broken) add("warn", `${r.broken} detached part${r.broken > 1 ? "s" : ""} (broken, unexpected or clone)`, "They take disk space and may hide lost data. See Parts.", "parts");
    }),
    run(async () => {
      const r = await one(`SELECT count() AS n, max(elapsed) AS m FROM ${S("processes")} WHERE elapsed > 600 AND is_initial_query`);
      if (r.n) add("warn", `${r.n} quer${r.n > 1 ? "ies have" : "y has"} been running for over 10 minutes`, `longest ${fmtSec(r.m)}`, "queries");
    }),
  ]);
  return checks;
}
const levelRank = { ok: 0, warn: 1, crit: 2 };
const healthOf = (checks) => {
  const worst = checks.reduce((w, c) => Math.max(w, levelRank[c.level] ?? 0), 0);
  return ["green", "yellow", "red"][worst];
};

async function refreshHealthPill() {
  const pill = $("#cluster-health");
  const name = state.cluster.name;
  try {
    const checks = await healthChecks();
    if (state.cluster.name !== name) return;
    if (!checks.length) throw new Error("no answer");
    const h = healthOf(checks);
    const bad = checks.filter((c) => c.level !== "ok");
    pill.className = "pill " + h;
    pill.innerHTML = `<span class="dot ${h}"></span>${h}${bad.length ? ` · ${bad.length} issue${bad.length > 1 ? "s" : ""}` : ""}`;
    pill.title = bad.map((c) => "• " + c.what).join("\n") || "All checks pass";
  } catch (e) {
    pill.className = "pill red";
    pill.textContent = "unreachable";
    pill.title = e.message;
  }
}

// ---------------------------------------------------------------- who am I

const ROLE_HELP = {
  admin: "everything the ClickHouse account allows",
  operator: "read everything, kill queries and mutations, flush logs, drop caches, sync / restart replicas",
  viewer: "read only: SELECT, SHOW, DESCRIBE, EXPLAIN (sent with readonly=2)",
};

async function refreshWhoami() {
  const name = state.cluster.name;
  const ui = state.config.user;
  $("#whoami-name").textContent = ui || "…";
  $("#whoami-sub").textContent = ui ? `· ${role()}` : "";
  const me = await sql("SELECT currentUser() AS u").then((r) => r[0]?.u).catch(() => null);
  if (state.cluster.name !== name) return;
  const chu = me || "ClickHouse user unknown";
  if (ui) $("#whoami-sub").textContent = `· ${role()} · CH: ${chu}`;
  else { $("#whoami-name").textContent = chu; $("#whoami-sub").textContent = ""; }
}

// What each clickview feature needs from ClickHouse. `any` lists privileges
// (or parents, such as ALL, SYSTEM or DROP) that grant it on *.*.
const FEATURE_CHECKS = [
  { what: "Every page (reads system.* tables)", any: ["SELECT"], on: "system" },
  { what: "clusterAllReplicas() across nodes", any: ["REMOTE", "SOURCES"] },
  { what: "Browse tables, run SELECTs in the console", any: ["SELECT"] },
  { what: "Kill queries", any: ["KILL QUERY"] },
  { what: "Kill mutations", any: ["ALTER DELETE", "ALTER UPDATE", "ALTER TABLE", "ALTER"] },
  { what: "Flush logs, drop caches, restart replicas", any: ["SYSTEM"] },
  { what: "OPTIMIZE (force merges)", any: ["OPTIMIZE"] },
  { what: "TRUNCATE tables", any: ["TRUNCATE"] },
  { what: "DROP tables", any: ["DROP TABLE", "DROP"] },
  { what: "INSERT, ALTER, CREATE from the console", any: ["INSERT", "ALTER", "CREATE"] },
  { what: "BACKUP / RESTORE", any: ["BACKUP"] },
  { what: "Manage users and roles", any: ["ACCESS MANAGEMENT", "CREATE USER"] },
];

// parseGrants turns SHOW GRANTS lines into [{privs:[...], on:"db.table"}].
function parseGrants(lines) {
  const out = [];
  for (const l of lines) {
    const m = /^GRANT (.+?) ON (\S+) TO /.exec(l);
    if (m) out.push({ privs: m[1].split(/,\s*/).map((p) => p.replace(/\(.*\)$/, "").trim().toUpperCase()), on: m[2], line: l });
  }
  return out;
}

function featureCheck(grants) {
  return FEATURE_CHECKS.map((f) => {
    const wanted = [...f.any, "ALL"];
    const hit = (g) => g.privs.some((p) => wanted.includes(p));
    const onAll = grants.some((g) => hit(g) && (g.on === "*.*" || (f.on && g.on === `${f.on}.*`)));
    const partial = grants.some((g) => hit(g));
    return { ...f, ok: onAll ? true : partial ? "partial" : false };
  });
}

const chips = (xs) => (xs?.length ? xs.map((x) => `<span class="chip">${esc(x)}</span>`).join(" ") : `<span class="muted">none</span>`);

async function showWhoami() {
  const c = state.cluster;
  const ui = state.config.user;
  let body = `<h4>clickview</h4><dl class="kv">`;
  body += ui
    ? `<dt>Signed in as</dt><dd><b>${esc(ui)}</b></dd><dt>clickview role</dt><dd><span class="chip">${esc(role())}</span> ${esc(ROLE_HELP[role()] || "")}</dd>`
    : `<dt>Signed in as</dt><dd>nobody (no clickview login configured; local use only)</dd><dt>clickview role</dt><dd><span class="chip">admin</span> ${esc(ROLE_HELP.admin)}</dd>`;
  if (c.read_only) body += `<dt>This cluster</dt><dd><span class="pill pill-ro">read-only</span> only read statements are sent, whatever the role</dd>`;
  body += `</dl><p class="muted small">clickview can never do more than the ClickHouse account below allows. Its own role only narrows that down.</p>`;
  body += `<h4>ClickHouse account on ${esc(c.name)}</h4><div id="who-ch"><div class="loading">Loading…</div></div>`;
  modal({ title: "Who am I", body, buttons: [{ label: "Close" }], wide: true });

  const box = $("#who-ch");
  try {
    const [me] = await sql(`SELECT currentUser() AS user, version() AS version, displayName() AS node,
      getSetting('max_memory_usage') AS max_mem, getSetting('max_execution_time') AS max_time`);
    const [grantsRows, roles, users, quota] = await Promise.all([
      sql("SHOW GRANTS FINAL").catch(() => sql("SHOW GRANTS")),
      sqlSafe("SHOW ENABLED ROLES"),
      sqlSafe(`SELECT name, storage, auth_type, host_ip, host_names, default_roles_list, default_database FROM system.users WHERE name = currentUser()`),
      sqlSafe(`SELECT quota_name, duration, queries, max_queries, errors, max_errors, read_bytes, max_read_bytes, execution_time, max_execution_time FROM system.quota_usage`),
    ]);
    const lines = grantsRows.map((r) => Object.values(r)[0]);
    const grants = parseGrants(lines);
    const u = users[0];
    let h = `<dl class="kv">
      <dt>User</dt><dd><b>${esc(me.user)}</b> <span class="muted">answered by ${esc(me.node)} · ClickHouse ${esc(me.version)}</span></dd>
      ${u ? `<dt>Defined in</dt><dd>${esc(u.storage)} · auth ${esc(Array.isArray(u.auth_type) ? u.auth_type.join(", ") : u.auth_type)}${u.default_database ? " · default database " + esc(u.default_database) : ""}</dd>
      <dt>Allowed from</dt><dd class="mono small">${esc([...(u.host_ip || []), ...(u.host_names || [])].join(", ") || "any host")}</dd>` : ""}
      <dt>Enabled roles</dt><dd>${chips(roles.map((r) => r.role_name))}</dd>
      <dt>Profile limits</dt><dd>max_memory_usage=${fmtBytes(me.max_mem)} · max_execution_time=${esc(me.max_time)}s</dd>
    </dl>`;
    h += `<h4>What this ClickHouse account allows in clickview</h4><table class="feat"><tbody>${featureCheck(grants).map((r) => `<tr>
      <td class="${r.ok === true ? "yes" : r.ok === false ? "no" : "muted"}">${r.ok === true ? "✓" : r.ok === false ? "✗" : "~"}</td>
      <td>${esc(r.what)}</td><td class="muted small">${esc(r.any.join(" / "))}</td></tr>`).join("")}</tbody></table>
      <p class="muted small">✓ granted on all databases · ~ granted on some databases only · ✗ not granted. Worked out from SHOW GRANTS; ClickHouse has the final word.</p>`;
    h += `<h4>Grants (SHOW GRANTS FINAL)</h4><div class="panel">${lines.map((l) => sqlHTML(l)).join("") || '<span class="muted">none</span>'}</div>`;
    if (quota.length) h += `<h4>Quota usage</h4><table class="feat"><thead><tr><th>Quota</th><th>Interval</th><th>Queries</th><th>Errors</th><th>Read</th></tr></thead><tbody>${quota.map((q) => `<tr>
      <td>${esc(q.quota_name)}</td><td>${q.duration ? fmtSec(q.duration) : "–"}</td><td>${fmtNum(q.queries)}${q.max_queries ? " / " + fmtNum(q.max_queries) : ""}</td>
      <td>${fmtNum(q.errors)}${q.max_errors ? " / " + fmtNum(q.max_errors) : ""}</td><td>${fmtBytes(q.read_bytes)}${q.max_read_bytes ? " / " + fmtBytes(q.max_read_bytes) : ""}</td></tr>`).join("")}</tbody></table>`;
    box.innerHTML = h;
  } catch (e) {
    box.innerHTML = `<p class="err-box">Could not ask ClickHouse who we are: ${esc(e.message)}</p>`;
  }
}

// ---------------------------------------------------------------- overview

function topologyHTML() {
  const t = state.topo;
  if (!t?.cluster || !t.nodes.length) return `<div class="muted">Single node: no multi-node cluster in <code>remote_servers</code>${t?.candidates?.length ? ` (found: ${t.candidates.map((c) => esc(c.name)).join(", ")})` : ""}.</div>`;
  const shards = {};
  t.nodes.forEach((n) => (shards[n.shard_num] = shards[n.shard_num] || []).push(n));
  return `<div class="topo">${Object.entries(shards).map(([s, reps]) => `
    <div class="shard-box"><h3>Shard ${esc(s)}</h3>${reps.map((n) => `
      <div class="replica ${n.is_local ? "local" : ""}" title="${n.is_local ? "clickview is connected to this node" : ""}">
        <span class="dot ${n.errors_count ? "yellow" : "green"}"></span><b>replica ${esc(n.replica_num)}</b>
        <span class="mono">${esc(n.host_name)}:${esc(n.port)}</span>${n.errors_count ? `<span class="badge warn" title="errors_count in system.clusters">${fmtNum(n.errors_count)} errors</span>` : ""}
      </div>`).join("")}</div>`).join("")}</div>`;
}

function checksHTML(checks) {
  const sorted = [...checks].sort((a, b) => (levelRank[b.level] ?? 0) - (levelRank[a.level] ?? 0));
  const ico = { ok: "✓", warn: "!", crit: "✕" };
  return `<ul class="checks">${sorted.map((c) => `<li class="${c.level}"><span class="ico">${ico[c.level] || "?"}</span>
    <div style="flex:1"><div class="what">${esc(c.what)}</div>${c.why ? `<div class="why">${esc(c.why)}</div>` : ""}</div>
    ${c.page ? `<a href="#/${encodeURIComponent(state.cluster.name)}/${c.page}">${esc(PAGES[c.page]?.title || c.page)} →</a>` : ""}</li>`).join("")}</ul>`;
}

async function renderOverview(el) {
  const [info, tables, storage, rows, activity, mem, disks, perMin, checks] = await Promise.all([
    sql(`SELECT version() AS version, uptime() AS uptime, timezone() AS tz, displayName() AS node, hostName() AS host`).then((r) => r[0]),
    sql(`SELECT countDistinct(database) AS dbs, count() AS tables, countIf(engine LIKE 'Replicated%') AS replicated, countIf(engine = 'Distributed') AS distributed,
      countIf(engine LIKE '%View') AS views FROM system.tables WHERE database NOT IN (${SYSTEM_DBS.map(lit).join(",")})`).then((r) => r[0]),
    sql(`SELECT sum(bytes_on_disk) AS disk, sum(data_compressed_bytes) AS comp, sum(data_uncompressed_bytes) AS uncomp, count() AS parts
      FROM ${S("parts")} WHERE active`).then((r) => r[0]),
    sql(`SELECT sum(rows) AS rows FROM ${S1("parts")} WHERE active AND database NOT IN (${SYSTEM_DBS.map(lit).join(",")})`).then((r) => r[0]).catch(() => ({})),
    sql(`SELECT (SELECT count() FROM ${S("processes")} WHERE is_initial_query) AS queries, (SELECT count() FROM ${S("merges")}) AS merges,
      (SELECT count() FROM (SELECT DISTINCT database, table, mutation_id FROM ${S("mutations")} WHERE NOT is_done)) AS mutations,
      (SELECT countDistinct(version()) FROM ${S("one")}) AS versions, (SELECT min(uptime()) FROM ${S("one")}) AS min_uptime`).then((r) => r[0]),
    sql(`SELECT sumIf(value, metric = 'MemoryTracking') AS used FROM ${S("metrics")}`).then((r) => r[0]),
    sql(`SELECT sum(total_space) AS total, sum(total_space - free_space) AS used FROM ${S("disks")} WHERE NOT is_remote AND name = 'default'`).then((r) => r[0]),
    sqlSafe(`SELECT toStartOfMinute(event_time) AS t, countIf(type = 'QueryFinish') AS ok, countIf(type != 'QueryFinish') AS err
      FROM ${S("query_log")} WHERE event_time > now() - INTERVAL 60 MINUTE AND type != 'QueryStart' AND NOT startsWith(initial_query_id, 'clickview-') GROUP BY t ORDER BY t`),
    healthChecks(),
  ]);
  const h = healthOf(checks);
  const bad = checks.filter((c) => c.level !== "ok").length;
  // Fill missing minutes so the bars line up with time.
  const byMin = new Map(perMin.map((r) => [new Date(r.t.replace(" ", "T")).getTime(), r]));
  const now = Math.floor(Date.now() / 60000) * 60000;
  const mins = [...Array(60)].map((_, i) => byMin.get(now - (59 - i) * 60000) || { ok: 0, err: 0 });
  const peak = Math.max(1, ...mins.map((m) => m.ok + m.err));
  const totalQ = mins.reduce((a, m) => a + m.ok + m.err, 0), totalErr = mins.reduce((a, m) => a + m.err, 0);

  el.innerHTML = pageHead("Overview", `<button id="ov-refresh">↻ Refresh</button>`) + `
    <div class="grid">
      <div class="card ${h}"><div class="label">Health</div><div class="value"><span class="dot ${h}"></span> ${h}</div>
        <div class="sub">${bad ? `${bad} check${bad > 1 ? "s need" : " needs"} attention` : "all checks pass"}</div></div>
      <div class="card"><div class="label">Nodes</div><div class="value">${fmtNum(state.topo?.nodes?.length || 1)}</div>
        <div class="sub">${state.topo?.cluster ? `${state.topo.shards} shard${state.topo.shards > 1 ? "s" : ""} · cluster ${esc(state.topo.cluster)}` : "single node"}</div></div>
      <div class="card"><div class="label">Tables</div><div class="value">${fmtNum(tables.tables)}</div>
        <div class="sub">${fmtNum(tables.dbs)} database${tables.dbs === 1 ? "" : "s"} · ${fmtNum(tables.replicated)} replicated · ${fmtNum(tables.distributed)} distributed</div></div>
      <div class="card"><div class="label">Rows</div><div class="value">${fmtQty(rows.rows)}</div>
        <div class="sub">one replica per shard</div></div>
      <div class="card"><div class="label">Data on disk</div><div class="value">${fmtBytes(storage.disk)}</div>
        <div class="sub">${ratio(storage.comp, storage.uncomp)} compression · ${fmtNum(storage.parts)} parts</div></div>
      <div class="card"><div class="label">Activity</div><div class="value">${fmtNum(activity.queries)}</div>
        <div class="sub">queries · ${fmtNum(activity.merges)} merges · ${fmtNum(activity.mutations)} mutations</div></div>
    </div>
    <div class="two-col">
      <div class="panel"><h2>Health checks</h2>${checksHTML(checks)}</div>
      <div>
        <div class="panel"><h2>Topology</h2>${topologyHTML()}</div>
        <div class="panel"><h2>Queries, last 60 minutes</h2>
          <div class="muted small">${fmtNum(totalQ)} finished · ${totalErr ? `<b style="color:var(--red)">${fmtNum(totalErr)} failed</b>` : "0 failed"} · peak ${fmtNum(peak)}/min (from system.query_log)</div>
          <div class="spark">${mins.map((m) => `<i class="${m.err > m.ok / 10 && m.err ? "err" : ""}" style="height:${(100 * (m.ok + m.err)) / peak}%" title="${m.ok} ok, ${m.err} failed"></i>`).join("")}</div>
        </div>
      </div>
    </div>
    <div class="two-col">
      <div class="panel"><h2>Resources (all nodes)</h2>
        <div class="muted small">Memory tracked by ClickHouse · ${fmtBytes(mem.used)}</div>
        <div class="muted small" style="margin-top:10px">Default disk · ${fmtBytes(disks.used)} of ${fmtBytes(disks.total)}</div>
        ${bar(pct(disks.used, disks.total), 80, 90, "bigbar")}
        <div class="muted small" style="margin-top:10px">Compression · ${fmtBytes(storage.comp)} stored for ${fmtBytes(storage.uncomp)} of raw data</div>
        ${bar(pct(storage.comp, storage.uncomp), 101, 101, "bigbar")}
      </div>
      <div class="panel"><h2>Cluster</h2>
        <dl class="kv">
          <dt>Version</dt><dd>${esc(info.version)}${activity.versions > 1 ? ` <span class="badge warn">${activity.versions} versions across nodes</span>` : ""}</dd>
          <dt>Uptime</dt><dd>${fmtSec(info.uptime)} <span class="muted">(shortest across nodes: ${fmtSec(activity.min_uptime)})</span></dd>
          <dt>Time zone</dt><dd>${esc(info.tz)}</dd>
          <dt>Answered by</dt><dd>${esc(info.node)} <span class="muted">(${esc(info.host)})</span></dd>
          <dt>Endpoints</dt><dd class="mono">${state.cluster.hosts.map(esc).join("<br>")}</dd>
          ${state.cluster.username ? `<dt>ClickHouse user</dt><dd class="mono">${esc(state.cluster.username)}</dd>` : ""}
        </dl>
      </div>
    </div>`;
  $("#ov-refresh").onclick = () => { refreshHealthPill(); route(); };
}

// ---------------------------------------------------------------- nodes

async function renderNodes(el) {
  const draw = async () => {
    const [base, mets, amets, disks, parts] = await Promise.all([
      sql(`SELECT displayName() AS node, hostName() AS host, tcpPort() AS port, version() AS version, uptime() AS uptime FROM ${S("one")}`),
      sql(`SELECT displayName() AS node, metric, value FROM ${S("metrics")} WHERE metric IN ('Query','Merge','PartMutation','TCPConnection','HTTPConnection','InterserverConnection','MySQLConnection','PostgreSQLConnection','MemoryTracking','ReplicatedFetch','ReplicatedSend','BackgroundMergesAndMutationsPoolTask','BackgroundMergesAndMutationsPoolSize','DelayedInserts')`),
      sql(`SELECT displayName() AS node, metric, value FROM ${S("asynchronous_metrics")} WHERE metric IN ('OSMemoryTotal','OSMemoryAvailable','CGroupMemoryTotal','LoadAverage1','LoadAverage5','LoadAverage15','OSUserTimeNormalized','OSSystemTimeNormalized','OSIOWaitTimeNormalized','NumberOfCPUCores','MaxPartCountForPartition','ReplicasMaxAbsoluteDelay')`),
      sql(`SELECT displayName() AS node, name, total_space AS total, total_space - free_space AS used FROM ${S("disks")} WHERE NOT is_remote AND total_space > 0`),
      sql(`SELECT displayName() AS node, count() AS parts, sum(bytes_on_disk) AS bytes FROM ${S("parts")} WHERE active GROUP BY node`),
    ]);
    const by = {};
    base.forEach((b) => (by[b.node] = { ...b, m: {}, a: {}, disks: [], parts: 0, bytes: 0 }));
    mets.forEach((r) => by[r.node] && (by[r.node].m[r.metric] = Number(r.value)));
    amets.forEach((r) => by[r.node] && (by[r.node].a[r.metric] = Number(r.value)));
    disks.forEach((r) => by[r.node]?.disks.push(r));
    parts.forEach((r) => by[r.node] && Object.assign(by[r.node], { parts: r.parts, bytes: r.bytes }));
    // Place each node in the topology (shard / replica) by port and host.
    const topoNodes = state.topo?.nodes || [];
    const rows = Object.values(by).map((n) => {
      const cands = topoNodes.filter((t) => t.port === n.port);
      const t = cands.length === 1 ? cands[0] : cands.find((c) => c.host_name === n.host || n.host.startsWith(c.host_name + ".") || c.host_name.startsWith(n.host + "."));
      const memTotal = n.a.CGroupMemoryTotal || n.a.OSMemoryTotal || 0;
      const disk = n.disks.find((d) => d.name === "default") || n.disks[0] || {};
      const cpu = n.a.OSUserTimeNormalized !== undefined ? 100 * ((n.a.OSUserTimeNormalized || 0) + (n.a.OSSystemTimeNormalized || 0)) : null;
      return {
        ...n, shard: t?.shard_num, replica: t?.replica_num, local: t?.is_local,
        mem: n.m.MemoryTracking || 0, memTotal, memPct: memTotal ? pct(n.m.MemoryTracking, memTotal) : null, cpu,
        load: n.a.LoadAverage1, cores: n.a.NumberOfCPUCores,
        conns: (n.m.TCPConnection || 0) + (n.m.HTTPConnection || 0) + (n.m.InterserverConnection || 0) + (n.m.MySQLConnection || 0) + (n.m.PostgreSQLConnection || 0),
        diskPct: disk.total ? pct(disk.used, disk.total) : null, diskTotal: disk.total, diskWorst: Math.max(0, ...n.disks.map((d) => pct(d.used, d.total))),
        pool: n.m.BackgroundMergesAndMutationsPoolTask || 0, poolSize: n.m.BackgroundMergesAndMutationsPoolSize || 0,
        maxParts: n.a.MaxPartCountForPartition, delay: n.a.ReplicasMaxAbsoluteDelay,
      };
    });
    const expected = topoNodes.length;
    const missing = topoNodes.filter((t) => !rows.some((r) => r.shard === t.shard_num && r.replica === t.replica_num));
    const na = `<span class="muted">–</span>`;
    renderTable($("#nodes-table"), [
      { key: "node", label: "Node", html: (r) => `${r.local ? `<span title="clickview is connected to this node">★</span> ` : ""}<b>${esc(r.node)}</b><div class="sub mono">${esc(r.host)}:${esc(r.port)}</div>` },
      { key: "shard", label: "Shard / replica", num: true, sort: (r) => (r.shard || 0) * 1000 + (r.replica || 0), html: (r) => (r.shard ? `${r.shard} / ${r.replica}` : na) },
      { key: "cpu", label: "CPU", num: true, html: (r) => (r.cpu === null ? na : bar(r.cpu, 70, 90)) + (r.cores ? `<div class="sub">${r.cores} cores · load ${Number(r.load).toFixed(2)}</div>` : "") },
      { key: "mem", label: "Memory", num: true, html: (r) => (r.memPct === null ? `<span class="nowrap">${fmtBytes(r.mem)}</span>` : bar(r.memPct, 75, 90) + `<div class="sub">${fmtBytes(r.mem)} of ${fmtBytes(r.memTotal)}</div>`) },
      { key: "diskPct", label: "Disk", num: true, html: (r) => (r.diskPct === null ? na : bar(r.diskPct, 80, 90) + `<div class="sub">of ${fmtBytes(r.diskTotal)}${r.disks.length > 1 ? ` · ${r.disks.length} disks, worst ${r.diskWorst.toFixed(0)}%` : ""}</div>`) },
      { key: "q", label: "Queries", num: true, sort: (r) => r.m.Query || 0, html: (r) => fmtNum(r.m.Query || 0) },
      { key: "pool", label: "Merges / pool", num: true, title: "Background merges & mutations running / pool size", html: (r) => `${fmtNum(r.m.Merge || 0)} <span class="muted">· ${fmtNum(r.pool)}/${fmtNum(r.poolSize)}</span>` },
      { key: "conns", label: "Conns", num: true, title: "TCP + HTTP + interserver + MySQL + PostgreSQL connections" },
      { key: "parts", label: "Parts", num: true, html: (r) => `${fmtNum(r.parts)}<div class="sub">${fmtBytes(r.bytes)}</div>` },
      { key: "maxParts", label: "Max parts/partition", num: true, html: (r) => (r.maxParts === undefined ? na : `<span class="${r.maxParts >= 300 ? "age-crit" : r.maxParts >= 100 ? "age-warn" : ""}">${fmtNum(r.maxParts)}</span>`) },
      { key: "delay", label: "Repl. delay", num: true, html: (r) => (r.delay === undefined ? na : `<span class="${r.delay > 300 ? "age-warn" : ""}">${fmtSec(r.delay)}</span>`) },
      { key: "version", label: "Version" },
      { key: "uptime", label: "Uptime", num: true, html: (r) => fmtSec(r.uptime) },
    ], rows, { sortKey: "shard", sortDir: 1 });
    $("#nodes-missing").innerHTML = missing.length ? `<div class="err-box">${missing.length} of ${expected} nodes did not answer: ${missing.map((m) => esc(`${m.host_name}:${m.port} (shard ${m.shard_num}, replica ${m.replica_num})`)).join(", ")}</div>` : "";
    updated("#nodes-updated");
  };
  el.innerHTML = pageHead("Nodes", `<span class="muted small" id="nodes-updated"></span>${refreshControl("nodes")}<button id="nodes-refresh">↻ Refresh</button>`) +
    `<div id="nodes-missing"></div><div id="nodes-table"></div>
    <p class="muted small">One row per node of <code>${esc(state.topo?.cluster || "this server")}</code>, read with <code>clusterAllReplicas()</code> from system.metrics, system.asynchronous_metrics and system.disks.
    CPU and OS memory come from Linux only; on other systems they show –. Disk bars turn yellow at 80% and red at 90%.</p>`;
  $("#nodes-refresh").onclick = draw;
  await draw();
  startAutoRefresh("nodes", draw);
}

// ---------------------------------------------------------------- databases & tables

const engineCls = (e) => (/^Replicated/.test(e) ? "repl" : e === "Distributed" ? "dist" : /View$/.test(e) ? "view" : "");
const hasData = (e) => /MergeTree$/.test(e) || ["Log", "TinyLog", "StripeLog", "Memory", "Set", "Join"].includes(e);

async function renderTables(el, query) {
  el.innerHTML = pageHead("Databases & tables", `<button id="tb-refresh">↻ Refresh</button>`) + `
    <div class="kpi-row" id="tb-dbs"></div>
    <div class="toolbar">
      <input type="search" id="tb-filter" placeholder="Filter by database.table or engine…" value="${esc(query.get("q") || "")}">
      <select id="tb-db"><option value="">All databases</option></select>
      <label class="check"><input type="checkbox" data-pref="tables.system" id="tb-system"> show system databases</label>
      <label class="check"><input type="checkbox" data-pref="tables.empty" id="tb-empty" checked> show tables without data (views, Distributed…)</label>
      <span class="spacer"></span><span class="muted small" id="tb-count"></span>
    </div><div id="tb-table"></div>
    <p class="muted small">Rows count each shard once (one replica per shard). Size on disk counts every replica: it is what the tables really use.
      “Nodes” is how many nodes have the table; a replicated table missing on a node usually means a forgotten <code>ON CLUSTER</code>.</p>`;
  let rows = [], dbs = [];
  const draw = () => {
    const f = $("#tb-filter").value.trim().toLowerCase();
    const sys = $("#tb-system").checked, empty = $("#tb-empty").checked, db = $("#tb-db").value;
    const vis = rows.filter((r) => (sys || !SYSTEM_DBS.includes(r.database)) && (!db || r.database === db) && (empty || r.disk > 0 || hasData(r.engine)) &&
      (!f || `${r.database}.${r.name}`.toLowerCase().includes(f) || r.engine.toLowerCase().includes(f)));
    $("#tb-count").textContent = `${vis.length} of ${rows.length} tables`;
    const nNodes = Math.max(1, state.topo?.nodes?.length || 1);
    renderTable($("#tb-table"), [
      { key: "name", label: "Table", sort: (r) => `${r.database}.${r.name}`, html: (r) => `<span class="muted">${esc(r.database)}.</span><a href="#" data-info="${esc(r.database)}\u001f${esc(r.name)}"><b>${esc(r.name)}</b></a>${r.comment ? `<div class="sub">${esc(r.comment)}</div>` : ""}` },
      { key: "engine", label: "Engine", html: (r) => `<span class="engine ${engineCls(r.engine)}">${esc(r.engine)}</span>` },
      { key: "nodes", label: "Nodes", num: true, html: (r) => `<span class="${r.nodes < nNodes && /^Replicated|Distributed/.test(r.engine) ? "age-warn" : ""}" title="${esc(r.nodeList)}">${r.nodes}/${nNodes}</span>` },
      { key: "rows", label: "Rows", num: true, html: (r) => (r.rows ? fmtNum(r.rows) : `<span class="muted">–</span>`) },
      { key: "disk", label: "On disk", num: true, html: (r) => (r.disk ? fmtBytes(r.disk) : `<span class="muted">–</span>`) },
      { key: "ratio", label: "Ratio", num: true, sort: (r) => (r.comp ? r.uncomp / r.comp : 0), title: "uncompressed / compressed", html: (r) => `<span class="ratio">${ratio(r.comp, r.uncomp)}</span>` },
      { key: "parts", label: "Parts", num: true, html: (r) => (r.parts ? fmtNum(r.parts) : "") },
      { key: "partitions", label: "Partitions", num: true, html: (r) => (r.partitions ? fmtNum(r.partitions) : "") },
      { key: "modified", label: "Last write", html: (r) => `<span class="nowrap small">${r.modified ? esc(r.modified) : ""}</span>` },
      { key: "_a", label: "", nosort: true, cls: "actions", html: (r) => `
          <select data-op="${esc(r.database)}\u001f${esc(r.name)}" title="Table operations">
            <option value="">Actions…</option>
            <option value="explore">Explore rows</option>
            <option value="select">Query in console</option>
            ${/MergeTree$/.test(r.engine) ? `<option value="ttl">TTL…</option>` : ""}
            ${/MergeTree$/.test(r.engine) ? `<option value="optimize" ${canWrite() ? "" : "disabled"}>Optimize (merge parts)…</option><option value="optimize_final" ${canWrite() ? "" : "disabled"}>Optimize FINAL…</option>` : ""}
            ${/^Replicated/.test(r.engine) ? `<option value="sync" ${canOperate() ? "" : "disabled"}>Sync replica</option><option value="restart" ${canOperate() ? "" : "disabled"}>Restart replica…</option>` : ""}
            ${r.engine === "Distributed" ? `<option value="flush" ${canOperate() ? "" : "disabled"}>Flush distributed queue</option>` : ""}
            ${hasData(r.engine) ? `<option value="truncate" ${canWrite() ? "" : "disabled"}>Truncate…</option>` : ""}
          </select>
          <button class="danger sm" data-drop="${esc(r.database)}\u001f${esc(r.name)}" ${canWrite() ? "" : "disabled"}>Drop</button>` },
    ], vis, { sortKey: "disk", sortDir: -1, empty: "No tables match", onRender: bind });
  };
  const split = (v) => v.split("\u001f");
  const bind = () => {
    $$("[data-info]").forEach((a) => (a.onclick = (e) => { e.preventDefault(); tableInfo(...split(a.dataset.info)); }));
    $$("[data-drop]").forEach((b) => (b.onclick = () => dropTable(...split(b.dataset.drop), rows, load)));
    $$("[data-op]").forEach((s) => (s.onchange = () => { const op = s.value; s.value = ""; tableOp(...split(s.dataset.op), op, rows, load); }));
  };
  const load = async () => {
    const notSys = "";
    const [tables, sizes, logical] = await Promise.all([
      sql(`SELECT database, name, any(engine) AS engine, count() AS nodes, arrayStringConcat(groupArray(displayName()), ', ') AS nodeList, any(comment) AS comment
        FROM ${S("tables")} WHERE NOT is_temporary ${notSys} GROUP BY database, name`),
      sql(`SELECT database, table, sum(bytes_on_disk) AS disk, sum(data_compressed_bytes) AS comp, sum(data_uncompressed_bytes) AS uncomp,
        count() AS parts, uniqExact(partition_id) AS partitions, toString(max(modification_time)) AS modified FROM ${S("parts")} WHERE active GROUP BY database, table`),
      sqlSafe(`SELECT database, table, sum(rows) AS rows FROM ${S1("parts")} WHERE active GROUP BY database, table`),
    ]);
    const key = (d, t) => d + "\u001f" + t;
    const sz = new Map(sizes.map((s) => [key(s.database, s.table), s]));
    const lg = new Map(logical.map((s) => [key(s.database, s.table), s.rows]));
    rows = tables.map((t) => ({ ...t, ...(sz.get(key(t.database, t.name)) || {}), rows: lg.get(key(t.database, t.name)) || 0 }));
    rows.forEach((r) => { r.disk = r.disk || 0; });
    // Per-database cards.
    const per = {};
    rows.filter((r) => !SYSTEM_DBS.includes(r.database)).forEach((r) => {
      const d = (per[r.database] = per[r.database] || { tables: 0, disk: 0, rows: 0 });
      d.tables++; d.disk += r.disk; d.rows += Number(r.rows) || 0;
    });
    dbs = Object.entries(per).sort((a, b) => b[1].disk - a[1].disk);
    $("#tb-dbs").innerHTML = dbs.slice(0, 8).map(([n, d]) => `<a class="card" href="#" data-db="${esc(n)}" style="color:inherit"><div class="label">database</div>
      <div class="value" style="font-size:16px">${esc(n)}</div><div class="sub">${d.tables} tables · ${fmtBytes(d.disk)} · ${fmtQty(d.rows)} rows</div></a>`).join("");
    const sel = $("#tb-db"), cur = sel.value || query.get("db") || prefs.get("tables.db", "");
    sel.innerHTML = `<option value="">All databases</option>` + [...new Set(rows.map((r) => r.database))].sort().map((d) => `<option ${d === cur ? "selected" : ""}>${esc(d)}</option>`).join("");
    $$("[data-db]").forEach((a) => (a.onclick = (e) => { e.preventDefault(); sel.value = a.dataset.db; draw(); }));
    draw();
  };
  $("#tb-filter").oninput = draw;
  $("#tb-system").onchange = draw;
  $("#tb-empty").onchange = draw;
  $("#tb-db").onchange = () => { prefs.set("tables.db", $("#tb-db").value); draw(); };
  $("#tb-refresh").onclick = load;
  await load();
}

// clusterChoice offers ON CLUSTER for statements that must run on every node.
function clusterChoice(id, checked = true) {
  if (!state.topo?.cluster) return "";
  return `<label class="check" style="margin-top:10px"><input type="checkbox" id="${id}" ${checked ? "checked" : ""}> run on every node (<code>ON CLUSTER ${esc(state.topo.cluster)}</code>)</label>`;
}

async function tableOp(db, t, op, rows, reload) {
  if (!op) return;
  const name = fq(db, t);
  const row = rows.find((r) => r.database === db && r.name === t) || {};
  if (op === "ttl") return tableInfo(db, t, "TTL");
  if (op === "explore") return go("explore", "table=" + encodeURIComponent(`${db}.${t}`));
  if (op === "select") return openInConsole(`SELECT *\nFROM ${name}\nLIMIT 100`);
  if (op === "sync") return exec(`SYSTEM SYNC REPLICA ${name} LIGHTWEIGHT`, `${db}.${t}: replica synced`);
  if (op === "flush") return exec(`SYSTEM FLUSH DISTRIBUTED ${name}`, `${db}.${t}: distributed queue flushed`);
  const defs = {
    optimize: { title: "Optimize table", stmt: (oc) => `OPTIMIZE TABLE ${name}${oc}`, intro: `<p>Asks ClickHouse to merge parts of <b>${esc(db)}.${esc(t)}</b> now. It uses I/O; watch it on the Merges page.</p>`, label: "Optimize", danger: false },
    optimize_final: { title: "Optimize FINAL", stmt: (oc) => `OPTIMIZE TABLE ${name}${oc} FINAL`, intro: `<p>Rewrites <b>every</b> partition of <b>${esc(db)}.${esc(t)}</b> into one part (and applies Replacing/Collapsing logic). On a big table this can run for hours and needs free disk space equal to the table size.</p>`, label: "Optimize FINAL", danger: true },
    restart: { title: "Restart replica", stmt: (oc) => `SYSTEM RESTART REPLICA${oc} ${name}`, intro: `<p>Re-initialises the Keeper session of <b>${esc(db)}.${esc(t)}</b>: the usual fix for a read-only replica.</p>`, label: "Restart", danger: false },
    truncate: { title: "Truncate table", stmt: (oc) => `TRUNCATE TABLE ${name}${oc}`, intro: `<p>Deletes <b>all data</b> in <b>${esc(db)}.${esc(t)}</b> (${fmtNum(row.rows)} rows). This cannot be undone.</p>`, label: "Truncate", danger: true, typed: t },
  }[op];
  if (!defs) return;
  const multi = multiNode() && row.nodes > 1;
  previewStmt = () => { const b = $("#op-sql"); if (b) b.innerHTML = sqlHTML(defs.stmt($("#op-oc")?.checked ? onCluster() : "")); };
  const p = modal({
    title: defs.title,
    body: `${defs.intro}${multi ? clusterChoice("op-oc") : ""}<div class="panel" style="margin-top:10px" id="op-sql"></div>
      ${defs.typed ? `<div class="form-row" style="margin-top:12px"><label>Type <b>${esc(defs.typed)}</b> to confirm</label><input type="text" id="typed-confirm" autocomplete="off"></div>` : ""}`,
    buttons: [{ label: "Cancel", value: false }, { label: defs.label, value: true, cls: defs.danger ? "danger solid" : "primary", onClick: () => {
      if (defs.typed && $("#typed-confirm").value !== defs.typed) { toast("Name does not match", true); return false; }
    } }],
  });
  previewStmt();
  if (!(await p)) return;
  const ok = defs.stmt($("#op-oc")?.checked ? onCluster() : "");
  if (await exec(ok, `${db}.${t}: ${defs.label.toLowerCase()} sent`)) reload();
}
// Keep the statement preview in a modal in sync with its ON CLUSTER checkbox.
document.addEventListener("change", (e) => { if (e.target.id === "op-oc" || e.target.id === "drop-oc") previewStmt(); });
let previewStmt = () => {};

async function dropTable(db, t, rows, reload) {
  const row = rows.find((r) => r.database === db && r.name === t) || {};
  const stmt = (oc) => `DROP TABLE ${fq(db, t)}${oc} SYNC`;
  previewStmt = () => { const b = $("#drop-sql"); if (b) b.innerHTML = sqlHTML(stmt($("#drop-oc")?.checked ? onCluster() : "")); };
  const p = modal({
    title: "Drop table",
    body: `<p>This permanently deletes <b>${esc(db)}.${esc(t)}</b>${row.rows ? ` and its ${fmtNum(row.rows)} rows (${fmtBytes(row.disk)})` : ""}.</p>
      ${multiNode() && row.nodes > 1 ? clusterChoice("drop-oc") : ""}
      <div class="panel" style="margin-top:10px" id="drop-sql"></div>
      <div class="form-row" style="margin-top:12px"><label>Type the table name <b>${esc(t)}</b> to confirm</label><input type="text" id="typed-confirm" autocomplete="off"></div>`,
    buttons: [{ label: "Cancel", value: false }, { label: "Drop", value: true, cls: "danger solid", onClick: () => {
      if ($("#typed-confirm").value !== t) { toast("Name does not match", true); return false; }
    } }],
  });
  previewStmt();
  if (!(await p)) return;
  if (await exec(stmt($("#drop-oc")?.checked ? onCluster() : ""), `Dropped ${db}.${t}`)) reload();
}

async function tableInfo(db, t, first = "Schema") {
  const where = `database = ${lit(db)} AND table = ${lit(t)}`;
  const tabs = {
    Schema: async () => {
      const [r] = await sql(`SELECT create_table_query AS q, engine_full, partition_key, sorting_key, primary_key, sampling_key, storage_policy, total_rows, total_bytes
        FROM system.tables WHERE database = ${lit(db)} AND name = ${lit(t)}`);
      if (!r) return `<p class="muted">Not found on the connected node.</p>`;
      const pretty = await sql(`SELECT formatQuery(${lit(r.q)}) AS q`).then((x) => x[0].q).catch(() => r.q);
      return `<dl class="kv small" style="margin-bottom:12px">
        <dt>Partition key</dt><dd class="mono">${esc(r.partition_key || "–")}</dd><dt>Sorting key</dt><dd class="mono">${esc(r.sorting_key || "–")}</dd>
        <dt>Primary key</dt><dd class="mono">${esc(r.primary_key || "–")}</dd>${r.sampling_key ? `<dt>Sampling key</dt><dd class="mono">${esc(r.sampling_key)}</dd>` : ""}
        ${r.storage_policy ? `<dt>Storage policy</dt><dd>${esc(r.storage_policy)}</dd>` : ""}</dl><div class="panel">${sqlHTML(pretty)}</div>`;
    },
    Columns: async () => {
      const cols = await sql(`SELECT name, type, default_kind, default_expression, compression_codec AS codec, is_in_primary_key AS pk, is_in_sorting_key AS sk, is_in_partition_key AS part,
        data_compressed_bytes AS comp, data_uncompressed_bytes AS uncomp, comment FROM system.columns WHERE ${where.replace("table =", "table =")} ORDER BY position`);
      const total = cols.reduce((a, c) => a + (c.comp || 0), 0);
      return `<table class="feat"><thead><tr><th>Column</th><th>Type</th><th>Keys</th><th>Codec / default</th><th class="num">Stored</th><th class="num">Ratio</th><th>Share</th></tr></thead><tbody>${cols.map((c) => `<tr>
        <td class="mono"><b>${esc(c.name)}</b>${c.comment ? `<div class="sub">${esc(c.comment)}</div>` : ""}</td><td>${typePill(c.type)}</td>
        <td class="small">${[c.part ? "partition" : "", c.pk ? "primary" : c.sk ? "sort" : ""].filter(Boolean).map((k) => `<span class="badge">${k}</span>`).join("")}</td>
        <td class="mono small">${esc(c.codec || "")}${c.default_kind ? ` ${esc(c.default_kind)} ${esc(c.default_expression)}` : ""}</td>
        <td class="num">${fmtBytes(c.comp)}</td><td class="num">${ratio(c.comp, c.uncomp)}</td>
        <td><div class="col-bar"><i style="width:${pct(c.comp, total).toFixed(1)}%"></i></div></td></tr>`).join("")}</tbody></table>
        <p class="muted small">Sizes on the connected node. See the Columns page for every table at once.</p>`;
    },
    Partitions: async () => {
      const ps = await sql(`SELECT partition, count() AS parts, sum(rows) AS rows, sum(bytes_on_disk) AS bytes, toString(min(min_time)) AS min_t, toString(max(max_time)) AS max_t,
        uniqExact(displayName()) AS nodes, max(level) AS level FROM ${S("parts")} WHERE active AND ${where} GROUP BY partition ORDER BY partition DESC LIMIT 500`);
      return ps.length ? `<table class="feat"><thead><tr><th>Partition</th><th class="num">Parts</th><th class="num">Rows (all replicas)</th><th class="num">On disk</th><th class="num">Max level</th><th class="num">Nodes</th></tr></thead><tbody>${ps.map((p) => `<tr>
        <td class="mono">${esc(p.partition)}</td><td class="num">${fmtNum(p.parts)}</td><td class="num">${fmtNum(p.rows)}</td><td class="num">${fmtBytes(p.bytes)}</td><td class="num">${p.level}</td><td class="num">${p.nodes}</td></tr>`).join("")}</tbody></table>`
        : `<p class="muted">No active parts.</p>`;
    },
    "Per node": async () => {
      const ns = await sql(`SELECT displayName() AS node, count() AS parts, sum(rows) AS rows, sum(bytes_on_disk) AS bytes, toString(max(modification_time)) AS modified
        FROM ${S("parts")} WHERE active AND ${where} GROUP BY node ORDER BY node`);
      const reps = await sqlSafe(`SELECT displayName() AS node, is_leader, is_readonly, absolute_delay, queue_size, active_replicas, total_replicas, replica_name FROM ${S("replicas")} WHERE ${where} ORDER BY node`);
      const rp = new Map(reps.map((r) => [r.node, r]));
      return `<table class="feat"><thead><tr><th>Node</th><th class="num">Parts</th><th class="num">Rows</th><th class="num">On disk</th><th>Last write</th>${reps.length ? "<th>Replica</th><th class=num>Delay</th><th class=num>Queue</th>" : ""}</tr></thead><tbody>${ns.map((n) => {
        const r = rp.get(n.node);
        return `<tr><td><b>${esc(n.node)}</b></td><td class="num">${fmtNum(n.parts)}</td><td class="num">${fmtNum(n.rows)}</td><td class="num">${fmtBytes(n.bytes)}</td><td class="small">${esc(n.modified)}</td>
          ${reps.length ? `<td class="small">${r ? `${esc(r.replica_name)} ${r.is_leader ? '<span class="badge">leader</span>' : ""}${r.is_readonly ? '<span class="badge warn">read-only</span>' : ""}` : ""}</td><td class="num">${r ? fmtSec(r.absolute_delay) : ""}</td><td class="num">${r ? fmtNum(r.queue_size) : ""}</td>` : ""}</tr>`;
      }).join("")}</tbody></table>`;
    },
    TTL: () => ttlTab(db, t),
    Parts: async () => {
      const ps = await sql(`SELECT displayName() AS node, name, partition, rows, bytes_on_disk AS bytes, level, toString(modification_time) AS modified, part_type, disk_name
        FROM ${S("parts")} WHERE active AND ${where} ORDER BY modification_time DESC LIMIT 300`);
      return `<table class="feat"><thead><tr><th>Node</th><th>Part</th><th>Partition</th><th class="num">Rows</th><th class="num">Size</th><th class="num">Level</th><th>Type</th><th>Disk</th><th>Modified</th></tr></thead><tbody>${ps.map((p) => `<tr>
        <td>${esc(p.node)}</td><td class="mono small">${esc(p.name)}</td><td class="mono small">${esc(p.partition)}</td><td class="num">${fmtNum(p.rows)}</td><td class="num">${fmtBytes(p.bytes)}</td>
        <td class="num">${p.level}</td><td class="small">${esc(p.part_type)}</td><td class="small">${esc(p.disk_name)}</td><td class="small nowrap">${esc(p.modified)}</td></tr>`).join("")}</tbody></table>
        <p class="muted small">Newest 300 active parts.</p>`;
    },
  };
  const body = `<div class="tabs">${Object.keys(tabs).map((n) => `<button data-tab="${n}" class="${n === first ? "on" : ""}">${n}</button>`).join("")}</div><div id="info-body" class="loading">Loading…</div>`;
  const p = modal({ title: `${db}.${t}`, body, wide: true, buttons: [
    { label: "Columns page", onClick: () => go("columns", "pattern=" + encodeURIComponent(`${db}.${t}`)) },
    { label: "Explore rows", onClick: () => go("explore", "table=" + encodeURIComponent(`${db}.${t}`)) },
    { label: "Query in console", onClick: () => openInConsole(`SELECT *\nFROM ${fq(db, t)}\nLIMIT 100`) },
    { label: "Close" }] });
  const show = async (n) => {
    $$("[data-tab]").forEach((b) => b.classList.toggle("on", b.dataset.tab === n));
    const box = $("#info-body");
    box.className = "loading"; box.textContent = "Loading…";
    try { const html = await tabs[n](); box.className = ""; box.innerHTML = html; }
    catch (e) { box.className = "err-box"; box.textContent = e.message; }
  };
  $$("[data-tab]").forEach((b) => (b.onclick = () => show(b.dataset.tab)));
  show(first);
  return p;
}

// ---------------------------------------------------------------- columns

// Type families, for colour coding.
function typeClass(t) {
  const b = t.replace(/^(Nullable|LowCardinality)\((.*)\)$/, "$2").replace(/^(Nullable)\((.*)\)$/, "$2");
  if (/^LowCardinality/.test(t)) return "t-kw";
  if (/^(String|FixedString)/.test(b)) return "t-text";
  if (/^(U?Int|Float|Decimal|BFloat)/.test(b)) return "t-num";
  if (/^(Date|DateTime|Time)/.test(b)) return "t-date";
  if (/^Bool/.test(b)) return "t-bool";
  if (/^(IPv4|IPv6|UUID|Point|Ring|Polygon|MultiPolygon)/.test(b)) return "t-geo";
  if (/^(AggregateFunction|SimpleAggregateFunction)/.test(b)) return "t-vec";
  if (/^(Array|Map|Tuple|Nested|JSON|Object|Variant|Dynamic)/.test(b)) return "t-obj";
  if (/^Enum/.test(b)) return "t-kw";
  return "";
}
const typePill = (t) => `<span class="tpill ${typeClass(t)}">${esc(t)}</span>`;
const globRe = (g) => new RegExp("^" + g.split("*").map((x) => x.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$", "i");

async function renderColumns(el, query) {
  const dbs = await sql(`SELECT DISTINCT database FROM system.tables WHERE database NOT IN (${SYSTEM_DBS.map(lit).join(",")}) ORDER BY database`);
  const initial = query.get("pattern") || prefs.get("columns.pattern") || (dbs[0] ? `${dbs[0].database}.*` : "*.*");
  el.innerHTML = pageHead("Columns", `<button id="col-csv">⤓ CSV</button>`) + `
    <div class="toolbar">
      <input type="text" id="col-pattern" list="col-list" value="${esc(initial)}" placeholder="database.table glob, e.g. analytics.*_local" style="min-width:300px">
      <datalist id="col-list">${dbs.map((d) => `<option value="${esc(d.database)}.*">`).join("")}</datalist>
      <button class="primary" id="col-load">Load</button>
      <input type="search" id="col-filter" placeholder="Filter column name…">
      <select id="col-type"><option value="">All types</option></select>
      <label class="check"><input type="checkbox" data-pref="columns.conflicts" id="col-conflicts"> only conflicts &amp; drift</label>
    </div>
    <div class="top-head" id="col-summary"></div>
    <div id="col-table"></div>
    <p class="muted small">One row per column name across the matching tables. Sizes add up every node, so a column's share shows where the disk goes.
      A <b>type conflict</b> is a column name with different types in different tables (it breaks <code>UNION</code>s and Distributed tables over them);
      <b>drift</b> is the same table having different column types on different nodes, usually an <code>ALTER</code> run without <code>ON CLUSTER</code>.
      Small parts use the <i>compact</i> format, which does not record per-column sizes: tables made only of small parts show 0 B.</p>`;
  let merged = [], current = initial, totalComp = 0;
  const load = async () => {
    current = $("#col-pattern").value.trim() || "*.*";
    prefs.set("columns.pattern", current);
    history.replaceState(null, "", `#/${encodeURIComponent(state.cluster.name)}/columns?pattern=${encodeURIComponent(current)}`);
    const [dbg, tg] = current.includes(".") ? current.split(/\.(.*)/s) : [current, "*"];
    const like = (g) => lit(g.replace(/[%_\\]/g, "\\$&").replace(/\*/g, "%"));
    $("#col-table").innerHTML = `<div class="loading">Loading…</div>`;
    let rows;
    try {
      rows = await sql(`SELECT database, table, name, groupUniqArray(type) AS types, uniqExact(displayName()) AS nodes, sum(data_compressed_bytes) AS comp,
          sum(data_uncompressed_bytes) AS uncomp, max(is_in_sorting_key) AS sk, max(is_in_partition_key) AS pk, any(compression_codec) AS codec
        FROM ${S("columns")} WHERE database LIKE ${like(dbg)} AND table LIKE ${like(tg || "*")} AND database NOT IN (${SYSTEM_DBS.map(lit).join(",")})
        GROUP BY database, table, name ORDER BY name LIMIT 50000`);
    } catch (e) { $("#col-table").innerHTML = `<div class="err-box">${esc(e.message)}</div>`; return; }
    const tables = new Set(rows.map((r) => `${r.database}.${r.table}`));
    const byName = new Map();
    for (const r of rows) {
      let m = byName.get(r.name);
      if (!m) { m = { name: r.name, types: {}, tables: [], comp: 0, uncomp: 0, drift: [], keys: new Set(), codecs: new Set() }; byName.set(r.name, m); }
      const tn = `${r.database}.${r.table}`;
      m.tables.push(tn);
      r.types.forEach((ty) => (m.types[ty] = m.types[ty] || []).push(tn));
      if (r.types.length > 1) m.drift.push(tn);
      m.comp += r.comp; m.uncomp += r.uncomp;
      if (r.sk) m.keys.add("sort"); if (r.pk) m.keys.add("partition");
      if (r.codec) m.codecs.add(r.codec);
    }
    merged = [...byName.values()];
    merged.forEach((m) => (m.conflict = Object.keys(m.types).length > 1 && m.drift.length === 0 ? true : Object.keys(m.types).length > 1));
    totalComp = merged.reduce((a, m) => a + m.comp, 0);
    const types = [...new Set(merged.flatMap((m) => Object.keys(m.types)))].sort();
    $("#col-type").innerHTML = `<option value="">All types</option>` + types.map((t) => `<option>${esc(t)}</option>`).join("");
    const conflicts = merged.filter((m) => m.conflict && !m.drift.length).length, drift = merged.filter((m) => m.drift.length).length;
    const top = [...merged].sort((a, b) => b.comp - a.comp)[0];
    $("#col-summary").innerHTML = `
      <div class="card"><div class="label">Tables</div><div class="value">${tables.size}</div><div class="sub trunc" title="${esc([...tables].join(", "))}">${esc([...tables].slice(0, 3).join(", "))}${tables.size > 3 ? "…" : ""}</div></div>
      <div class="card"><div class="label">Distinct columns</div><div class="value">${fmtNum(merged.length)}</div><div class="sub">${fmtNum(rows.length)} table columns</div></div>
      <div class="card"><div class="label">Stored</div><div class="value">${fmtBytes(totalComp)}</div><div class="sub">${ratio(totalComp, merged.reduce((a, m) => a + m.uncomp, 0))} compression</div></div>
      <div class="card"><div class="label">Biggest column</div><div class="value" style="font-size:16px;margin-top:8px">${esc(top?.name || "–")}</div><div class="sub">${top ? fmtBytes(top.comp) + " · " + pct(top.comp, totalComp).toFixed(0) + "% of the data" : ""}</div></div>
      <div class="card ${conflicts ? "yellow" : ""}"><div class="label">Type conflicts</div><div class="value">${conflicts}</div><div class="sub">same name, different types</div></div>
      <div class="card ${drift ? "red" : ""}"><div class="label">Schema drift</div><div class="value" ${drift ? 'style="color:var(--red)"' : ""}>${drift}</div><div class="sub">types differ between nodes</div></div>`;
    draw();
  };
  const draw = () => {
    const f = $("#col-filter").value.trim().toLowerCase(), t = $("#col-type").value, only = $("#col-conflicts").checked;
    const total = new Set(merged.flatMap((m) => m.tables)).size;
    const rows = merged.filter((m) => (!f || (f.includes("*") ? globRe(f).test(m.name) : m.name.toLowerCase().includes(f))) && (!t || m.types[t]) && (!only || m.conflict || m.drift.length));
    renderTable($("#col-table"), [
      { key: "name", label: "Column", html: (m) => `<span class="mono"><b>${esc(m.name)}</b></span>${[...m.keys].map((k) => `<span class="badge">${k} key</span>`).join("")}` },
      { key: "type", label: "Type", sort: (m) => Object.keys(m.types).join(","), html: (m) => Object.keys(m.types).map((ty) =>
          `<span title="${esc(m.types[ty].join(", "))}">${typePill(ty)}${Object.keys(m.types).length > 1 ? ` <span class="small muted">×${m.types[ty].length}</span>` : ""}</span>`).join(" ") +
          (m.drift.length ? `<span class="badge warn" style="background:var(--red-soft);color:var(--red)" title="types differ between nodes in: ${esc(m.drift.join(", "))}">drift</span>`
            : m.conflict ? `<span class="badge warn">conflict</span>` : "") },
      { key: "codec", label: "Codec", nosort: true, html: (m) => `<span class="mono small">${esc([...m.codecs].join(" | "))}</span>` },
      { key: "comp", label: "Stored", num: true, html: (m) => fmtBytes(m.comp) },
      { key: "ratio", label: "Ratio", num: true, sort: (m) => (m.comp ? m.uncomp / m.comp : 0), html: (m) => ratio(m.comp, m.uncomp) },
      { key: "share", label: "Share of data", num: true, sort: (m) => m.comp, html: (m) => `<div class="barcell"><div class="col-bar" style="flex:1"><i style="width:${pct(m.comp, totalComp).toFixed(1)}%"></i></div><span>${pct(m.comp, totalComp).toFixed(1)}%</span></div>` },
      { key: "tables", label: "In tables", num: true, sort: (m) => m.tables.length, html: (m) => `<span title="${esc(m.tables.join(", "))}">${m.tables.length}/${total}</span>` },
    ], rows, { sortKey: "comp", sortDir: -1, empty: "No columns match", limit: 2000 });
  };
  $("#col-load").onclick = load;
  $("#col-pattern").onkeydown = (e) => { if (e.key === "Enter") load(); };
  $("#col-pattern").onchange = load;
  $("#col-filter").oninput = draw;
  ["#col-type", "#col-conflicts"].forEach((s) => ($(s).onchange = draw));
  $("#col-csv").onclick = () => {
    const q = (v) => `"${String(v).replace(/"/g, '""')}"`;
    const lines = [["column", "types", "conflict", "drift", "tables", "stored_bytes", "uncompressed_bytes"].join(",")].concat(merged.map((m) =>
      [m.name, Object.keys(m.types).join("|"), m.conflict, m.drift.join("|"), m.tables.join("|"), m.comp, m.uncomp].map(q).join(",")));
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([lines.join("\n")], { type: "text/csv" }));
    a.download = `${current.replace(/[^\w.-]+/g, "_")}-columns.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  await load();
}

// ---------------------------------------------------------------- parts (tables x nodes)

async function renderParts(el) {
  el.innerHTML = pageHead("Parts", `<span class="muted small" id="pt-updated"></span>${refreshControl("parts")}<button id="pt-refresh">↻ Refresh</button>`) + `
    <div class="toolbar">
      <input type="search" id="pt-filter" placeholder="Filter tables…">
      <label class="check"><input type="checkbox" data-pref="parts.system" id="pt-system"> show system tables</label>
      <label class="check"><input type="checkbox" data-pref="parts.problems" id="pt-problems"> only tables with problems</label>
      <span class="spacer"></span>
      <span class="legend"><span><span class="heat">12</span> healthy</span><span><span class="heat warn">150</span> many parts in a partition</span>
        <span><span class="heat crit">600</span> near parts_to_delay_insert</span><span><span class="heat">8 <small>Δ</small></span> replicas differ</span></span>
    </div><div id="pt-grid"></div>
    <h2 style="margin-top:22px">Detached parts</h2><div id="pt-detached"></div>`;
  let data = [], nodes = [], limit = 1000;
  const draw = () => {
    const f = $("#pt-filter").value.trim().toLowerCase(), sys = $("#pt-system").checked, probs = $("#pt-problems").checked;
    const byTable = {};
    data.forEach((d) => ((byTable[`${d.database}.${d.table}`] = byTable[`${d.database}.${d.table}`] || {})[d.node] = d));
    // Replicas of a shard should hold the same rows; flag a node whose shard-mates differ.
    const topo = state.topo?.nodes || [];
    const shardOf = {};
    nodes.forEach((n) => { const t = topo.find((x) => x.port === n.port && (topo.filter((y) => y.port === n.port).length === 1 || x.host_name === n.host)); shardOf[n.node] = t?.shard_num; });
    const warnAt = Math.min(150, limit / 3), critAt = limit / 2;
    let names = Object.keys(byTable).sort();
    names = names.filter((n) => (sys || !SYSTEM_DBS.includes(n.split(".")[0])) && (!f || n.toLowerCase().includes(f)));
    const rowsHTML = names.map((name) => {
      const cells = byTable[name];
      const shardRows = {};
      Object.values(cells).forEach((c) => ((shardRows[shardOf[c.node]] = shardRows[shardOf[c.node]] || new Set()).add(c.rows)));
      let problem = false;
      const tds = nodes.map((n) => {
        const c = cells[n.node];
        if (!c) return `<td style="text-align:center"><span class="heat none">·</span></td>`;
        const cls = c.max_parts >= critAt ? "crit" : c.max_parts >= warnAt ? "warn" : "";
        const differ = c.replicated && shardOf[n.node] !== undefined && shardRows[shardOf[n.node]]?.size > 1;
        if (cls || differ) problem = true;
        return `<td style="text-align:center"><span class="heat ${cls}" data-cell="${esc(name)}\u001f${esc(n.node)}" style="cursor:pointer"
          title="${esc(`${name} on ${n.node}\n${fmtNum(c.parts)} active parts in ${fmtNum(c.partitions)} partitions (max ${fmtNum(c.max_parts)} in one)\n${fmtNum(c.rows)} rows · ${fmtBytes(c.bytes)}${differ ? "\nreplicas of this shard hold different row counts (catching up, or lost data)" : ""}`)}">${fmtNum(c.parts)}${differ ? "<small>Δ</small>" : ""}</span>
          <div class="sub">${fmtBytes(c.bytes)}</div></td>`;
      }).join("");
      return probs && !problem ? "" : `<tr><td class="nowrap"><b>${esc(name)}</b></td>${tds}</tr>`;
    }).join("");
    const head = `<th>Table</th>${nodes.map((n) => `<th class="node-col">${esc(n.node)}<span class="nodesub">${shardOf[n.node] ? "shard " + shardOf[n.node] : esc(n.host)}</span></th>`).join("")}`;
    $("#pt-grid").innerHTML = `<div class="table-wrap"><table><thead><tr>${head}</tr></thead><tbody>${rowsHTML || `<tr><td class="empty" colspan="${nodes.length + 1}">No tables match</td></tr>`}</tbody></table></div>
      <p class="muted small">Active parts per table and node. Colours follow the largest partition: yellow from ${fmtNum(warnAt)} parts, red from ${fmtNum(critAt)} (inserts slow down at parts_to_delay_insert = ${fmtNum(limit)}). Click a cell for its partitions.</p>`;
    $$("[data-cell]").forEach((s) => (s.onclick = () => { const [tbl, node] = s.dataset.cell.split("\u001f"); partitionsOn(tbl, node); }));
  };
  const load = async () => {
    const [d, n, lim, det] = await Promise.all([
      sql(`SELECT node, database, table, sum(c) AS parts, count() AS partitions, max(c) AS max_parts, sum(r) AS rows, sum(b) AS bytes, any(repl) AS replicated FROM (
          SELECT displayName() AS node, database, table, partition_id, count() AS c, sum(rows) AS r, sum(bytes_on_disk) AS b, 0 AS repl
          FROM ${S("parts")} WHERE active GROUP BY node, database, table, partition_id) GROUP BY node, database, table`),
      sql(`SELECT displayName() AS node, hostName() AS host, tcpPort() AS port FROM ${S("one")} ORDER BY node`),
      sql(`SELECT toUInt64OrZero(value) AS v FROM system.merge_tree_settings WHERE name = 'parts_to_delay_insert'`).catch(() => []),
      sqlSafe(`SELECT displayName() AS node, database, table, partition_id, name, reason, bytes_on_disk AS bytes, toString(modification_time) AS modified, disk FROM ${S("detached_parts")} ORDER BY modification_time DESC LIMIT 500`),
    ]);
    const repl = new Set((await sqlSafe(`SELECT DISTINCT database, table FROM system.replicas`)).map((r) => `${r.database}.${r.table}`));
    d.forEach((x) => (x.replicated = repl.has(`${x.database}.${x.table}`)));
    data = d; nodes = n.sort((a, b) => a.node.localeCompare(b.node, undefined, { numeric: true })); limit = lim[0]?.v || 1000;
    draw();
    renderTable($("#pt-detached"), [
      { key: "node", label: "Node" },
      { key: "table", label: "Table", sort: (r) => `${r.database}.${r.table}`, html: (r) => `${esc(r.database)}.<b>${esc(r.table)}</b>` },
      { key: "name", label: "Part", html: (r) => `<span class="mono small">${esc(r.name)}</span>` },
      { key: "reason", label: "Reason", html: (r) => `<span class="pill ${["broken", "unexpected", "noquorum", "covered-by-broken"].some((x) => r.reason.startsWith(x)) ? "red" : r.reason ? "yellow" : ""}">${esc(r.reason || "detached by user")}</span>` },
      { key: "bytes", label: "Size", num: true, html: (r) => fmtBytes(r.bytes) },
      { key: "modified", label: "Modified" },
    ], det, { sortKey: "modified", sortDir: -1, empty: "No detached parts 👍" });
    updated("#pt-updated");
  };
  $("#pt-filter").oninput = draw;
  $("#pt-system").onchange = draw;
  $("#pt-problems").onchange = draw;
  $("#pt-refresh").onclick = load;
  await load();
  startAutoRefresh("parts", load);
}

async function partitionsOn(tbl, node) {
  const [db, t] = tbl.split(/\.(.*)/s);
  const ps = await sql(`SELECT partition, count() AS parts, sum(rows) AS rows, sum(bytes_on_disk) AS bytes, max(level) AS level, toString(max(modification_time)) AS modified
    FROM ${S("parts")} WHERE active AND database = ${lit(db)} AND table = ${lit(t)} AND displayName() = ${lit(node)} GROUP BY partition ORDER BY parts DESC, partition DESC LIMIT 500`);
  modal({ title: `${tbl} on ${node}`, wide: true, body: `<table class="feat"><thead><tr><th>Partition</th><th class="num">Parts</th><th class="num">Rows</th><th class="num">Size</th><th class="num">Max level</th><th>Last write</th></tr></thead><tbody>${ps.map((p) => `<tr>
    <td class="mono">${esc(p.partition)}</td><td class="num ${p.parts >= 150 ? "age-warn" : ""}">${fmtNum(p.parts)}</td><td class="num">${fmtNum(p.rows)}</td><td class="num">${fmtBytes(p.bytes)}</td><td class="num">${p.level}</td><td class="small">${esc(p.modified)}</td></tr>`).join("")}</tbody></table>
    <p class="muted small">Many small parts in one partition usually mean too-frequent small inserts. Level is how many times a part has been merged.</p>`,
    buttons: [{ label: "Table details", onClick: () => tableInfo(db, t) }, { label: "Close" }] });
}

// ---------------------------------------------------------------- replication

async function renderReplication(el) {
  el.innerHTML = pageHead("Replication", `<button id="rp-refresh">↻ Refresh</button>`) + `
    <div class="kpi-row" id="rp-cards"></div>
    <div class="toolbar"><input type="search" id="rp-filter" placeholder="Filter by table or node…"><label class="check"><input type="checkbox" data-pref="replication.problems" id="rp-problems"> only replicas with problems</label></div>
    <div id="rp-table"></div>
    <h2 style="margin-top:22px">Replication queue</h2><div id="rp-queue"></div>
    <div class="two-col" style="margin-top:22px">
      <div><h2>Keeper connections</h2><div id="rp-keeper"></div></div>
      <div><h2>Distributed send queues</h2><div id="rp-dist"></div></div>
    </div>`;
  let reps = [];
  const problem = (r) => r.is_readonly || r.is_session_expired || r.absolute_delay > 300 || r.queue_size > 100 || r.active_replicas < r.total_replicas || r.last_queue_update_exception || r.zookeeper_exception;
  const draw = () => {
    const f = $("#rp-filter").value.trim().toLowerCase(), only = $("#rp-problems").checked;
    const vis = reps.filter((r) => (!only || problem(r)) && (!f || `${r.database}.${r.table} ${r.node}`.toLowerCase().includes(f)));
    renderTable($("#rp-table"), [
      { key: "table", label: "Table", sort: (r) => `${r.database}.${r.table}`, html: (r) => `<span class="muted">${esc(r.database)}.</span><b>${esc(r.table)}</b>` },
      { key: "node", label: "Node", html: (r) => `${esc(r.node)}<div class="sub">${esc(r.replica_name)}</div>` },
      { key: "state", label: "State", sort: (r) => (r.is_readonly ? 0 : r.is_session_expired ? 1 : 2), html: (r) => r.is_readonly ? `<span class="pill red">read-only</span>` : r.is_session_expired ? `<span class="pill red">session expired</span>` : `<span class="pill green">ok</span>${r.is_leader ? ' <span class="badge">leader</span>' : ""}` },
      { key: "active_replicas", label: "Active replicas", num: true, html: (r) => `<span class="${r.active_replicas < r.total_replicas ? "age-crit" : ""}">${r.active_replicas}/${r.total_replicas}</span>` },
      { key: "absolute_delay", label: "Delay", num: true, html: (r) => `<span class="${r.absolute_delay > 3600 ? "age-crit" : r.absolute_delay > 300 ? "age-warn" : ""}">${fmtSec(r.absolute_delay)}</span>` },
      { key: "queue_size", label: "Queue", num: true, title: "inserts / merges / mutations waiting", html: (r) => `${fmtNum(r.queue_size)}<div class="sub">${r.inserts_in_queue} ins · ${r.merges_in_queue} mrg · ${r.part_mutations_in_queue} mut</div>` },
      { key: "lag", label: "Log lag", num: true, title: "log_max_index - log_pointer: entries not yet pulled from Keeper", sort: (r) => r.log_max_index - r.log_pointer, html: (r) => fmtNum(Math.max(0, r.log_max_index - r.log_pointer)) },
      { key: "err", label: "Last error", nosort: true, html: (r) => `<span class="trunc small" style="display:inline-block;max-width:280px;color:var(--red)" title="${esc(r.zookeeper_exception || r.last_queue_update_exception)}">${esc(r.zookeeper_exception || r.last_queue_update_exception || "")}</span>` },
      { key: "_a", label: "", nosort: true, cls: "actions", html: (r) => `<button class="sm" data-restart="${esc(r.database)}\u001f${esc(r.table)}" ${canOperate() ? "" : "disabled"} title="SYSTEM RESTART REPLICA">Restart</button>` },
    ], vis, { sortKey: "absolute_delay", sortDir: -1, empty: reps.length ? "No replicas match" : "No replicated tables on this cluster" });
    $$("[data-restart]").forEach((b) => (b.onclick = async () => {
      const [db, t] = b.dataset.restart.split("\u001f");
      const stmt = `SYSTEM RESTART REPLICA${onCluster()} ${fq(db, t)}`;
      if (await confirmSQL("Restart replica", `<p>Re-initialises the Keeper session and queue of <b>${esc(db)}.${esc(t)}</b>${state.topo?.cluster ? " on every node" : ""}. The usual fix for a read-only replica.</p>`, stmt, "Restart", false)) {
        if (await exec(stmt, "Restart sent")) load();
      }
    }));
  };
  const load = async () => {
    const [r, q, k, dq] = await Promise.all([
      sql(`SELECT displayName() AS node, database, table, replica_name, is_leader, is_readonly, is_session_expired, absolute_delay, queue_size, inserts_in_queue,
        merges_in_queue, part_mutations_in_queue, log_max_index, log_pointer, active_replicas, total_replicas, last_queue_update_exception, zookeeper_exception, lost_part_count
        FROM ${S("replicas")}`),
      sql(`SELECT displayName() AS node, database, table, type, toString(create_time) AS created, dateDiff('second', create_time, now()) AS age, new_part_name, num_tries,
        is_currently_executing AS running, last_exception, postpone_reason, source_replica FROM ${S("replication_queue")} ORDER BY create_time LIMIT 500`),
      sqlSafe(`SELECT displayName() AS node, name, host, port, toString(connected_time) AS connected, session_uptime_elapsed_seconds AS uptime, is_expired, availability_zone FROM ${S("zookeeper_connection")}`),
      sqlSafe(`SELECT displayName() AS node, database, table, is_blocked, error_count, data_files, data_compressed_bytes AS bytes, broken_data_files AS broken, last_exception FROM ${S("distribution_queue")}`),
    ]);
    reps = r;
    const ro = r.filter((x) => x.is_readonly).length, maxDelay = Math.max(0, ...r.map((x) => x.absolute_delay)), queued = r.reduce((a, x) => a + x.queue_size, 0);
    const failing = q.filter((x) => x.last_exception).length;
    $("#rp-cards").innerHTML = `
      <div class="card"><div class="label">Replicated tables</div><div class="value">${fmtNum(new Set(r.map((x) => x.database + "." + x.table)).size)}</div><div class="sub">${fmtNum(r.length)} replicas</div></div>
      <div class="card ${ro ? "red" : ""}"><div class="label">Read-only</div><div class="value">${ro}</div><div class="sub">replicas refusing inserts</div></div>
      <div class="card ${maxDelay > 300 ? "yellow" : ""}"><div class="label">Max delay</div><div class="value">${fmtSec(maxDelay)}</div><div class="sub">absolute_delay</div></div>
      <div class="card"><div class="label">Queued</div><div class="value">${fmtNum(queued)}</div><div class="sub">entries in replication queues</div></div>
      <div class="card ${failing ? "yellow" : ""}"><div class="label">Failing entries</div><div class="value">${failing}</div><div class="sub">with last_exception</div></div>
      <div class="card"><div class="label">Keeper</div><div class="value">${k.length ? (k.every((x) => !x.is_expired) ? "connected" : "expired") : "–"}</div><div class="sub">${k.length ? esc([...new Set(k.map((x) => x.host + ":" + x.port))].join(", ")) : "system.zookeeper_connection empty"}</div></div>`;
    draw();
    renderTable($("#rp-queue"), [
      { key: "node", label: "Node" },
      { key: "table", label: "Table", sort: (x) => `${x.database}.${x.table}`, html: (x) => `${esc(x.database)}.<b>${esc(x.table)}</b>` },
      { key: "type", label: "Type", html: (x) => `<span class="mono small">${esc(x.type)}</span>${x.running ? ' <span class="badge">running</span>' : ""}` },
      { key: "new_part_name", label: "Part", html: (x) => `<span class="mono small">${esc(x.new_part_name)}</span>` },
      { key: "age", label: "Age", num: true, html: (x) => `<span class="${x.age > 3600 ? "age-crit" : x.age > 300 ? "age-warn" : ""}">${fmtSec(x.age)}</span>` },
      { key: "num_tries", label: "Tries", num: true },
      { key: "why", label: "Exception / postponed because", nosort: true, html: (x) => `<span class="trunc small" style="display:inline-block;max-width:420px;${x.last_exception ? "color:var(--red)" : ""}" title="${esc(x.last_exception || x.postpone_reason)}">${esc(x.last_exception || x.postpone_reason || "")}</span>` },
    ], q, { sortKey: "age", sortDir: -1, empty: "Replication queues are empty 👍" });
    renderTable($("#rp-keeper"), [
      { key: "node", label: "Node" }, { key: "host", label: "Keeper", html: (x) => `<span class="mono small">${esc(x.host)}:${esc(x.port)}</span>` },
      { key: "uptime", label: "Session", num: true, html: (x) => (x.is_expired ? `<span class="pill red">expired</span>` : fmtSec(x.uptime)) },
    ], k, { sortKey: "node", empty: "No Keeper / ZooKeeper configured" });
    renderTable($("#rp-dist"), [
      { key: "table", label: "Distributed table", sort: (x) => `${x.database}.${x.table}`, html: (x) => `${esc(x.database)}.<b>${esc(x.table)}</b><div class="sub">${esc(x.node)}</div>` },
      { key: "data_files", label: "Files", num: true, html: (x) => `${fmtNum(x.data_files)}<div class="sub">${fmtBytes(x.bytes)}</div>` },
      { key: "error_count", label: "Errors", num: true, html: (x) => (x.error_count ? `<span class="age-crit" title="${esc(x.last_exception)}">${fmtNum(x.error_count)}</span>` : "0") },
    ], dq.filter((x) => x.data_files || x.error_count || x.broken), { sortKey: "data_files", sortDir: -1, empty: "Nothing waiting to be sent" });
  };
  $("#rp-filter").oninput = draw;
  $("#rp-problems").onchange = draw;
  $("#rp-refresh").onclick = load;
  await load();
}

// ---------------------------------------------------------------- running queries (top-like)

const queriesUI = persisted("queries", {
  collapsed: new Set(), open: new Set(), mode: "tree", interval: null, paused: false,
  hideSelf: true, filter: "", kind: "", user: "", sort: { key: "elapsed", dir: -1 },
}, ["mode", "interval", "hideSelf", "sort"]);

async function renderQueries(el) {
  const ui = queriesUI;
  if (ui.interval === null) ui.interval = state.config.queries_refresh_seconds || 5;
  const intervals = [0, 1, 2, 5, 10, 30, 60];
  if (!intervals.includes(ui.interval)) intervals.push(ui.interval), intervals.sort((a, b) => a - b);
  el.innerHTML = pageHead("Running queries", `
      <span class="muted small" id="q-updated"></span>
      <label class="check">every <select id="q-interval">${intervals.map((s) => `<option value="${s}" ${s === ui.interval ? "selected" : ""}>${s ? s + "s" : "off"}</option>`).join("")}</select></label>
      <button id="q-pause">${ui.paused ? "▶ Resume" : "❚❚ Pause"}</button>
      <button id="q-refresh">↻ Now</button>`) + `
    <div class="top-head" id="q-summary"></div>
    <div class="refresh-bar"><i id="q-progress"></i></div>
    <div class="tasks-layout">
      <div>
        <div class="toolbar">
          <div class="seg"><button data-mode="tree">Tree</button><button data-mode="flat">Flat</button></div>
          <select id="q-kind" title="Query kind"></select>
          <select id="q-user" title="User"></select>
          <input type="search" id="q-filter" placeholder="Text in SQL, node, user or query_id (glob: *events*)" value="${esc(ui.filter)}">
          <label class="check" title="The console's own statements are always shown"><input type="checkbox" id="q-hideself" ${ui.hideSelf ? "checked" : ""}> hide system.* reads</label>
          <button class="sm" id="q-clear">Clear</button>
          <span class="spacer"></span>
          <button class="sm" id="q-expand">Expand all</button><button class="sm" id="q-collapse">Collapse all</button>
        </div>
        <div id="q-table"></div>
      </div>
      <div class="panel" style="padding:12px"><h2>By kind</h2><div id="q-kinds"></div><h2 style="margin-top:14px">By node</h2><div id="q-nodes"></div></div>
    </div>`;

  let data = null, nextAt = 0, inflight = false;
  const all = () => { const out = []; const walk = (qs) => qs.forEach((q) => { out.push(q); walk(q.children || []); }); walk(data?.roots || []); return out; };
  const kindOf = (q) => q.query_kind || (String(q.query).trim().split(/\s+/)[0] || "Unknown").replace(/^\w/, (c) => c.toUpperCase());
  const userOf = (q) => q.initial_user || q.user;
  const isSysRead = (q) => /^\s*SELECT\b[\s\S]*\bsystem\.\w+/i.test(q.query) && !/\bFROM\s+(?!system\.)\w+\.\w+/i.test(q.query.replace(/system\.\w+/g, ""));

  const matches = (q) => {
    if (ui.hideSelf && isSysRead(q) && !q.query_id.startsWith("clickview-console-")) return false;
    if (ui.kind && kindOf(q) !== ui.kind) return false;
    if (ui.user && userOf(q) !== ui.user) return false;
    if (!ui.filter) return true;
    if (ui.filter.includes("*")) return globRe(ui.filter).test(q.query.replace(/\s+/g, " "));
    const f = ui.filter.toLowerCase();
    return [q.query, q.node, q.user, q.initial_user, q.query_id, q.initial_query_id].some((v) => (v || "").toLowerCase().includes(f));
  };
  const drawFilters = () => {
    const a = all(), kc = {}, uc = {};
    a.forEach((q) => { kc[kindOf(q)] = (kc[kindOf(q)] || 0) + 1; uc[userOf(q)] = (uc[userOf(q)] || 0) + 1; });
    if (ui.kind && !(ui.kind in kc)) kc[ui.kind] = 0;
    if (ui.user && !(ui.user in uc)) uc[ui.user] = 0;
    $("#q-kind").innerHTML = `<option value="">All kinds (${a.length})</option>` + Object.keys(kc).sort().map((k) => `<option ${k === ui.kind ? "selected" : ""} value="${esc(k)}">${esc(k)} (${kc[k]})</option>`).join("");
    $("#q-user").innerHTML = `<option value="">All users</option>` + Object.keys(uc).sort().map((k) => `<option ${k === ui.user ? "selected" : ""} value="${esc(k)}">${esc(k)} (${uc[k]})</option>`).join("");
    $("#q-clear").disabled = !ui.kind && !ui.user && !ui.filter;
  };
  const prune = (qs) => qs.map((q) => {
    const kids = prune(q.children || []);
    if (matches(q) || kids.length) return { ...q, children: kids, _match: matches(q) };
    return null;
  }).filter(Boolean);
  const ageCls = (s) => (s > 600 ? "age-crit" : s > 60 ? "age-warn" : "");

  const row = (q, depth) => {
    const kids = q.children || [];
    const has = kids.length > 0, collapsed = ui.collapsed.has(q.query_id + q.node);
    const indent = ui.mode === "tree" ? `<span class="indent" style="width:${depth * 18}px"></span>` : "";
    const toggle = ui.mode === "tree" ? `<span class="toggle" data-toggle="${esc(q.query_id + q.node)}">${has ? (collapsed ? "▸" : "▾") : "·"}</span>` : "";
    const frac = q.total_rows_approx ? q.read_rows / q.total_rows_approx : null;
    const id = q.query_id + "\u001f" + q.node;
    let html = `<tr class="task-row ${q.is_cancelled ? "cancelled" : ""}" data-row="${esc(id)}" style="${ui.mode === "tree" && q._match === false ? "opacity:.55" : ""}">
      <td class="tree-cell">${indent}${toggle}<span class="badge">${esc(kindOf(q))}</span>
        <span class="task-action" title="${esc(q.query)}">${esc(oneLine(q.query, 90))}</span>
        ${has ? `<span class="badge" title="sub-queries on shards">${kids.length}</span>` : ""}
        ${q.parent_missing ? `<span class="badge warn" title="started by ${esc(q.initial_query_id)} on a node clickview cannot see">orphan</span>` : ""}
        ${q.is_cancelled ? `<span class="badge warn">killing</span>` : ""}${q.query_id.startsWith("clickview-console-") ? `<span class="badge">console</span>` : ""}</td>
      <td class="nowrap">${esc(q.node)}</td>
      <td class="nowrap small">${esc(userOf(q))}</td>
      <td class="num nowrap ${ageCls(q.elapsed)}">${fmtSec(q.elapsed)}</td>
      <td style="min-width:130px">${frac !== null ? progress(frac, `${fmtQty(q.read_rows)} / ${fmtQty(q.total_rows_approx)}`) : `<span class="small">${fmtQty(q.read_rows)} rows</span>`}<div class="sub">${fmtBytes(q.read_bytes)} read${q.written_rows ? ` · ${fmtQty(q.written_rows)} written` : ""}</div></td>
      <td class="num nowrap">${fmtBytes(q.memory_usage)}<div class="sub">peak ${fmtBytes(q.peak_memory_usage)}</div></td>
      <td class="num small">${q.threads}</td>
      <td class="actions">${q.is_initial_query || q.parent_missing ? `<button class="danger sm" data-kill="${esc(id)}" ${canOperate() && !q.is_cancelled ? "" : "disabled"}>Kill</button>` : ""}</td>
    </tr>`;
    if (ui.open.has(id)) {
      const settings = Object.entries(q.settings || {});
      html += `<tr class="detail"><td colspan="8"><dl class="kv small">
        <dt>query_id</dt><dd class="mono">${esc(q.query_id)}</dd>
        ${q.is_initial_query ? "" : `<dt>initial_query_id</dt><dd class="mono">${esc(q.initial_query_id)}</dd>`}
        <dt>User</dt><dd>${esc(q.user)}${q.initial_user && q.initial_user !== q.user ? ` (initial user ${esc(q.initial_user)})` : ""} from <span class="mono">${esc(q.address)}</span></dd>
        <dt>Client</dt><dd>${esc(q.client_name || q.http_user_agent || "–")}</dd>
        <dt>Database</dt><dd>${esc(q.current_database)}</dd>
        ${settings.length ? `<dt>Settings</dt><dd>${settings.map(([k, v]) => `<span class="chip">${esc(k)}=${esc(v)}</span>`).join(" ")}</dd>` : ""}
        <dt>SQL</dt><dd>${sqlHTML(q.query)}</dd>
      </dl><div style="margin-top:8px"><button class="sm" data-explain="${esc(id)}">EXPLAIN</button> <button class="sm" data-console="${esc(id)}">Open in console</button></div></td></tr>`;
    }
    if (ui.mode === "tree" && has && !collapsed) kids.forEach((k) => (html += row(k, depth + 1)));
    return html;
  };

  const find = (id) => { const [qid, node] = id.split("\u001f"); return all().find((q) => q.query_id === qid && q.node === node); };

  const drawTable = () => {
    if (!data) return;
    let list;
    if (ui.mode === "tree") list = prune(data.roots);
    else {
      list = all().filter(matches).map((q) => ({ ...q, children: [] }));
      const k = ui.sort.key, d = ui.sort.dir;
      const v = { elapsed: (q) => q.elapsed, query: (q) => q.query, node: (q) => q.node, user: userOf, memory: (q) => q.memory_usage, read: (q) => q.read_rows }[k];
      list.sort((a, b) => (v(a) > v(b) ? d : v(a) < v(b) ? -d : 0));
    }
    const th = (key, label, cls = "") => {
      if (ui.mode !== "flat") return `<th class="${cls}">${label}</th>`;
      const arrow = ui.sort.key === key ? `<span class="arrow">${ui.sort.dir > 0 ? "▲" : "▼"}</span>` : "";
      return `<th class="sortable ${cls}" data-qsort="${key}">${label}${arrow}</th>`;
    };
    $("#q-table").innerHTML = `<div class="table-wrap"><table><thead><tr>
        ${th("query", ui.mode === "tree" ? "Query → sub-queries on shards" : "Query")}${th("node", "Node")}${th("user", "User")}${th("elapsed", "Elapsed", "num")}
        ${th("read", "Read")}${th("memory", "Memory", "num")}<th class="num">Thr</th><th></th></tr></thead>
      <tbody>${list.length ? list.map((q) => row(q, 0)).join("") : `<tr><td colspan="8" class="empty">${all().length ? "No queries match the current filters" : "Nothing running right now 💤"}</td></tr>`}</tbody></table></div>`;
    $$("[data-qsort]").forEach((t) => (t.onclick = () => {
      const k = t.dataset.qsort;
      ui.sort = { key: k, dir: ui.sort.key === k ? -ui.sort.dir : ["elapsed", "memory", "read"].includes(k) ? -1 : 1 };
      drawTable();
    }));
    $$("[data-toggle]").forEach((s) => (s.onclick = (e) => { e.stopPropagation(); const id = s.dataset.toggle; ui.collapsed.has(id) ? ui.collapsed.delete(id) : ui.collapsed.add(id); drawTable(); }));
    $$("[data-row]").forEach((tr) => (tr.onclick = (e) => {
      if (e.target.closest("button")) return;
      const id = tr.dataset.row;
      ui.open.has(id) ? ui.open.delete(id) : ui.open.add(id);
      drawTable();
    }));
    $$("[data-kill]").forEach((b) => (b.onclick = (e) => { e.stopPropagation(); killQuery(find(b.dataset.kill)); }));
    $$("[data-console]").forEach((b) => (b.onclick = () => openInConsole(find(b.dataset.console)?.query || "")));
    $$("[data-explain]").forEach((b) => (b.onclick = async () => {
      const q = find(b.dataset.explain);
      try {
        const r = await sqlRaw(`EXPLAIN indexes = 1 ${q.query}`);
        modal({ title: "EXPLAIN indexes = 1", wide: true, body: `<pre class="text">${esc((r.data?.data || []).map((x) => x.explain).join("\n"))}</pre>`, buttons: [{ label: "Close" }] });
      } catch (err) { toast(err.message, true); }
    }));
    $$("[data-mode]").forEach((b) => b.classList.toggle("on", b.dataset.mode === ui.mode));
  };

  const drawSummary = () => {
    const s = data.summary;
    const longest = all().find((q) => q.query_id === s.longest_id);
    $("#q-summary").innerHTML = `
      <div class="card"><div class="label">Running</div><div class="value">${fmtNum(s.roots)}</div><div class="sub">${fmtNum(s.total)} incl. sub-queries on shards</div></div>
      <div class="card"><div class="label">Longest</div><div class="value ${ageCls(s.longest_seconds)}">${fmtSec(s.longest_seconds)}</div><div class="sub mono trunc" title="${esc(longest?.query)}">${esc(oneLine(longest?.query || "–", 60))}</div></div>
      <div class="card"><div class="label">Memory</div><div class="value">${fmtBytes(s.memory_bytes)}</div><div class="sub">used by running queries</div></div>
      <div class="card"><div class="label">Rows read</div><div class="value">${fmtQty(s.read_rows)}</div><div class="sub">so far, all running queries</div></div>
      <div class="card"><div class="label">Being killed</div><div class="value">${fmtNum(s.cancelled)}</div><div class="sub">is_cancelled = 1</div></div>`;
    $("#q-kinds").innerHTML = `<table class="actions-table"><thead><tr><th>Kind</th><th class="num">#</th><th class="num">Longest</th><th class="num">Memory</th></tr></thead><tbody>
      ${(s.by_kind || []).map((k) => `<tr style="cursor:pointer" data-kf="${esc(k.kind)}"><td class="small">${esc(k.kind)}</td><td class="num">${k.count}</td><td class="num small ${ageCls(k.max_seconds)}">${fmtSec(k.max_seconds)}</td><td class="num small">${fmtBytes(k.memory_bytes)}</td></tr>`).join("") || `<tr><td colspan="4" class="muted small">none</td></tr>`}
      </tbody></table>`;
    const nodes = Object.entries(s.by_node || {}).sort((a, b) => b[1] - a[1]);
    $("#q-nodes").innerHTML = `<table class="actions-table"><tbody>${nodes.map(([n, c]) => `<tr><td class="small">${esc(n)}</td><td class="num">${c}</td></tr>`).join("") || `<tr><td class="muted small">none</td></tr>`}</tbody></table><p class="muted small">Click a kind to filter by it.</p>`;
    $$("[data-kf]").forEach((tr) => (tr.onclick = () => { ui.kind = tr.dataset.kf; drawFilters(); drawTable(); }));
    $("#q-updated").textContent = `updated ${fmtClock(data.fetched_at)} (${data.took_ms} ms)`;
  };

  const load = async () => {
    if (inflight) return;
    inflight = true;
    try {
      const r = await raw("GET", api("queries"));
      if (!r.ok) throw new ApiError(r.status, r.data);
      data = r.data;
      drawSummary(); drawFilters(); drawTable();
    } catch (e) {
      toast("Queries: " + e.message, true);
    } finally {
      inflight = false;
      nextAt = Date.now() + ui.interval * 1000;
    }
  };

  async function killQuery(q) {
    if (!q) return;
    const ok = await confirmDialog("Kill query", `<p>Kill this ${esc(kindOf(q))} by <b>${esc(userOf(q))}</b> on <b>${esc(q.node)}</b>, running for ${fmtSec(q.elapsed)}?</p>
      ${q.children?.length ? `<p>Its <b>${q.children.length}</b> sub-queries on the shards stop with it.</p>` : ""}
      <div class="panel">${sqlHTML(q.query.slice(0, 3000))}</div><p class="muted small">Sends <code>KILL QUERY WHERE query_id = '${esc(q.query_id)}' ASYNC</code>. An INSERT that is killed may leave part of its data written.</p>`, "Kill query");
    if (!ok) return;
    const r = await raw("POST", api("queries/kill"), { query_id: q.query_id });
    if (!r.ok) toast("Kill failed: " + new ApiError(r.status, r.data).message, true);
    else if (r.data?.on_cluster) toast("Not on the connected node: KILL sent to every node (ON CLUSTER)");
    else if (!r.data?.killed?.length) toast("Query already finished", false);
    else toast(`Kill sent (${r.data.killed.map((k) => k.kill_status).join(", ")})`);
    load();
  }

  $("#q-interval").onchange = (e) => { ui.interval = Number(e.target.value); nextAt = Date.now() + ui.interval * 1000; };
  $("#q-pause").onclick = (e) => { ui.paused = !ui.paused; e.target.textContent = ui.paused ? "▶ Resume" : "❚❚ Pause"; nextAt = Date.now() + ui.interval * 1000; };
  $("#q-refresh").onclick = load;
  $("#q-filter").oninput = (e) => { ui.filter = e.target.value.trim(); $("#q-clear").disabled = !ui.kind && !ui.user && !ui.filter; drawTable(); };
  $("#q-hideself").onchange = (e) => { ui.hideSelf = e.target.checked; drawTable(); };
  $("#q-kind").onchange = (e) => { ui.kind = e.target.value; drawFilters(); drawTable(); };
  $("#q-user").onchange = (e) => { ui.user = e.target.value; drawFilters(); drawTable(); };
  $("#q-clear").onclick = () => { ui.kind = ""; ui.user = ""; ui.filter = ""; $("#q-filter").value = ""; drawFilters(); drawTable(); };
  $$("[data-mode]").forEach((b) => (b.onclick = () => { ui.mode = b.dataset.mode; drawTable(); }));
  $("#q-expand").onclick = () => { ui.collapsed.clear(); drawTable(); };
  $("#q-collapse").onclick = () => { all().forEach((q) => q.children?.length && ui.collapsed.add(q.query_id + q.node)); drawTable(); };

  await load();
  every(200, () => {
    const bar = $("#q-progress");
    if (!bar) return;
    if (!ui.interval || ui.paused) { bar.style.width = "0"; return; }
    const left = Math.max(0, nextAt - Date.now());
    bar.style.width = `${100 - (100 * left) / (ui.interval * 1000)}%`;
    if (left === 0) load();
  });
}

// ---------------------------------------------------------------- merges & mutations

async function renderMerges(el) {
  el.innerHTML = pageHead("Merges & mutations", `<span class="muted small" id="mg-updated"></span>${refreshControl("merges")}<button id="mg-refresh">↻ Refresh</button>`) + `
    <div class="kpi-row" id="mg-cards"></div>
    <h2>Running merges</h2><div id="mg-merges"></div>
    <div class="page-head" style="margin:22px 0 10px"><h2 style="margin:0">Mutations</h2><span class="spacer"></span>
      <label class="check"><input type="checkbox" data-pref="merges.done" id="mg-done"> include finished (last 7 days)</label></div>
    <div id="mg-mutations"></div>
    <p class="muted small">A mutation (<code>ALTER TABLE … UPDATE/DELETE</code>, <code>MATERIALIZE</code>…) rewrites every part it touches, in the background, on every replica.
      One with a <b>fail reason</b> retries forever: fix the cause (often a type error in the expression) or kill it. Killing stops parts not yet rewritten; finished parts stay changed.</p>`;
  const load = async () => {
    const done = $("#mg-done").checked;
    const [m, mu] = await Promise.all([
      sql(`SELECT displayName() AS node, database, table, elapsed, progress, num_parts, result_part_name, total_size_bytes_compressed AS size, rows_read, rows_written,
        memory_usage, is_mutation, merge_type, merge_algorithm, partition_id FROM ${S("merges")} ORDER BY elapsed DESC`),
      sql(`SELECT database, table, mutation_id, any(command) AS command, toString(min(create_time)) AS created, dateDiff('second', min(create_time), now()) AS age,
        sum(parts_to_do) AS parts_to_do, min(is_done) AS done, max(is_killed) AS killed, uniqExact(displayName()) AS nodes, countIf(is_done) AS nodes_done,
        anyIf(latest_fail_reason, latest_fail_reason != '') AS fail, anyIf(latest_failed_part, latest_fail_reason != '') AS failed_part, toString(maxIf(latest_fail_time, latest_fail_reason != '')) AS fail_time
        FROM ${S("mutations")} WHERE ${done ? "create_time > now() - INTERVAL 7 DAY" : "NOT is_done"} GROUP BY database, table, mutation_id ORDER BY done, created DESC LIMIT 500`),
    ]);
    const pending = mu.filter((x) => !x.done);
    $("#mg-cards").innerHTML = `
      <div class="card"><div class="label">Merges</div><div class="value">${fmtNum(m.filter((x) => !x.is_mutation).length)}</div><div class="sub">${fmtBytes(m.reduce((a, x) => a + x.size, 0))} being merged</div></div>
      <div class="card"><div class="label">Part mutations</div><div class="value">${fmtNum(m.filter((x) => x.is_mutation).length)}</div><div class="sub">parts being rewritten now</div></div>
      <div class="card"><div class="label">Longest merge</div><div class="value">${fmtSec(m[0]?.elapsed || 0)}</div><div class="sub">${m[0] ? esc(m[0].database + "." + m[0].table) : "–"}</div></div>
      <div class="card ${pending.some((x) => x.fail) ? "red" : ""}"><div class="label">Mutations pending</div><div class="value">${fmtNum(pending.length)}</div><div class="sub">${pending.filter((x) => x.fail).length} failing · ${fmtNum(pending.reduce((a, x) => a + x.parts_to_do, 0))} parts to do</div></div>`;
    renderTable($("#mg-merges"), [
      { key: "table", label: "Table", sort: (x) => `${x.database}.${x.table}`, html: (x) => `<span class="muted">${esc(x.database)}.</span><b>${esc(x.table)}</b><div class="sub mono">${esc(x.result_part_name)}</div>` },
      { key: "node", label: "Node" },
      { key: "progress", label: "Progress", num: true, html: (x) => progress(x.progress) },
      { key: "elapsed", label: "Elapsed", num: true, html: (x) => `<span class="${x.elapsed > 3600 ? "age-warn" : ""}">${fmtSec(x.elapsed)}</span>` },
      { key: "eta", label: "ETA", num: true, sort: (x) => (x.progress > 0 ? x.elapsed / x.progress - x.elapsed : 1e12), html: (x) => (x.progress > 0.02 ? fmtSec(x.elapsed / x.progress - x.elapsed) : "–") },
      { key: "num_parts", label: "Parts", num: true },
      { key: "size", label: "Size", num: true, html: (x) => fmtBytes(x.size) },
      { key: "rows_read", label: "Rows read / written", num: true, html: (x) => `${fmtQty(x.rows_read)} / ${fmtQty(x.rows_written)}` },
      { key: "memory_usage", label: "Memory", num: true, html: (x) => fmtBytes(x.memory_usage) },
      { key: "type", label: "Type", sort: (x) => x.is_mutation, html: (x) => `<span class="badge">${x.is_mutation ? "mutation" : esc(x.merge_type || "merge")}</span> <span class="small muted">${esc(x.merge_algorithm)}</span>` },
    ], m, { sortKey: "elapsed", sortDir: -1, empty: "No merges running right now" });
    renderTable($("#mg-mutations"), [
      { key: "table", label: "Table", sort: (x) => `${x.database}.${x.table}`, html: (x) => `<span class="muted">${esc(x.database)}.</span><b>${esc(x.table)}</b><div class="sub mono">${esc(x.mutation_id)}</div>` },
      { key: "command", label: "Command", html: (x) => `<span class="mono small trunc" style="display:inline-block;max-width:380px" title="${esc(x.command)}">${esc(x.command)}</span>` },
      { key: "state", label: "State", sort: (x) => (x.fail ? 0 : x.done ? 2 : 1), html: (x) => x.done ? `<span class="pill green">done</span>` : x.killed ? `<span class="pill yellow">killing</span>` : x.fail ? `<span class="pill red">failing</span>` : `<span class="pill">running</span>` },
      { key: "age", label: "Age", num: true, html: (x) => `<span class="${!x.done && x.age > 3600 ? "age-warn" : ""}" title="created ${esc(x.created)}">${fmtSec(x.age)}</span>` },
      { key: "parts_to_do", label: "Parts to do", num: true, html: (x) => `${fmtNum(x.parts_to_do)}<div class="sub">${x.nodes_done}/${x.nodes} nodes done</div>` },
      { key: "fail", label: "Fail reason", nosort: true, html: (x) => (x.fail ? `<span class="small trunc" style="display:inline-block;max-width:360px;color:var(--red)" title="${esc(x.fail)}">${esc(x.fail)}</span><div class="sub mono">${esc(x.failed_part)} · ${esc(x.fail_time)}</div>` : "") },
      { key: "_a", label: "", nosort: true, cls: "actions", html: (x) => (x.done ? "" : `<button class="danger sm" data-kmut="${esc(x.database)}\u001f${esc(x.table)}\u001f${esc(x.mutation_id)}" ${canOperate() && !x.killed ? "" : "disabled"}>Kill</button>`) },
    ], mu, { sortKey: "state", sortDir: 1, empty: done ? "No mutations in the last 7 days" : "No unfinished mutations 👍" });
    $$("[data-kmut]").forEach((b) => (b.onclick = async () => {
      const [database, table, mutation_id] = b.dataset.kmut.split("\u001f");
      const x = mu.find((y) => y.mutation_id === mutation_id && y.table === table && y.database === database);
      if (!(await confirmDialog("Kill mutation", `<p>Stop mutation <code>${esc(mutation_id)}</code> on <b>${esc(database)}.${esc(table)}</b>? ${fmtNum(x.parts_to_do)} parts are still to do; parts already rewritten keep the change.</p>
        <div class="panel">${sqlHTML(x.command)}</div>`, "Kill mutation"))) return;
      const r = await raw("POST", api("mutations/kill"), { database, table, mutation_id });
      if (!r.ok) toast("Kill failed: " + new ApiError(r.status, r.data).message, true);
      else toast(r.data?.killed?.length ? "Mutation kill sent" : r.data?.on_cluster ? "KILL MUTATION sent to every node (ON CLUSTER)" : "Mutation already finished");
      load();
    }));
    updated("#mg-updated");
  };
  $("#mg-done").onchange = load;
  $("#mg-refresh").onclick = load;
  await load();
  startAutoRefresh("merges", load);
}

// ---------------------------------------------------------------- query log

const qlogUI = persisted("querylog", { range: "1h", status: "", minMs: "", user: "", text: "", table: "", view: "recent" });
const RANGES = { "15m": "15 MINUTE", "1h": "1 HOUR", "6h": "6 HOUR", "24h": "24 HOUR", "7d": "7 DAY" };

async function renderQueryLog(el, query) {
  const ui = qlogUI;
  if (query.get("table")) ui.table = query.get("table");
  if (["recent", "top", "errors"].includes(query.get("view"))) ui.view = query.get("view");
  el.innerHTML = pageHead("Query log", `<div class="seg"><button data-view="recent">Recent queries</button><button data-view="top">Top patterns</button><button data-view="errors">Errors</button></div>`) + `
    <div class="toolbar">
      <select id="ql-range">${Object.keys(RANGES).map((r) => `<option ${r === ui.range ? "selected" : ""}>${r}</option>`).join("")}</select>
      <select id="ql-status"><option value="">finished and failed</option><option value="ok" ${ui.status === "ok" ? "selected" : ""}>finished only</option><option value="err" ${ui.status === "err" ? "selected" : ""}>failed only</option></select>
      <input type="search" id="ql-text" placeholder="SQL contains…" value="${esc(ui.text)}" style="flex:1;min-width:200px">
      <input type="search" id="ql-table" placeholder="table (db.t)" value="${esc(ui.table)}" style="width:170px">
      <input type="search" id="ql-user" placeholder="user" value="${esc(ui.user)}" style="width:110px">
      <label class="check">≥ <input type="number" id="ql-min" value="${esc(ui.minMs)}" placeholder="0" style="width:80px"> ms</label>
      <button class="primary" id="ql-go">Search</button>
    </div>
    <div id="ql-meta" class="muted small" style="margin-bottom:8px"></div>
    <div id="ql-results"></div>
    <p class="muted small">From <code>system.query_log</code> on every node (initial queries only; clickview's own page queries are left out). Each node keeps its own log, for as long as its <code>query_log</code> TTL allows.</p>`;
  const where = () => {
    const w = [`event_date >= toDate(now() - INTERVAL ${RANGES[ui.range]})`, `event_time > now() - INTERVAL ${RANGES[ui.range]}`, `type != 'QueryStart'`, `is_initial_query`,
      `NOT startsWith(query_id, 'clickview-ui-')`, `NOT startsWith(query_id, 'clickview-poll-')`];
    if (ui.status === "ok" || ui.view === "top" && ui.status === "ok") w.push(`type = 'QueryFinish'`);
    if (ui.status === "err" || ui.view === "errors") w.push(`type != 'QueryFinish'`);
    if (ui.text) w.push(`positionCaseInsensitive(query, ${lit(ui.text)}) > 0`);
    if (ui.user) w.push(`user = ${lit(ui.user)}`);
    if (ui.minMs) w.push(`query_duration_ms >= ${Number(ui.minMs) || 0}`);
    if (ui.table) w.push(`arrayExists(t -> positionCaseInsensitive(t, ${lit(ui.table)}) > 0, tables)`);
    return w.join(" AND ");
  };
  const run = async () => {
    Object.assign(ui, { range: $("#ql-range").value, status: $("#ql-status").value, text: $("#ql-text").value.trim(), table: $("#ql-table").value.trim(), user: $("#ql-user").value.trim(), minMs: $("#ql-min").value });
    $$("[data-view]").forEach((b) => b.classList.toggle("on", b.dataset.view === ui.view));
    $("#ql-results").innerHTML = `<div class="loading">Searching…</div>`;
    try {
      if (ui.view === "top") {
        const t0 = performance.now();
        const rows = await sql(`SELECT normalized_query_hash AS h, any(normalizeQuery(substring(query, 1, 4000))) AS pattern, count() AS n, countIf(type != 'QueryFinish') AS errors,
          sum(query_duration_ms) AS total_ms, avg(query_duration_ms) AS avg_ms, quantile(0.95)(query_duration_ms) AS p95, sum(read_rows) AS read_rows, sum(read_bytes) AS read_bytes,
          max(memory_usage) AS max_mem, groupUniqArray(3)(user) AS users, any(query_kind) AS kind FROM ${S("query_log")} WHERE ${where()} GROUP BY h ORDER BY total_ms DESC LIMIT 200`);
        $("#ql-meta").textContent = `${rows.length} query patterns (normalizeQuery: literals replaced by ?) · ${fmtDurMs(performance.now() - t0)}`;
        const totalMs = rows.reduce((a, r) => a + r.total_ms, 0);
        renderTable($("#ql-results"), [
          { key: "pattern", label: "Pattern", html: (r) => `<span class="badge">${esc(r.kind)}</span> <a href="#" class="mono small" data-pat="${esc(r.h)}">${esc(oneLine(r.pattern, 140))}</a>` },
          { key: "n", label: "Count", num: true, html: (r) => fmtNum(r.n) + (r.errors ? `<div class="sub" style="color:var(--red)">${fmtNum(r.errors)} failed</div>` : "") },
          { key: "total_ms", label: "Total time", num: true, html: (r) => `${fmtDurMs(r.total_ms)}<div class="sub">${pct(r.total_ms, totalMs).toFixed(1)}% of all</div>` },
          { key: "avg_ms", label: "Avg", num: true, html: (r) => fmtDurMs(r.avg_ms) },
          { key: "p95", label: "p95", num: true, html: (r) => fmtDurMs(r.p95) },
          { key: "read_bytes", label: "Read", num: true, html: (r) => `${fmtBytes(r.read_bytes)}<div class="sub">${fmtQty(r.read_rows)} rows</div>` },
          { key: "max_mem", label: "Max memory", num: true, html: (r) => fmtBytes(r.max_mem) },
          { key: "users", label: "Users", nosort: true, html: (r) => `<span class="small">${r.users.map(esc).join(", ")}</span>` },
        ], rows, { sortKey: "total_ms", sortDir: -1, empty: "No queries in this window", onRender: () => $$("[data-pat]").forEach((a) => (a.onclick = (e) => {
          e.preventDefault(); const r = rows.find((x) => String(x.h) === a.dataset.pat); openInConsole(r.pattern);
        })) });
        return;
      }
      const rr = await sqlRaw(`SELECT displayName() AS node, toString(event_time) AS t, type, query_kind AS kind, user, query_duration_ms AS ms, read_rows, read_bytes, result_rows,
        written_rows, memory_usage AS mem, exception_code AS code, exception, substring(query, 1, 8000) AS query, query_id, tables, client_name, http_user_agent,
        ProfileEvents AS events, Settings AS settings
        FROM ${S("query_log")} WHERE ${where()} ORDER BY event_time DESC LIMIT 500`);
      const rows = rr.data?.data || [];
      $("#ql-meta").textContent = `${rows.length === 500 ? "newest 500" : rows.length} queries · scanned ${fmtQty(rr.data?.statistics?.rows_read)} log rows in ${fmtDurMs((rr.data?.statistics?.elapsed || 0) * 1000)}`;
      renderTable($("#ql-results"), [
        { key: "t", label: "Time", html: (r) => `<span class="nowrap small">${esc(r.t)}</span>` },
        { key: "node", label: "Node", html: (r) => `<span class="small">${esc(r.node)}</span>` },
        { key: "user", label: "User", html: (r) => `<span class="small">${esc(r.user)}</span>` },
        { key: "query", label: "Query", html: (r) => `${r.type !== "QueryFinish" ? `<span class="pill red" title="${esc(r.exception)}">error ${r.code}</span> ` : ""}<a href="#" class="mono small" data-ql="${esc(r.query_id)}">${esc(oneLine(r.query, 120))}</a>` },
        { key: "ms", label: "Duration", num: true, html: (r) => `<span class="${r.ms > 10000 ? "age-crit" : r.ms > 1000 ? "age-warn" : ""}">${fmtDurMs(r.ms)}</span>` },
        { key: "read_rows", label: "Read", num: true, html: (r) => `${fmtQty(r.read_rows)}<div class="sub">${fmtBytes(r.read_bytes)}</div>` },
        { key: "result_rows", label: "Result", num: true, html: (r) => fmtQty(r.result_rows || r.written_rows) },
        { key: "mem", label: "Memory", num: true, html: (r) => fmtBytes(r.mem) },
      ], rows, { sortKey: "t", sortDir: -1, empty: "No queries match", onRender: () => $$("[data-ql]").forEach((a) => (a.onclick = (e) => {
        e.preventDefault(); logDetail(rows.find((x) => x.query_id === a.dataset.ql));
      })) });
    } catch (e) { $("#ql-results").innerHTML = `<div class="err-box">${esc(e.message)}</div>`; }
  };
  $$("[data-view]").forEach((b) => (b.onclick = () => { ui.view = b.dataset.view; run(); }));
  $("#ql-go").onclick = run;
  ["#ql-text", "#ql-table", "#ql-user", "#ql-min"].forEach((s) => ($(s).onkeydown = (e) => { if (e.key === "Enter") run(); }));
  ["#ql-range", "#ql-status"].forEach((s) => ($(s).onchange = run));
  await run();
}

function logDetail(r) {
  if (!r) return;
  const ev = Object.entries(r.events || {}).sort((a, b) => b[1] - a[1]);
  const key = ["SelectedRows", "SelectedBytes", "SelectedParts", "SelectedRanges", "SelectedMarks", "OSReadBytes", "NetworkSendBytes", "RealTimeMicroseconds", "UserTimeMicroseconds", "DiskReadElapsedMicroseconds"];
  const picked = key.filter((k) => r.events?.[k] !== undefined).map((k) => [k, r.events[k]]);
  modal({ title: `${r.kind || "Query"} · ${r.t}`, wide: true, body: `
    <dl class="kv small">
      <dt>query_id</dt><dd class="mono">${esc(r.query_id)}</dd><dt>Node / user</dt><dd>${esc(r.node)} · ${esc(r.user)} · ${esc(r.client_name || r.http_user_agent || "")}</dd>
      <dt>Duration</dt><dd>${fmtDurMs(r.ms)} · read ${fmtNum(r.read_rows)} rows (${fmtBytes(r.read_bytes)}) · memory ${fmtBytes(r.mem)}</dd>
      <dt>Tables</dt><dd>${chips(r.tables)}</dd>
      ${Object.keys(r.settings || {}).length ? `<dt>Settings</dt><dd>${Object.entries(r.settings).map(([k, v]) => `<span class="chip">${esc(k)}=${esc(v)}</span>`).join(" ")}</dd>` : ""}
    </dl>
    ${r.exception ? `<div class="err-box" style="margin-top:12px">${esc(r.exception)}</div>` : ""}
    <h4>SQL</h4><div class="panel">${sqlHTML(r.query)}</div>
    ${picked.length ? `<h4>Key profile events</h4><table class="feat"><tbody>${picked.map(([k, v]) => `<tr><td class="mono small">${esc(k)}</td><td class="num">${/Bytes/.test(k) ? fmtBytes(v) : /Microseconds/.test(k) ? fmtDurMs(v / 1000) : fmtNum(v)}</td></tr>`).join("")}</tbody></table>` : ""}
    ${ev.length ? `<details style="margin-top:10px"><summary>All ${ev.length} profile events</summary><pre class="json">${jsonHTML(Object.fromEntries(ev))}</pre></details>` : ""}`,
    buttons: [{ label: "Open in console", onClick: () => openInConsole(r.query) }, { label: "Close" }] });
}

// ---------------------------------------------------------------- SQL console

const EXAMPLES = [
  ["Biggest tables", "SELECT database, table, formatReadableSize(sum(bytes_on_disk)) AS size, sum(rows) AS rows, count() AS parts\nFROM system.parts\nWHERE active\nGROUP BY database, table\nORDER BY sum(bytes_on_disk) DESC\nLIMIT 20"],
  ["Slowest queries (1h)", "SELECT event_time, query_duration_ms, read_rows, formatReadableSize(memory_usage) AS mem, user, query\nFROM system.query_log\nWHERE type = 'QueryFinish' AND event_time > now() - INTERVAL 1 HOUR\nORDER BY query_duration_ms DESC\nLIMIT 20"],
  ["Recent errors", "SELECT event_time, exception_code, exception, query\nFROM system.query_log\nWHERE type IN ('ExceptionBeforeStart', 'ExceptionWhileProcessing')\nORDER BY event_time DESC\nLIMIT 20"],
  ["Server errors by code", "SELECT name, code, value AS count, last_error_time, last_error_message\nFROM system.errors\nORDER BY last_error_time DESC\nLIMIT 30"],
  ["Column sizes of a table", "SELECT name, type, formatReadableSize(data_compressed_bytes) AS stored,\n  round(data_uncompressed_bytes / nullIf(data_compressed_bytes, 0), 1) AS ratio\nFROM system.columns\nWHERE database = 'default' AND table = 'my_table'\nORDER BY data_compressed_bytes DESC"],
  ["Parts per partition (worst)", "SELECT database, table, partition_id, count() AS parts\nFROM system.parts\nWHERE active\nGROUP BY database, table, partition_id\nORDER BY parts DESC\nLIMIT 20"],
  ["Every node: version & uptime", "SELECT hostName(), displayName(), version(), formatReadableTimeDelta(uptime())\nFROM clusterAllReplicas('{cluster}', system.one)"],
  ["Pretty text output", "SELECT metric, value, description\nFROM system.metrics\nWHERE value != 0\nFORMAT PrettyCompactMonoBlock"],
  ["EXPLAIN with indexes", "EXPLAIN indexes = 1\nSELECT count()\nFROM system.query_log\nWHERE event_date = today()"],
];

function loadHistory() { try { return JSON.parse(localStorage.getItem("clickview.history") || "[]"); } catch (_) { return []; } }
function saveHistory(h) { try { localStorage.setItem("clickview.history", JSON.stringify(h.slice(0, 40))); } catch (_) { /* ignore */ } }

// Console tabs: each tab keeps its own SQL (saved in localStorage) and its
// last result (kept in memory for this page load).
const TABS_KEY = "clickview.consoleTabs";
const MAX_TABS = 20;
const tabResults = new Map(); // tab id -> { status, ms, data, headers, view }
let tabSeq = 0;
const newTab = (n, s = "SELECT version(), uptime(), currentUser()") => ({ id: `t${Date.now().toString(36)}${(tabSeq++).toString(36)}`, name: `Query ${n}`, sql: s });
function loadTabs() {
  try {
    const t = JSON.parse(localStorage.getItem(TABS_KEY) || "null");
    if (t && Array.isArray(t.tabs) && t.tabs.length) {
      if (!t.tabs.some((x) => x.id === t.active)) t.active = t.tabs[0].id;
      return t;
    }
  } catch (_) { /* fall through */ }
  const first = newTab(1);
  return { active: first.id, next: 2, tabs: [first] };
}
function saveTabs(t) { try { localStorage.setItem(TABS_KEY, JSON.stringify(t)); } catch (_) { /* ignore */ } }

// openInConsole opens the SQL in a new console tab.
function openInConsole(text) {
  sessionStorage.setItem("clickview.pendingSQL", text);
  $("#modal").hidden = true;
  if (state.page === "console") route(); else go("console");
}

async function renderConsole(el) {
  const maxRows = state.config.console_max_rows;
  el.innerHTML = pageHead("SQL console", `<select id="c-ex" style="max-width:280px"><option value="">Examples…</option>${EXAMPLES.map((e, i) => `<option value="${i}">${esc(e[0])}</option>`).join("")}</select>`) + `
    <div class="tabs" id="c-tabs" role="tablist"></div>
    <textarea id="c-sql" class="sql-editor" rows="10" spellcheck="false" placeholder="SELECT …"></textarea>
    <div class="toolbar" style="margin-top:8px">
      <button class="primary" id="c-run">▶ Run ⌘↵</button>
      <button class="danger" id="c-kill" hidden>■ Kill</button>
      <button id="c-explain" title="EXPLAIN indexes = 1">Explain</button>
      <button id="c-format" title="formatQuery()">Format SQL</button>
      <div class="seg"><button data-view="table">Table</button><button data-view="json">JSON</button></div>
      <span class="spacer"></span>
      <span class="muted small">Results stop at ${fmtNum(maxRows)} rows. One statement at a time.</span>
    </div>
    <div class="result-meta" id="c-meta"></div>
    <div id="c-out"></div>
    <div class="history"><div class="muted small" style="cursor:default">History (click to load into this tab)</div><div id="c-hist"></div></div>
    <p class="muted small">Double-click a tab to rename it. Tabs are saved with your preferences. <code>{cluster}</code> is replaced by the remote cluster name (${esc(state.topo?.cluster || "none")}).</p>
    ${state.cluster?.read_only ? `<p class="muted small">This cluster is read-only: only SELECT, SHOW, DESCRIBE, EXPLAIN and EXISTS are allowed.</p>`
      : role() !== "admin" ? `<p class="muted small">Your role (${esc(role())}) allows read statements${role() === "operator" ? " plus KILL QUERY / MUTATION, SYSTEM FLUSH LOGS, SYSTEM DROP … CACHE, SYSTEM SYNC / RESTART REPLICA, SYSTEM START … and CHECK TABLE" : ""}.</p>` : ""}`;

  const T = loadTabs();
  T.next = T.next || T.tabs.length + 1;
  const pending = sessionStorage.getItem("clickview.pendingSQL");
  if (pending !== null) {
    sessionStorage.removeItem("clickview.pendingSQL");
    if (T.tabs.length >= MAX_TABS) T.tabs.shift();
    const t = newTab(T.next++, pending);
    T.tabs.push(t); T.active = t.id;
  }
  const cur = () => T.tabs.find((x) => x.id === T.active);
  let running = null; // { id, queryId }

  const drawResult = () => {
    const r = tabResults.get(T.active);
    $$("[data-view]").forEach((b) => b.classList.toggle("on", b.dataset.view === (r?.view || "table")));
    if (!r) { $("#c-meta").innerHTML = ""; $("#c-out").innerHTML = ""; return; }
    if (r.error) {
      $("#c-meta").innerHTML = `<span class="pill red">${esc(r.status)}</span><span>${fmtDurMs(r.ms)}</span>`;
      $("#c-out").innerHTML = `<div class="err-box">${esc(r.error)}</div>`;
      return;
    }
    const d = r.data;
    const summary = r.summary || {};
    const isJSON = d && typeof d === "object" && Array.isArray(d.meta);
    const rows = isJSON ? d.data : null;
    const truncated = isJSON && rows.length >= maxRows;
    $("#c-meta").innerHTML = `<span class="pill green">OK</span>
      ${isJSON ? `<span><b>${fmtNum(rows.length)}</b> row${rows.length === 1 ? "" : "s"}${d.rows_before_limit_at_least ? ` of ≥ ${fmtNum(d.rows_before_limit_at_least)}` : ""}</span>` : ""}
      <span>${fmtDurMs((d?.statistics?.elapsed ?? r.ms / 1000) * 1000)} on the server · ${fmtDurMs(r.ms)} total</span>
      ${d?.statistics ? `<span>read ${fmtQty(d.statistics.rows_read)} rows / ${fmtBytes(d.statistics.bytes_read)}</span>` : summary.read_rows ? `<span>read ${fmtQty(summary.read_rows)} rows</span>` : ""}
      ${summary.written_rows && summary.written_rows !== "0" ? `<span>wrote ${fmtQty(summary.written_rows)} rows</span>` : ""}
      <span>by ${esc(r.server || "?")}</span>
      ${truncated ? `<span class="pill yellow">cut at ${fmtNum(maxRows)} rows (console.max_rows)</span>` : ""}
      ${isJSON ? `<button class="sm" id="c-csv">⤓ CSV</button>` : ""}`;
    if (!isJSON) { $("#c-out").innerHTML = d === null || d === "" ? `<div class="muted">Done. No result set.</div>` : `<pre class="text">${esc(typeof d === "string" ? d : JSON.stringify(d, null, 2))}</pre>`; return; }
    if ((r.view || "table") === "json") { $("#c-out").innerHTML = `<pre class="json">${jsonHTML(d)}</pre>`; }
    else {
      const cols = d.meta.map((m, i) => ({ key: "c" + i, name: m.name, label: `${esc(m.name)}<div class="sub" style="font-weight:400">${esc(m.type)}</div>`, num: /Int|Float|Decimal/.test(m.type) && !/Array|Map|Tuple/.test(m.type),
        sort: (row) => { const v = row[m.name]; return typeof v === "string" && /Int|Float|Decimal/.test(m.type) ? Number(v) : v; },
        html: (row) => { const v = row[m.name]; return v === null ? `<span class="muted">NULL</span>` : esc(typeof v === "object" ? JSON.stringify(v) : v); } }));
      const box = $("#c-out");
      box._sort = box._sort && cols.some((c) => c.key === box._sort.key) ? box._sort : { key: "_none", dir: 1 };
      renderTable(box, cols.map((c) => ({ ...c, title: c.name })), rows, { tableCls: "result-table", empty: "0 rows", limit: 2000, sortKey: "_none" });
    }
    const csv = $("#c-csv");
    if (csv) csv.onclick = () => {
      const q = (v) => `"${String(v === null ? "" : typeof v === "object" ? JSON.stringify(v) : v).replace(/"/g, '""')}"`;
      const lines = [d.meta.map((m) => q(m.name)).join(",")].concat(rows.map((row) => d.meta.map((m) => q(row[m.name])).join(",")));
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([lines.join("\n")], { type: "text/csv" }));
      a.download = `${cur().name.replace(/[^\w.-]+/g, "_")}.csv`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    };
  };
  const drawTabs = () => {
    $("#c-tabs").innerHTML = T.tabs.map((t) => `
      <div class="tab ${t.id === T.active ? "active" : ""}" data-tab="${t.id}" role="tab" aria-selected="${t.id === T.active}" title="${esc(oneLine(t.sql, 200))}">
        <span class="tab-name">${esc(t.name)}</span>
        <button class="tab-close" data-tclose="${t.id}" title="Close tab" aria-label="Close ${esc(t.name)}">×</button>
      </div>`).join("") + `<button class="tab-add" id="c-add" title="New tab" ${T.tabs.length >= MAX_TABS ? "disabled" : ""}>+</button>`;
    $$("[data-tab]").forEach((d) => {
      d.onclick = (e) => { if (d.dataset.tab !== T.active && !e.target.closest("[data-tclose]")) select(d.dataset.tab); };
      d.ondblclick = () => rename(d);
    });
    $$("[data-tclose]").forEach((b) => (b.onclick = (e) => { e.stopPropagation(); closeTab(b.dataset.tclose); }));
    $("#c-add").onclick = () => add();
  };
  const select = (id) => { T.active = id; saveTabs(T); drawTabs(); $("#c-sql").value = cur().sql; drawResult(); };
  const add = (text) => {
    if (T.tabs.length >= MAX_TABS) return;
    const t = newTab(T.next++, text ?? "");
    T.tabs.push(t);
    select(t.id);
    $("#c-sql").focus();
  };
  const closeTab = (id) => {
    const i = T.tabs.findIndex((x) => x.id === id);
    if (i < 0) return;
    tabResults.delete(id);
    T.tabs.splice(i, 1);
    if (!T.tabs.length) { T.tabs.push(newTab(1)); T.next = 2; }
    if (T.active === id || !cur()) T.active = T.tabs[Math.min(i, T.tabs.length - 1)].id;
    select(T.active);
  };
  const rename = (d) => {
    const t = T.tabs.find((x) => x.id === d.dataset.tab);
    const span = $(".tab-name", d);
    if (!t || !span) return;
    const inp = document.createElement("input");
    inp.className = "tab-rename"; inp.value = t.name; inp.maxLength = 40;
    span.replaceWith(inp); inp.focus(); inp.select();
    let done = false;
    const finish = (keep) => { if (done) return; done = true; if (keep && inp.value.trim()) t.name = inp.value.trim(); saveTabs(T); drawTabs(); };
    inp.onkeydown = (e) => { if (e.key === "Enter") finish(true); if (e.key === "Escape") finish(false); e.stopPropagation(); };
    inp.onblur = () => finish(true);
  };
  $("#c-sql").addEventListener("input", () => { cur().sql = $("#c-sql").value; saveTabs(T); });

  const drawHist = () => {
    $("#c-hist").innerHTML = loadHistory().map((h, i) => `<div data-h="${i}">${esc(oneLine(h, 200))}</div>`).join("") || `<div class="muted small">empty</div>`;
    $$("[data-h]").forEach((d) => (d.onclick = () => { $("#c-sql").value = loadHistory()[d.dataset.h]; cur().sql = $("#c-sql").value; saveTabs(T); }));
  };
  const statement = () => {
    const ta = $("#c-sql");
    // Run the selection when there is one, else the whole editor.
    const sel = ta.value.slice(ta.selectionStart, ta.selectionEnd).trim();
    return (sel || ta.value).trim().replace(/\{cluster\}/g, state.topo?.cluster || "default");
  };
  const send = async (text) => {
    const id = T.active;
    if (!text) return;
    const queryId = `clickview-console-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    running = { id, queryId };
    $("#c-run").disabled = true; $("#c-kill").hidden = !canOperate();
    $("#c-meta").innerHTML = `<span class="muted">Running…</span>`;
    const r = await raw("POST", api("query"), { sql: text, console: true, query_id: queryId }).catch((e) => ({ ok: false, status: 0, data: { error: e.message }, ms: 0, headers: new Headers() }));
    running = null;
    $("#c-run").disabled = false; $("#c-kill").hidden = true;
    if (!T.tabs.some((x) => x.id === id)) return; // tab closed meanwhile
    let summary = {};
    try { summary = JSON.parse(r.headers.get("X-Clickview-Summary") || "{}"); } catch (_) { /* ignore */ }
    tabResults.set(id, r.ok ? { status: r.status, ms: r.ms, data: r.data, server: r.headers.get("X-Clickview-Server"), summary, view: tabResults.get(id)?.view }
      : { status: r.status, ms: r.ms, error: new ApiError(r.status, r.data).message });
    if (T.active === id) { $("#c-out")._sort = null; drawResult(); }
    const h = loadHistory().filter((x) => x !== text);
    h.unshift(text);
    saveHistory(h);
    drawHist();
  };
  $("#c-run").onclick = () => send(statement());
  $("#c-explain").onclick = () => { const s = statement(); if (s) send(/^\s*EXPLAIN\b/i.test(s) ? s : "EXPLAIN indexes = 1\n" + s); };
  $("#c-format").onclick = async () => {
    try { const [r] = await sql(`SELECT formatQuery(${lit($("#c-sql").value)}) AS q`); $("#c-sql").value = r.q; cur().sql = r.q; saveTabs(T); }
    catch (e) { toast(e.message, true); }
  };
  $("#c-kill").onclick = async () => {
    if (!running) return;
    const r = await raw("POST", api("queries/kill"), { query_id: running.queryId });
    toast(r.ok ? "Kill sent" : "Kill failed: " + new ApiError(r.status, r.data).message, !r.ok);
  };
  $$("[data-view]").forEach((b) => (b.onclick = () => { const r = tabResults.get(T.active); if (r) { r.view = b.dataset.view; drawResult(); } }));
  $("#c-ex").onchange = (e) => { const x = EXAMPLES[e.target.value]; if (x) { add(x[1]); cur().name = x[0].slice(0, 40); saveTabs(T); drawTabs(); } e.target.value = ""; };
  $("#c-sql").onkeydown = (e) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); send(statement()); }
    if (e.key === "Tab" && !e.shiftKey) { e.preventDefault(); document.execCommand("insertText", false, "  "); }
  };

  saveTabs(T);
  drawTabs(); $("#c-sql").value = cur().sql; drawHist(); drawResult();
  // Run a read-only statement on first view so the tab isn't empty; never replay writes.
  if (!tabResults.get(T.active) && /^\s*(SELECT|SHOW|DESCRIBE|EXPLAIN|WITH)\b/i.test(cur().sql) && pending === null) await send(statement());
}

// ---------------------------------------------------------------- backups

async function renderBackups(el) {
  el.innerHTML = pageHead("Backups", `<button id="bk-refresh">↻ Refresh</button><button class="primary" id="bk-create" ${canWrite() ? "" : "disabled"}>+ New backup</button>`) + `
    <div class="kpi-row" id="bk-cards"></div><div id="bk-table"></div>
    <p class="muted small">From <code>system.backups</code> on every node: BACKUP and RESTORE statements since each server started (ClickHouse keeps no history across restarts).
      Destinations must be allowed in the server config (<code>&lt;backups&gt;&lt;allowed_disk&gt;</code> or <code>allowed_path</code>), or be S3/Azure URLs.</p>`;
  let rows = [], disks = [];
  const load = async () => {
    [rows, disks] = await Promise.all([
      sql(`SELECT displayName() AS node, id, name, status, error, toString(start_time) AS started, toString(end_time) AS ended, dateDiff('second', start_time, if(end_time > start_time, end_time, now())) AS secs,
        num_files, total_size, uncompressed_size, compressed_size, base_backup_name, query_id FROM ${S("backups")} ORDER BY start_time DESC LIMIT 500`),
      sqlSafe(`SELECT name, path, type FROM system.disks ORDER BY name`),
    ]);
    const st = (s) => (/FAILED|CANCELLED/.test(s) ? "red" : /CREATED|RESTORED/.test(s) ? "green" : "yellow");
    $("#bk-cards").innerHTML = `
      <div class="card"><div class="label">Backups</div><div class="value">${fmtNum(rows.filter((r) => /BACKUP|CREATED|CREATING/.test(r.status) && !/RESTOR/.test(r.status)).length)}</div><div class="sub">since last restart</div></div>
      <div class="card"><div class="label">Restores</div><div class="value">${fmtNum(rows.filter((r) => /RESTOR/.test(r.status)).length)}</div><div class="sub"></div></div>
      <div class="card ${rows.some((r) => /FAILED/.test(r.status)) ? "red" : ""}"><div class="label">Failed</div><div class="value">${fmtNum(rows.filter((r) => /FAILED/.test(r.status)).length)}</div><div class="sub"></div></div>
      <div class="card"><div class="label">In progress</div><div class="value">${fmtNum(rows.filter((r) => /ING$/.test(r.status)).length)}</div><div class="sub"></div></div>`;
    renderTable($("#bk-table"), [
      { key: "name", label: "Destination", html: (r) => `<span class="mono small">${esc(r.name)}</span>${r.base_backup_name ? `<div class="sub">incremental on ${esc(r.base_backup_name)}</div>` : ""}` },
      { key: "status", label: "Status", html: (r) => `<span class="pill ${st(r.status)}" title="${esc(r.error)}">${esc(r.status)}</span>` },
      { key: "node", label: "Node" },
      { key: "started", label: "Started", html: (r) => `<span class="nowrap small">${esc(r.started)}</span>` },
      { key: "secs", label: "Duration", num: true, html: (r) => fmtSec(r.secs) },
      { key: "num_files", label: "Files", num: true, html: (r) => fmtNum(r.num_files) },
      { key: "compressed_size", label: "Size", num: true, html: (r) => `${fmtBytes(r.compressed_size || r.total_size)}<div class="sub">${fmtBytes(r.uncompressed_size)} raw</div>` },
      { key: "error", label: "Error", nosort: true, html: (r) => `<span class="small trunc" style="display:inline-block;max-width:300px;color:var(--red)" title="${esc(r.error)}">${esc(r.error)}</span>` },
      { key: "_a", label: "", nosort: true, cls: "actions", html: (r) => (/CREATED/.test(r.status) ? `<button class="sm" data-restore="${esc(r.id)}" ${canWrite() ? "" : "disabled"}>Restore…</button>` : "") },
    ], rows, { sortKey: "started", sortDir: -1, empty: "No backups or restores since the servers started" });
    $$("[data-restore]").forEach((b) => (b.onclick = () => {
      const r = rows.find((x) => x.id === b.dataset.restore);
      sqlForm("Restore backup", `<p>Edit what to restore. <code>AS</code> restores under another name; a table that already exists must be dropped first, or add <code>SETTINGS allow_non_empty_tables = 1</code>.</p>`,
        `RESTORE DATABASE my_db AS my_db_restored${onCluster()}\nFROM ${r.name}\nASYNC`, "Restore", load);
    }));
  };
  $("#bk-create").onclick = () => {
    const disk = disks.find((d) => /backup/i.test(d.name)) || disks[0];
    const file = `clickview-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.zip`;
    sqlForm("New backup", `<p>Edit the statement: <code>TABLE db.t</code>, <code>DATABASE db</code> or <code>ALL EXCEPT DATABASE system</code>.
      Disks on this node: ${disks.map((d) => `<code>${esc(d.name)}</code>`).join(", ") || "none"}.</p>`,
      `BACKUP DATABASE my_db${onCluster()}\nTO Disk('${disk?.name || "backups"}', '${file}')\nASYNC`, "Start backup", load);
  };
  $("#bk-refresh").onclick = load;
  await load();
}

// sqlForm shows an editable statement and runs it.
async function sqlForm(title, intro, statement, label, after) {
  await modal({ title, wide: true, body: `${intro}<textarea id="sf-sql" class="sql-editor" rows="6" spellcheck="false">${esc(statement)}</textarea>`,
    buttons: [{ label: "Cancel" }, { label, cls: "primary", onClick: async () => {
      if (!(await exec($("#sf-sql").value, `${label}: sent`))) return false;
      after?.();
    } }] });
}

// ---------------------------------------------------------------- settings

const settingsUI = persisted("settings", { source: "server", filter: "", changed: true });

async function renderSettings(el) {
  const ui = settingsUI;
  el.innerHTML = pageHead("Settings", `<div class="seg"><button data-src="server">Server</button><button data-src="query">Query / profile</button><button data-src="merge_tree">MergeTree</button></div>`) + `
    <div class="kpi-row" id="st-cards"></div>
    <div class="toolbar">
      <input type="search" id="st-filter" style="flex:1" placeholder="Filter by name, value or description, e.g. memory or parts_to" value="${esc(ui.filter)}">
      <label class="check"><input type="checkbox" id="st-changed" ${ui.changed ? "checked" : ""}> only changed from default</label>
    </div>
    <div id="st-table"></div>
    <p class="muted small" id="st-note"></p>`;
  const notes = {
    server: "system.server_settings on the connected node: values from config.xml and its overrides. Changing them means editing the config; “live” ones are picked up without a restart.",
    query: "system.settings for clickview's ClickHouse user: its settings profile plus server defaults. These apply to every query clickview sends (a query's SETTINGS clause overrides them).",
    merge_tree: "system.merge_tree_settings: defaults for every MergeTree table (<merge_tree> in config.xml). A table can override any of them in its CREATE TABLE … SETTINGS.",
  };
  let rows = [];
  const load = async () => {
    $$("[data-src]").forEach((b) => b.classList.toggle("on", b.dataset.src === ui.source));
    $("#st-note").textContent = notes[ui.source];
    $("#st-table").innerHTML = `<div class="loading">Loading…</div>`;
    const q = {
      server: `SELECT name, value, default, changed, description, type, changeable_without_restart AS live FROM system.server_settings`,
      query: `SELECT name, value, default, changed, description, type, readonly FROM system.settings`,
      merge_tree: `SELECT name, value, default, changed, description, type, readonly FROM system.merge_tree_settings`,
    }[ui.source];
    rows = await sql(q).catch(() => sql(q.replace("default,", "'' AS default,")));
    const changed = rows.filter((r) => r.changed).length;
    $("#st-cards").innerHTML = `<div class="card"><div class="label">Settings</div><div class="value">${fmtNum(rows.length)}</div><div class="sub">${esc(ui.source.replace("_", ""))}</div></div>
      <div class="card ${changed ? "yellow" : ""}"><div class="label">Changed</div><div class="value">${fmtNum(changed)}</div><div class="sub">differ from the built-in default</div></div>`;
    draw();
  };
  const draw = () => {
    const f = ui.filter.toLowerCase();
    const list = rows.filter((r) => (!ui.changed || r.changed) && (!f || [r.name, r.value, r.description].some((v) => String(v).toLowerCase().includes(f))));
    renderTable($("#st-table"), [
      { key: "name", label: "Setting", html: (r) => `<span class="mono small"><b>${esc(r.name)}</b></span>${r.changed ? ' <span class="badge warn">changed</span>' : ""}${r.live === "Yes" || r.live === 1 ? ' <span class="badge" title="changeable_without_restart">live</span>' : ""}` },
      { key: "value", label: "Value", html: (r) => `<span class="mono small">${esc(r.value)}</span>${r.changed && r.default !== "" ? `<div class="sub">default <span class="mono">${esc(r.default)}</span></div>` : ""}` },
      { key: "type", label: "Type", html: (r) => `<span class="small muted">${esc(r.type)}</span>` },
      { key: "description", label: "Description", nosort: true, html: (r) => `<span class="small">${esc(String(r.description).split("\n")[0].slice(0, 260))}</span>` },
    ], list, { sortKey: "name", empty: rows.length ? (ui.changed ? "Nothing changed from the defaults (untick “only changed”)" : "No settings match") : "No settings", limit: 1500 });
  };
  $$("[data-src]").forEach((b) => (b.onclick = () => { ui.source = b.dataset.src; load(); }));
  $("#st-filter").oninput = (e) => { ui.filter = e.target.value.trim(); draw(); };
  $("#st-changed").onchange = (e) => { ui.changed = e.target.checked; draw(); };
  await load();
}

// ---------------------------------------------------------------- TTL
//
// How ClickHouse applies a TTL, which the page explains with a diagram:
//
//   INSERT ──▶ new part: ttl_info = [min, max] expiry of its rows
//                │  (rows already expired are dropped at insert time)
//                ▼
//   background TTL merge, at most every merge_with_ttl_timeout (4 h)
//                ├─ ttl_only_drop_parts = 0: rewrite the part without expired rows
//                └─ ttl_only_drop_parts = 1: drop the part only once ALL rows expired
//
// So data past its TTL can stay on disk for a while: that is what "past TTL,
// still on disk" measures, from system.parts.delete_ttl_info_min/max.

const UNIT_SECS = { second: 1, minute: 60, hour: 3600, day: 86400, week: 604800, month: 2592000, quarter: 7776000, year: 31536000 };

// splitTop splits on `sep` outside parentheses and quotes.
function splitTop(s, sep = ",") {
  const out = [];
  let depth = 0, q = null, cur = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { cur += c; if (c === "\\") { cur += s[++i] || ""; } else if (c === q) q = null; continue; }
    if (c === "'" || c === "`" || c === '"') { q = c; cur += c; continue; }
    if (c === "(" || c === "[") depth++;
    if (c === ")" || c === "]") depth--;
    if (c === sep && depth === 0) { out.push(cur.trim()); cur = ""; continue; }
    cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

// intervalOf finds "toIntervalDay(30)" or "INTERVAL 30 DAY" in an expression.
function intervalOf(expr) {
  let secs = 0, parts = [];
  for (const m of expr.matchAll(/toInterval(Second|Minute|Hour|Day|Week|Month|Quarter|Year)\((\d+)\)|INTERVAL\s+(\d+)\s+(SECOND|MINUTE|HOUR|DAY|WEEK|MONTH|QUARTER|YEAR)S?/gi)) {
    const unit = (m[1] || m[4]).toLowerCase(), n = Number(m[2] || m[3]);
    secs += n * UNIT_SECS[unit];
    parts.push(`${n} ${unit}${n === 1 ? "" : "s"}`);
  }
  return secs ? { secs, text: parts.join(" + ") } : null;
}

// parseTTL turns the TTL clause of engine_full into rules:
//   "ts + toIntervalDay(2) RECOMPRESS CODEC(ZSTD(9)), ts + toIntervalDay(5)"
//   -> [{action: "recompress", target: "CODEC(ZSTD(9))", interval: 2 days}, {action: "delete", interval: 5 days}]
function parseTTL(clause) {
  if (!clause) return [];
  return splitTop(clause).map((text) => {
    const r = { text, action: "delete", target: "", where: "", expr: text };
    let m;
    const cut = (re) => { const i = text.search(re); if (i >= 0 && i < r.expr.length) r.expr = text.slice(0, i).trim(); };
    if ((m = /\sWHERE\s+([\s\S]+)$/i.exec(text))) { r.where = m[1]; cut(/\sWHERE\s/i); }
    if ((m = /\sTO\s+(DISK|VOLUME)\s+'([^']+)'/i.exec(text))) { r.action = "move"; r.target = `${m[1].toLowerCase()} ${m[2]}`; cut(/\sTO\s+(DISK|VOLUME)\s/i); }
    else if ((m = /\sRECOMPRESS\s+([\s\S]+?)(\sWHERE\s|$)/i.exec(text))) { r.action = "recompress"; r.target = m[1]; cut(/\sRECOMPRESS\s/i); }
    else if ((m = /\sGROUP BY\s+([\s\S]+?)(\sSET\s|$)/i.exec(text))) { r.action = "group"; r.target = m[1]; cut(/\sGROUP BY\s/i); }
    else cut(/\sDELETE\b/i);
    r.interval = intervalOf(r.expr);
    r.base = r.expr.replace(/\s*\+\s*(toInterval\w+\(\d+\)|INTERVAL\s+\d+\s+\w+)/gi, "").trim();
    return r;
  });
}

// columnTTLs finds "`col` Type … TTL expr" in a CREATE TABLE statement.
function columnTTLs(create) {
  const open = create.indexOf("(");
  if (open < 0) return [];
  let depth = 0, end = -1;
  for (let i = open; i < create.length; i++) {
    if (create[i] === "(") depth++;
    else if (create[i] === ")" && --depth === 0) { end = i; break; }
  }
  return splitTop(create.slice(open + 1, end)).map((def) => {
    const m = /^`?([^`\s]+)`?\s[\s\S]*?\sTTL\s+([\s\S]+?)(\s+COMMENT\s[\s\S]*)?$/i.exec(def);
    return m && !/^(INDEX|PROJECTION|CONSTRAINT)$/i.test(m[1]) ? { column: m[1], expr: m[2], interval: intervalOf(m[2]) } : null;
  }).filter(Boolean);
}

function settingsOf(engineFull) {
  const m = / SETTINGS (.*)$/.exec(engineFull || "");
  const out = {};
  if (m) splitTop(m[1]).forEach((kv) => { const [k, ...v] = kv.split("="); out[k.trim()] = v.join("=").trim().replace(/^'|'$/g, ""); });
  return out;
}

const ACTION_LABEL = { delete: "DELETE", move: "MOVE", recompress: "RECOMPRESS", group: "GROUP BY" };
const ACTION_CLS = { delete: "t-bool", move: "t-text", recompress: "t-vec", group: "t-date" };
function ruleChip(r) {
  return `<span class="tpill ${ACTION_CLS[r.action]}" title="${esc(r.text)}">${ACTION_LABEL[r.action]}${r.target ? " " + esc(r.target) : ""} · ${r.interval ? esc(r.interval.text) : "custom"}</span>${r.where ? `<span class="badge" title="${esc(r.where)}">WHERE</span>` : ""}`;
}
function ruleSentence(r) {
  const after = r.interval ? `${r.interval.text} after <code>${esc(r.base)}</code>` : `when <code>${esc(r.expr)}</code> is reached`;
  const what = { delete: "Rows are <b>deleted</b>", move: `Parts are <b>moved</b> to ${esc(r.target)}`, recompress: `Parts are <b>recompressed</b> with <code>${esc(r.target)}</code>`, group: `Rows are <b>rolled up</b> (GROUP BY ${esc(r.target)})` }[r.action];
  return `${what} ${after}${r.where ? `, only where <code>${esc(r.where)}</code>` : ""}.`;
}

// loadTTL gathers everything the TTL page and tab need, for every MergeTree
// table of `db` ("" = all non-system databases) on every node.
async function loadTTL(db, table) {
  const filt = (dcol, tcol) => [db ? `${dcol} = ${lit(db)}` : `${dcol} NOT IN (${SYSTEM_DBS.map(lit).join(",")})`, table ? `${tcol} = ${lit(table)}` : ""].filter(Boolean).join(" AND ");
  const [tables, parts, hist, defaults, merges] = await Promise.all([
    sql(`SELECT database, name, any(engine) AS eng, count() AS nodes,
        groupUniqArray(extract(engine_full, ' TTL (.*?)(?: SETTINGS |$)')) AS ttls,
        groupArray((displayName(), extract(engine_full, ' TTL (.*?)(?: SETTINGS |$)'))) AS per_node,
        any(engine_full) AS ef, any(create_table_query) AS create_q, uniqExact(create_table_query) AS creates
      FROM ${S("tables")} WHERE engine LIKE '%MergeTree%' AND ${filt("database", "name")} GROUP BY database, name`),
    sql(`SELECT database, table, count() AS parts, sum(rows) AS rows, sum(bytes_on_disk) AS bytes,
        countIf(rows = 0) AS empty_parts,
        countIf(delete_ttl_info_max = 0 AND rows > 0) AS parts_no_info,
        sumIf(bytes_on_disk, delete_ttl_info_max > 0 AND delete_ttl_info_max <= now()) AS full_bytes,
        sumIf(rows, delete_ttl_info_max > 0 AND delete_ttl_info_max <= now()) AS full_rows,
        countIf(delete_ttl_info_max > 0 AND delete_ttl_info_max <= now() AND rows > 0) AS full_parts,
        sumIf(bytes_on_disk, delete_ttl_info_min > 0 AND delete_ttl_info_min <= now() AND delete_ttl_info_max > now()) AS partial_bytes,
        countIf(delete_ttl_info_min > 0 AND delete_ttl_info_min <= now() AND delete_ttl_info_max > now()) AS partial_parts,
        toUInt32(minIf(delete_ttl_info_min, delete_ttl_info_min > 0 AND rows > 0)) AS first_expiry,
        toUInt32(maxIf(delete_ttl_info_max, delete_ttl_info_max > 0)) AS last_expiry,
        toUInt32(minIf(delete_ttl_info_max, delete_ttl_info_max > 0 AND delete_ttl_info_max <= now() AND rows > 0)) AS oldest_overdue,
        countIf(arrayExists(x -> x > toDateTime(0) AND x <= now(), recompression_ttl_info.max)) AS recompress_due,
        countIf(arrayExists(x -> x > toDateTime(0) AND x <= now(), move_ttl_info.max)) AS move_due,
        countIf(arrayExists(x -> x > toDateTime(0) AND x <= now(), group_by_ttl_info.max)) AS group_due
      FROM ${S("parts")} WHERE active AND ${filt("database", "table")} GROUP BY database, table SETTINGS prefer_column_name_to_alias = 1`),
    sql(`SELECT database, table, toUInt32(toStartOfDay(delete_ttl_info_max)) AS day, sum(bytes_on_disk) AS bytes, sum(rows) AS rows
      FROM ${S("parts")} WHERE active AND rows > 0 AND delete_ttl_info_max > 0 AND ${filt("database", "table")} GROUP BY database, table, day LIMIT 50000 SETTINGS prefer_column_name_to_alias = 1`),
    sql(`SELECT name, value FROM system.merge_tree_settings WHERE name IN ('ttl_only_drop_parts', 'merge_with_ttl_timeout', 'materialize_ttl_recalculate_only', 'max_number_of_merges_with_ttl_in_pool')`),
    sqlSafe(`SELECT database, table, toUInt32(max(event_time)) AS last_ttl_merge, count() AS ttl_merges, sum(rows) AS rows_in_ttl_merges
      FROM ${S("part_log")} WHERE event_type = 'MergeParts' AND merge_reason IN ('TTLDeleteMerge', 'TTLDropMerge', 'TTLRecompressMerge')
        AND event_date >= today() - 7 AND ${filt("database", "table")} GROUP BY database, table`),
  ]);
  const def = Object.fromEntries(defaults.map((d) => [d.name, d.value]));
  const key = (d, t) => d + "\u001f" + t;
  const pm = new Map(parts.map((p) => [key(p.database, p.table), p]));
  const mm = new Map(merges.map((p) => [key(p.database, p.table), p]));
  const hm = new Map();
  hist.forEach((h) => { const k = key(h.database, h.table); (hm.get(k) || hm.set(k, []).get(k)).push(h); });
  const now = Date.now() / 1000;
  return tables.map((t) => {
    const p = pm.get(key(t.database, t.name)) || { parts: 0, rows: 0, bytes: 0 };
    const rules = parseTTL(t.ttls.find((x) => x) || "");
    const cols = columnTTLs(t.create_q);
    const set = settingsOf(t.ef);
    const r = {
      ...p, database: t.database, table: t.name, engine: t.eng, nodes: t.nodes, rules, cols, clause: t.ttls.find((x) => x) || "",
      per_node: t.per_node, hist: hm.get(key(t.database, t.name)) || [], merge: mm.get(key(t.database, t.name)),
      mismatch: t.ttls.length > 1, schemaDiff: t.creates > 1,
      ttlOnlyDrop: (set.ttl_only_drop_parts ?? def.ttl_only_drop_parts) === "1", ttlOnlyDropSet: "ttl_only_drop_parts" in set,
      mergeTimeout: Number(set.merge_with_ttl_timeout ?? def.merge_with_ttl_timeout ?? 14400), mergeTimeoutSet: "merge_with_ttl_timeout" in set,
    };
    const del = rules.find((x) => x.action === "delete" && !x.where);
    r.retention = del?.interval?.secs || null;
    r.overdue = (r.full_bytes || 0) + (r.partial_bytes || 0);
    // Parts that expire later than "now + retention" were written under a
    // longer TTL that was never materialized (or carry no TTL info at all).
    r.stale = !r.mismatch && rules.length > 0 && r.rows > 0 && (r.parts_no_info > 0 || (r.retention && r.last_expiry > now + r.retention + 2 * 86400));
    const issues = [];
    if (r.mismatch) issues.push({ level: "crit", text: "TTL differs between nodes", why: "Some nodes have another TTL clause: an ALTER … MODIFY TTL ran without ON CLUSTER." });
    if (r.full_parts > 0) {
      const late = now - r.oldest_overdue > r.mergeTimeout + 3600;
      issues.push({ level: late ? "crit" : "warn", text: `${fmtBytes(r.full_bytes)} in ${r.full_parts} fully expired part${r.full_parts > 1 ? "s" : ""}`,
        why: late ? `Expired ${fmtSec(now - r.oldest_overdue)} ago, longer than merge_with_ttl_timeout (${fmtSec(r.mergeTimeout)}): TTL merges are not keeping up, or merges are stopped.`
          : `Normal: dropped by the next TTL merge (at most every ${fmtSec(r.mergeTimeout)}).` });
    }
    if (r.partial_parts > 0) issues.push({ level: "warn", text: `${r.partial_parts} part${r.partial_parts > 1 ? "s" : ""} partly expired (${fmtBytes(r.partial_bytes)})`,
      why: r.ttlOnlyDrop ? "ttl_only_drop_parts = 1: a part is only dropped once every row in it has expired." : `Expired rows are removed at the next TTL merge (at most every ${fmtSec(r.mergeTimeout)}).` });
    if (r.stale) issues.push({ level: "warn", text: "Part TTL info is out of date", why: r.parts_no_info ? `${r.parts_no_info} parts have no TTL info: the TTL was added without materializing it.` : "Parts still expire under an older, longer TTL: run MATERIALIZE TTL (or Scan to count rows already past the new TTL)." });
    if (r.recompress_due || r.move_due || r.group_due) issues.push({ level: "warn", text: [r.recompress_due && `${r.recompress_due} parts due for recompression`, r.move_due && `${r.move_due} parts due to move`, r.group_due && `${r.group_due} parts due for roll-up`].filter(Boolean).join(", "), why: "Applied by background merges/moves." });
    if (!rules.length && !cols.length && r.bytes > 0) issues.push({ level: "info", text: "No TTL", why: "Data is kept forever: fine for dimension tables, not for logs or events." });
    if (r.empty_parts > 0) issues.push({ level: "info", text: `${r.empty_parts} empty part${r.empty_parts > 1 ? "s" : ""}`, why: "Left by insert-time TTL or mutations; cleaned up by merges." });
    r.issues = issues;
    r.level = issues.some((i) => i.level === "crit") ? "crit" : issues.some((i) => i.level === "warn") ? "warn" : rules.length || cols.length ? "ok" : "none";
    return r;
  });
}

// Expiry timeline: one shared, square-root scale of "days from now", so
// overdue hours and next year's expiries fit on the same strip.
const TL_TICKS = [-30, -7, 0, 7, 30, 90, 365];
const TL_MIN = -30, TL_MAX = 365;
const tlX = (days) => { const d = Math.max(TL_MIN, Math.min(TL_MAX, days)); const f = (v) => Math.sign(v) * Math.sqrt(Math.abs(v)); return (f(d) - f(TL_MIN)) / (f(TL_MAX) - f(TL_MIN)); };
const tickLabel = (d) => (d === 0 ? "now" : d === 365 ? "+1y" : d === -30 ? "-30d" : (d > 0 ? "+" : "") + d + "d");

function timelineAxis(w = 360) {
  return `<svg class="tl" width="${w}" height="18" viewBox="0 0 ${w} 18">${TL_TICKS.map((d) => {
    const x = 4 + tlX(d) * (w - 8);
    return `<line x1="${x}" y1="12" x2="${x}" y2="18" class="tl-tick"/><text x="${x}" y="9" text-anchor="middle" class="tl-lbl ${d === 0 ? "now" : ""}">${tickLabel(d)}</text>`;
  }).join("")}</svg>`;
}

function timelineHTML(r, w = 360, h = 34) {
  if (!r.hist.length) return r.rules.length ? `<span class="muted small">no expiry info on parts</span>` : `<span class="muted small">—</span>`;
  const now = Date.now() / 1000;
  const maxB = Math.max(...r.hist.map((x) => x.bytes));
  const bars = r.hist.map((x) => {
    const days = (x.day - now) / 86400, x0 = 4 + tlX(days) * (w - 8), x1 = 4 + tlX(days + 1) * (w - 8);
    const bh = Math.max(2, Math.sqrt(x.bytes / maxB) * (h - 6));
    const cls = x.day + 86400 <= now ? "tl-over" : x.day <= now ? "tl-due" : "tl-ok";
    return `<rect x="${x0.toFixed(1)}" y="${(h - bh).toFixed(1)}" width="${Math.max(1.5, x1 - x0 - 0.5).toFixed(1)}" height="${bh.toFixed(1)}" class="${cls}"><title>expires ${new Date(x.day * 1000).toLocaleDateString()}: ${fmtBytes(x.bytes)}, ${fmtNum(x.rows)} rows</title></rect>`;
  }).join("");
  const nx = 4 + tlX(0) * (w - 8);
  const ret = r.retention ? `<line x1="${4 + tlX(r.retention / 86400) * (w - 8)}" y1="0" x2="${4 + tlX(r.retention / 86400) * (w - 8)}" y2="${h}" class="tl-ret"><title>retention: newest data expires ${r.rules[0]?.interval?.text} from now</title></line>` : "";
  return `<svg class="tl" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect x="4" y="${h - 1}" width="${w - 8}" height="1" class="tl-base"/>${bars}${ret}<line x1="${nx}" y1="0" x2="${nx}" y2="${h}" class="tl-now"/></svg>`;
}

const TTL_LEVEL = { crit: ["red", "needs attention"], warn: ["yellow", "check"], ok: ["green", "OK"], none: ["", "no TTL"] };

const ttlDiagram = () => `
<svg viewBox="0 0 860 150" class="ttl-flow" role="img" aria-label="How ClickHouse applies a TTL">
  <defs><marker id="arw" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" class="flow-arrow"/></marker></defs>
  <g class="flow-box"><rect x="6" y="40" width="150" height="60" rx="9"/><text x="81" y="66" text-anchor="middle" class="flow-t">INSERT</text><text x="81" y="84" text-anchor="middle" class="flow-s">rows already expired</text><text x="81" y="96" text-anchor="middle" class="flow-s">are dropped here</text></g>
  <line x1="158" y1="70" x2="216" y2="70" class="flow-line" marker-end="url(#arw)"/>
  <g class="flow-box"><rect x="220" y="30" width="200" height="80" rx="9"/><text x="320" y="56" text-anchor="middle" class="flow-t">new part</text><text x="320" y="76" text-anchor="middle" class="flow-s">remembers when its rows expire:</text><text x="320" y="92" text-anchor="middle" class="flow-m">delete_ttl_info_min … max</text></g>
  <line x1="422" y1="70" x2="480" y2="70" class="flow-line" marker-end="url(#arw)"/>
  <g class="flow-box"><rect x="484" y="30" width="170" height="80" rx="9"/><text x="569" y="56" text-anchor="middle" class="flow-t">TTL merge</text><text x="569" y="76" text-anchor="middle" class="flow-s">background, at most every</text><text x="569" y="92" text-anchor="middle" class="flow-m">merge_with_ttl_timeout</text></g>
  <line x1="656" y1="56" x2="694" y2="30" class="flow-line" marker-end="url(#arw)"/>
  <line x1="656" y1="84" x2="694" y2="112" class="flow-line" marker-end="url(#arw)"/>
  <g class="flow-box ok"><rect x="698" y="4" width="156" height="54" rx="9"/><text x="776" y="24" text-anchor="middle" class="flow-s">ttl_only_drop_parts = 0</text><text x="776" y="42" text-anchor="middle" class="flow-t">part rewritten</text><text x="776" y="54" text-anchor="middle" class="flow-s">without expired rows</text></g>
  <g class="flow-box due"><rect x="698" y="88" width="156" height="58" rx="9"/><text x="776" y="108" text-anchor="middle" class="flow-s">ttl_only_drop_parts = 1</text><text x="776" y="126" text-anchor="middle" class="flow-t">whole part dropped</text><text x="776" y="140" text-anchor="middle" class="flow-s">once ALL its rows expired</text></g>
</svg>`;

async function renderTTL(el, query) {
  const dbs = await sql(`SELECT DISTINCT database FROM ${S("tables")} WHERE engine LIKE '%MergeTree%' AND database NOT IN (${SYSTEM_DBS.map(lit).join(",")}) ORDER BY database`);
  const db = query.get("db") ?? prefs.get("ttl.db", "");
  el.innerHTML = pageHead("TTL", `<button id="ttl-refresh">↻ Refresh</button>`, "retention of every MergeTree table, on every node") + `
    <div class="toolbar">
      <select id="ttl-db"><option value="">All databases</option>${dbs.map((d) => `<option ${d.database === db ? "selected" : ""}>${esc(d.database)}</option>`).join("")}</select>
      <input type="search" id="ttl-filter" placeholder="Filter tables…">
      <label class="check"><input type="checkbox" data-pref="ttl.problems" id="ttl-problems"> only tables that need a look</label>
      <label class="check"><input type="checkbox" data-pref="ttl.none" id="ttl-none" checked> show tables without TTL</label>
      <span class="spacer"></span>
      <details class="how"><summary>How ClickHouse applies a TTL</summary><div class="panel">${ttlDiagram()}
        <p class="muted small">So data past its TTL can legitimately stay on disk for up to <code>merge_with_ttl_timeout</code> (default 4 h), and with
        <code>ttl_only_drop_parts = 1</code> until the newest row of its part expires. When a TTL is changed with <code>materialize_ttl_after_modify = 0</code>,
        existing parts keep their old expiry until <code>ALTER TABLE … MATERIALIZE TTL</code>.</p></div></details>
    </div>
    <div class="kpi-row" id="ttl-cards"></div>
    <div id="ttl-table"></div>
    <p class="muted small"><b>Expiry timeline</b>: when the data on disk expires, by day (bar height ∝ √bytes, shared scale from 30 days ago to a year ahead).
      <span class="tl-key over"></span> already past TTL and still on disk · <span class="tl-key due"></span> expiring today · <span class="tl-key ok"></span> later ·
      <span class="tl-key ret"></span> retention (newest data's expiry). Click a table for its rules, partitions and per-node TTL.</p>`;
  let rows = [];
  const draw = () => {
    const f = $("#ttl-filter").value.trim().toLowerCase(), probs = $("#ttl-problems").checked, none = $("#ttl-none").checked;
    const vis = rows.filter((r) => (!f || `${r.database}.${r.table}`.toLowerCase().includes(f)) && (!probs || r.level === "crit" || r.level === "warn") && (none || r.level !== "none"));
    renderTable($("#ttl-table"), [
      { key: "table", label: "Table", sort: (r) => `${r.database}.${r.table}`, html: (r) => `<span class="muted">${esc(r.database)}.</span><a href="#" data-ttl="${esc(r.database)}\u001f${esc(r.table)}"><b>${esc(r.table)}</b></a><div class="sub"><span class="engine ${engineCls(r.engine)}">${esc(r.engine)}</span></div>` },
      { key: "retention", label: "Rules", cls: "ttl-rules", sort: (r) => r.retention || Infinity, html: (r) => (r.rules.length ? r.rules.map(ruleChip).join(" ") : `<span class="muted small">no table TTL</span>`) +
          (r.cols.length ? `<div class="sub">column TTL: ${r.cols.map((c) => `<span class="chip" title="${esc(c.expr)}">${esc(c.column)} · ${esc(c.interval?.text || "custom")}</span>`).join(" ")}</div>` : "") +
          (r.rules.length ? `<div class="sub">${r.ttlOnlyDrop ? `<span class="badge${r.ttlOnlyDropSet ? "" : " muted"}">ttl_only_drop_parts</span>` : ""}${r.mergeTimeoutSet ? `<span class="badge">merge_with_ttl_timeout ${fmtSec(r.mergeTimeout)}</span>` : ""}</div>` : "") },
      { key: "bytes", label: "On disk", num: true, html: (r) => `${fmtBytes(r.bytes)}<div class="sub">${fmtQty(r.rows)} rows</div>` },
      { key: "timeline", label: `<div style="font-weight:400">${timelineAxis(260)}</div>`, nosort: true, html: (r) => timelineHTML(r, 260) },
      { key: "overdue", label: "Past TTL, on disk", num: true, title: "Bytes in parts whose expiry has passed (fully or partly)", html: (r) => (r.overdue ? `<b class="${r.level === "crit" ? "age-crit" : "age-warn"}">${fmtBytes(r.overdue)}</b><div class="sub">${pct(r.overdue, r.bytes).toFixed(1)}% of table</div>` : r.rules.length ? "0" : `<span class="muted">–</span>`) +
          (r.rules.length ? `<div class="sub" title="last TTL merge (system.part_log, 7 days)">${r.merge ? `TTL merge ${fmtSec(Date.now() / 1000 - r.merge.last_ttl_merge)} ago` : "no TTL merge in 7d"}</div>` : "") +
          (r.rules.some((x) => x.action === "delete") ? `<button class="sm" style="margin-top:4px" data-scan="${esc(r.database)}\u001f${esc(r.table)}" title="Count rows already past the TTL with a full scan on every node">Scan rows</button>` : "") },
      { key: "level", label: "Status", cls: "ttl-status", sort: (r) => ({ crit: 0, warn: 1, ok: 2, none: 3 }[r.level]), html: (r) => `<span class="pill ${TTL_LEVEL[r.level][0]}">${TTL_LEVEL[r.level][1]}</span>` +
          r.issues.filter((i) => i.level !== "info" || r.level === "none").map((i) => `<div class="sub ${i.level === "crit" ? "age-crit" : ""}" title="${esc(i.why)}">• ${esc(i.text)}</div>`).join("") },
    ], vis, { sortKey: "level", empty: rows.length ? "No tables match" : "No MergeTree tables", onRender: () => {
      $$("[data-ttl]").forEach((a) => (a.onclick = (e) => { e.preventDefault(); tableInfo(...a.dataset.ttl.split("\u001f"), "TTL"); }));
      $$("[data-scan]").forEach((b) => (b.onclick = async () => {
        const r = rows.find((x) => `${x.database}\u001f${x.table}` === b.dataset.scan);
        b.disabled = true; b.textContent = "Scanning…";
        try { const s = await scanExpired(r); b.outerHTML = `<div class="small ${s.expired ? "age-warn" : ""}" title="exact count, all nodes">${fmtNum(s.expired)} rows past TTL<br><span class="muted">of ${fmtNum(s.total)} (${pct(s.expired, s.total).toFixed(1)}%)</span></div>`; }
        catch (e) { toast(e.message, true); b.disabled = false; b.textContent = "Scan"; }
      }));
    } });
  };
  const load = async () => {
    const sel = $("#ttl-db").value;
    prefs.set("ttl.db", sel);
    history.replaceState(null, "", `#/${encodeURIComponent(state.cluster.name)}/ttl${sel ? "?db=" + encodeURIComponent(sel) : ""}`);
    $("#ttl-table").innerHTML = `<div class="loading">Reading tables and parts on every node…</div>`;
    rows = await loadTTL(sel);
    const withTTL = rows.filter((r) => r.rules.length || r.cols.length);
    const noTTL = rows.filter((r) => !r.rules.length && !r.cols.length);
    const overdue = rows.reduce((a, r) => a + r.overdue, 0), total = rows.reduce((a, r) => a + r.bytes, 0);
    const mism = rows.filter((r) => r.mismatch).length, stale = rows.filter((r) => r.stale).length;
    $("#ttl-cards").innerHTML = `
      <div class="card"><div class="label">MergeTree tables</div><div class="value">${rows.length}</div><div class="sub">${fmtBytes(total)} on disk, all nodes</div></div>
      <div class="card green"><div class="label">With a TTL</div><div class="value">${withTTL.length}</div><div class="sub">${fmtBytes(withTTL.reduce((a, r) => a + r.bytes, 0))} under retention</div></div>
      <div class="card"><div class="label">Without TTL</div><div class="value">${noTTL.length}</div><div class="sub">${fmtBytes(noTTL.reduce((a, r) => a + r.bytes, 0))} kept forever</div></div>
      <div class="card ${overdue ? "yellow" : ""}"><div class="label">Past TTL, still on disk</div><div class="value">${fmtBytes(overdue)}</div><div class="sub">${pct(overdue, total).toFixed(1)}% of all data · waiting for TTL merges</div></div>
      <div class="card ${mism ? "red" : ""}"><div class="label">TTL differs between nodes</div><div class="value" ${mism ? 'style="color:var(--red)"' : ""}>${mism}</div><div class="sub">ALTER without ON CLUSTER?</div></div>
      <div class="card ${stale ? "yellow" : ""}"><div class="label">Stale part TTL</div><div class="value">${stale}</div><div class="sub">TTL changed, not materialized</div></div>`;
    draw();
  };
  $("#ttl-db").onchange = load;
  $("#ttl-filter").oninput = draw;
  $("#ttl-problems").onchange = draw;
  $("#ttl-none").onchange = draw;
  $("#ttl-refresh").onclick = load;
  await load();
  // Deep link: #/<cluster>/ttl?table=db.table opens that table's TTL tab.
  const deep = query.get("table");
  if (deep && deep.includes(".")) tableInfo(...deep.split(/\.(.*)/s).slice(0, 2), "TTL");
}

// scanExpired counts rows already past the table's DELETE TTL, with a full
// scan on every node. It reads the data, so it is a button, not automatic.
async function scanExpired(r) {
  const rule = r.rules.find((x) => x.action === "delete");
  const cond = `toDateTime(${rule.expr}) <= now()${rule.where ? ` AND (${rule.where})` : ""}`;
  const src = state.topo?.cluster ? `clusterAllReplicas(${lit(state.topo.cluster)}, ${fq(r.database, r.table)})` : fq(r.database, r.table);
  const rows = await sql(`SELECT displayName() AS node, count() AS total, countIf(${cond}) AS expired FROM ${src} GROUP BY node ORDER BY node`);
  return { total: rows.reduce((a, x) => a + x.total, 0), expired: rows.reduce((a, x) => a + x.expired, 0), nodes: rows };
}

// ttlTab is the TTL tab of the table details dialog.
async function ttlTab(db, t) {
  const [r] = await loadTTL(db, t);
  if (!r) return `<p class="muted">${esc(db)}.${esc(t)} is not a MergeTree table: TTL does not apply.</p>`;
  const now = Date.now() / 1000;
  const parts = await sql(`SELECT partition, count() AS parts, sum(rows) AS rows, sum(bytes_on_disk) AS bytes, uniqExact(displayName()) AS nodes,
      toUInt32(minIf(delete_ttl_info_min, delete_ttl_info_min > 0)) AS exp_min, toUInt32(max(delete_ttl_info_max)) AS exp_max, countIf(rows = 0) AS empty
    FROM ${S("parts")} WHERE active AND database = ${lit(db)} AND table = ${lit(t)} GROUP BY partition ORDER BY exp_max, partition LIMIT 500 SETTINGS prefer_column_name_to_alias = 1`);
  const merges = await sqlSafe(`SELECT toString(event_time) AS t, displayName() AS node, merge_reason AS reason, part_name, rows, size_in_bytes AS bytes
    FROM ${S("part_log")} WHERE event_type = 'MergeParts' AND merge_reason IN ('TTLDeleteMerge', 'TTLDropMerge', 'TTLRecompressMerge')
      AND database = ${lit(db)} AND table = ${lit(t)} AND event_date >= today() - 7 ORDER BY event_time DESC LIMIT 20`);
  const state_ = (p) => (!p.exp_max ? ["", "no TTL info"] : p.exp_max <= now ? ["red", "expired, on disk"] : p.exp_min && p.exp_min <= now ? ["yellow", "partly expired"] : ["green", `expires in ${fmtSec(p.exp_max - now)}`]);
  const full = fq(db, t);
  let h = `<div class="ttl-head">
      <div>${r.rules.length ? r.rules.map((x) => `<p>${ruleChip(x)}<br>${ruleSentence(x)}</p>`).join("") : `<p><b>No table TTL.</b> Rows are kept until someone deletes them.</p>`}
        ${r.cols.length ? `<p><b>Column TTL</b>: ${r.cols.map((c) => `<code>${esc(c.column)}</code> is reset to its default ${c.interval ? esc(c.interval.text) + " after <code>" + esc(c.expr.replace(/\s*\+.*$/, "")) + "</code>" : "when <code>" + esc(c.expr) + "</code> is reached"}`).join("; ")}.</p>` : ""}</div>
      <dl class="kv small">
        <dt>ttl_only_drop_parts</dt><dd>${r.ttlOnlyDrop ? "1: whole parts are dropped once every row expired" : "0: expired rows are removed by rewriting parts"} <span class="muted">(${r.ttlOnlyDropSet ? "table setting" : "server default"})</span></dd>
        <dt>merge_with_ttl_timeout</dt><dd>${fmtSec(r.mergeTimeout)} between TTL merges <span class="muted">(${r.mergeTimeoutSet ? "table setting" : "server default"})</span></dd>
        <dt>Past TTL, on disk</dt><dd>${fmtBytes(r.overdue)} (${pct(r.overdue, r.bytes).toFixed(1)}% of ${fmtBytes(r.bytes)})</dd>
        <dt>Last TTL merge</dt><dd>${r.merge ? fmtSec(now - r.merge.last_ttl_merge) + " ago" : "none in the last 7 days"}</dd>
      </dl></div>
    <div class="panel" style="margin:12px 0">${timelineAxis(640)}${timelineHTML(r, 640, 60)}</div>`;
  if (r.issues.length) h += `<ul class="checks">${r.issues.map((i) => `<li class="${i.level === "info" ? "ok" : i.level}"><span class="ico">${i.level === "crit" ? "✕" : i.level === "warn" ? "!" : "i"}</span><div><div class="what">${esc(i.text)}</div><div class="why">${esc(i.why)}</div></div></li>`).join("")}</ul>`;
  if (multiNode()) h += `<h4>TTL on each node</h4><table class="feat"><tbody>${[...r.per_node].sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true })).map(([n, c]) => `<tr><td><b>${esc(n)}</b></td>
      <td class="mono small ${r.mismatch && c !== r.clause ? "age-crit" : ""}">${esc(c || "(no TTL)")}</td></tr>`).join("")}</tbody></table>`;
  h += `<h4>Partitions by expiry</h4><table class="feat"><thead><tr><th>Partition</th><th class="num">Parts</th><th class="num">Rows</th><th class="num">On disk</th><th>Rows expire between</th><th>State</th></tr></thead><tbody>${parts.map((p) => {
    const [c, l] = state_(p);
    return `<tr><td class="mono">${esc(p.partition)}</td><td class="num">${fmtNum(p.parts)}${p.empty ? ` <span class="muted small">(${p.empty} empty)</span>` : ""}</td><td class="num">${fmtNum(p.rows)}</td><td class="num">${fmtBytes(p.bytes)}</td>
      <td class="small nowrap">${p.exp_max ? `${new Date(p.exp_min * 1000).toLocaleString()} → ${new Date(p.exp_max * 1000).toLocaleString()}` : "–"}</td><td><span class="pill ${c}">${l}</span></td></tr>`;
  }).join("")}</tbody></table>`;
  if (merges.length) h += `<h4>Recent TTL merges</h4><table class="feat"><tbody>${merges.map((m) => `<tr><td class="small nowrap">${esc(m.t)}</td><td>${esc(m.node)}</td><td><span class="badge">${esc(m.reason)}</span></td><td class="mono small">${esc(m.part_name)}</td><td class="num">${fmtNum(m.rows)} rows</td></tr>`).join("")}</tbody></table>`;
  h += `<div class="toolbar" style="margin-top:14px">
      ${r.rules.some((x) => x.action === "delete") ? `<button id="ttl-scan">Scan: count rows past TTL</button><span id="ttl-scan-out" class="small"></span>` : ""}
      <span class="spacer"></span>
      <button id="ttl-mat" ${canWrite() && (r.rules.length || r.cols.length) ? "" : "disabled"}>Materialize TTL…</button>
      <button id="ttl-mod" ${canWrite() ? "" : "disabled"}>${r.rules.length ? "Change TTL…" : "Add TTL…"}</button>
      ${r.rules.length ? `<button class="danger" id="ttl-rm" ${canWrite() ? "" : "disabled"}>Remove TTL…</button>` : ""}
    </div>`;
  // Handlers are attached once the HTML is in the dialog.
  setTimeout(() => {
    const oc = r.nodes > 1 ? onCluster() : "";
    $("#ttl-scan")?.addEventListener("click", async (e) => {
      e.target.disabled = true; $("#ttl-scan-out").textContent = "scanning every node…";
      try {
        const s = await scanExpired(r);
        $("#ttl-scan-out").innerHTML = `<b class="${s.expired ? "age-warn" : ""}">${fmtNum(s.expired)}</b> of ${fmtNum(s.total)} rows are past the TTL (${pct(s.expired, s.total).toFixed(1)}%)` +
          (s.nodes.length > 1 ? ` · ${s.nodes.map((n) => `${esc(n.node)}: ${fmtNum(n.expired)}`).join(", ")}` : "");
      } catch (err) { $("#ttl-scan-out").textContent = err.message; }
      e.target.disabled = false;
    });
    $("#ttl-mat")?.addEventListener("click", () => sqlForm("Materialize TTL", `<p>Recomputes the TTL of every existing part and applies it: rows past the TTL are deleted (or moved / recompressed). It runs as a mutation, rewriting parts; watch it on the Merges & mutations page.</p>`,
      `ALTER TABLE ${full}${oc} MATERIALIZE TTL`, "Materialize"));
    $("#ttl-mod")?.addEventListener("click", () => sqlForm(r.rules.length ? "Change TTL" : "Add TTL", `<p>Edit the rules. Examples: <code>ts + INTERVAL 30 DAY</code>, <code>ts + INTERVAL 7 DAY TO VOLUME 'cold'</code>,
        <code>ts + INTERVAL 3 DAY RECOMPRESS CODEC(ZSTD(9))</code>. With <code>materialize_ttl_after_modify = 0</code> existing parts keep their old expiry until you materialize.</p>`,
      `ALTER TABLE ${full}${oc}\nMODIFY TTL ${r.clause || "<date column> + INTERVAL 30 DAY"}`, "Apply"));
    $("#ttl-rm")?.addEventListener("click", () => sqlForm("Remove TTL", `<p>Removes the table TTL: data is then kept forever. Column TTLs stay.</p>`, `ALTER TABLE ${full}${oc} REMOVE TTL`, "Remove TTL"));
  }, 0);
  return h;
}

// ---------------------------------------------------------------- explore + dynamic fields
//
// Browse a table's rows, like Kibana Discover. "Dynamic fields" are named
// ClickHouse expressions kept with the user's preferences, never on the
// server: they are added to the generated SELECT as `expr AS name`, so they
// can be shown, filtered on (WHERE can use the alias) and grouped by.
//
//   field  latency_ms = accurateCastOrNull(extract(Body, ' ([0-9.]+)ms$'), 'Float64')
//   SELECT Timestamp, ServiceName, Body, accurateCastOrNull(…) AS `latency_ms`
//   FROM otel.otel_logs WHERE Timestamp >= now() - INTERVAL 1 HOUR AND (latency_ms > 200)
//   ORDER BY Timestamp DESC LIMIT 100

const rfKey = (db, t) => `clickview.rf.${state.cluster.name}.${db}.${t}`;
const loadRF = (db, t) => { try { return JSON.parse(localStorage.getItem(rfKey(db, t)) || "[]"); } catch (_) { return []; } };
const saveRF = (db, t, list) => localStorage.setItem(rfKey(db, t), JSON.stringify(list));
const colsKey = (db, t) => `clickview.cols.${state.cluster.name}.${db}.${t}`;

const RF_TYPES = { "": "as is", String: "String", Int64: "Int64", Float64: "Float64", DateTime: "DateTime", Bool: "Bool" };
// castExpr wraps an expression so a failed conversion gives NULL, not an error.
function castExpr(e, type) {
  if (!type) return e;
  if (type === "DateTime") return `parseDateTimeBestEffortOrNull(toString(${e}))`;
  if (type === "String") return `toString(${e})`;
  return `accurateCastOrNull(${e}, '${type}')`;
}
const RF_TEMPLATES = {
  regex: { label: "Regex extract (first capture group)", param: "Pattern", def: "took ([0-9.]+)ms", build: (c, p) => `extract(${ident(c)}, ${lit(p)})` },
  json: { label: "JSON value (JSONExtractString)", param: "JSON key or path a.b", def: "level", build: (c, p) => `JSONExtractString(${ident(c)}, ${p.split(".").map(lit).join(", ")})` },
  kv: { label: "key=value pair (extractKeyValuePairs)", param: "Key", def: "user", build: (c, p) => `extractKeyValuePairs(${ident(c)})[${lit(p)}]` },
  map: { label: "Map value", param: "Key", def: "http.response.status_code", build: (c, p) => `${ident(c)}[${lit(p)}]` },
  custom: { label: "Custom expression", param: "", def: "", build: () => "" },
};

const exploreUI = persisted("explore", { range: "24h", where: "", limit: 100, histExact: false });
const EX_RANGES = { "15m": "15 MINUTE", "1h": "1 HOUR", "24h": "24 HOUR", "7d": "7 DAY", "30d": "30 DAY", all: "" };

async function renderExplore(el, query) {
  const ui = exploreUI;
  const tables = await sql(`SELECT database, name, engine FROM system.tables WHERE database NOT IN (${SYSTEM_DBS.map(lit).join(",")})
    AND (engine LIKE '%MergeTree%' OR engine IN ('Distributed', 'Memory', 'Log', 'TinyLog', 'StripeLog') OR engine LIKE '%View') ORDER BY database, name`);
  const names = tables.map((t) => `${t.database}.${t.name}`);
  const initial = query.get("table") || localStorage.getItem(`clickview.explore.${state.cluster.name}`) || names.find((n) => /otel_logs$/.test(n)) || names[0] || "";
  el.innerHTML = pageHead("Explore", `<span class="badge" title="Dynamic fields are saved with your preferences: nothing is changed in ClickHouse">dynamic fields: no table changes</span><button class="sm" id="ex-debug" title="Show the SQL this search sends to ClickHouse, without running it">Debug query</button>`) + `
    <div class="toolbar">
      <input type="text" id="ex-table" list="ex-list" value="${esc(initial)}" placeholder="database.table" style="min-width:260px">
      <datalist id="ex-list">${names.map((n) => `<option value="${esc(n)}">`).join("")}</datalist>
      <label class="check" title="Time field used by the time range, the histogram and the sort">🕑 <select id="ex-time" style="max-width:190px"></select></label>
      <select id="ex-range" title="Time range on the table's time column">${Object.keys(EX_RANGES).map((r) => `<option value="${r}" ${r === ui.range ? "selected" : ""}>${r === "all" ? "all time" : "last " + r}</option>`).join("")}</select>
      <input type="search" id="ex-where" value="${esc(ui.where)}" placeholder="WHERE …  e.g. SeverityText = 'ERROR' AND latency_ms > 200 (dynamic fields allowed)" style="flex:1;min-width:320px;font-family:var(--mono)">
      <label class="check" title="Rows to show (up to 5,000)">rows <select id="ex-limit">${[50, 100, 250, 500, 1000, 2000, 5000].map((n) => `<option ${n === ui.limit ? "selected" : ""}>${n}</option>`).join("")}</select></label>
      <button class="primary" id="ex-go">Search</button>
      <span id="ex-tenant" style="display:contents"></span>
    </div>
    <div class="explore">
      <div class="panel ex-fields"><div class="ex-fields-head"><h2 style="margin:0">Fields</h2><button class="sm primary" id="ex-add">+ Dynamic field</button></div><div id="ex-fields"></div></div>
      <div style="min-width:0">
        <div class="panel" id="ex-hist-panel" style="padding:10px 14px"><div class="muted small" id="ex-meta"></div>
          <div class="ex-hist"><div class="ex-hist-y" id="ex-hist-y"></div>
            <div class="ex-hist-plot" id="ex-hist-plot"><div class="ex-hist-grid" id="ex-hist-grid"></div><div class="spark" id="ex-hist"></div><div class="ex-hist-tip" id="ex-hist-tip" hidden></div></div></div>
          <div class="muted small ex-hist-axis" id="ex-hist-axis"></div></div>
        <div id="ex-results"></div>
        <details class="small" style="margin-top:8px"><summary class="muted">Generated SQL</summary><div class="panel" id="ex-sql"></div></details>
      </div>
    </div>`;

  let db = "", t = "", cols = [], timeCol = null, rf = [], shown = new Set(), histMeta = null;
  const isTime = (ty) => /^(Nullable\()?(DateTime|DateTime64|Date|Date32)\b/.test(ty);
  const timeCond = () => (timeCol && EX_RANGES[ui.range] ? `${ident(timeCol)} >= now() - INTERVAL ${EX_RANGES[ui.range]}` : "");
  const whereSQL = (extra = "") => [timeCond(), ui.where ? `(${ui.where})` : "", extra].filter(Boolean).join(" AND ") || "1";
  const rfSelect = (list = rf) => list.map((f) => `${castExpr(f.expr, f.type)} AS ${ident(f.name)}`);
  // ClickHouse allows aliases in WHERE, so every dynamic field is defined in
  // every query (unused ones cost nothing) and the WHERE box can use them.


  // ---- time field: any Date/DateTime column, or a dynamic field typed DateTime.
  const timeKey = () => `clickview.time.${state.cluster.name}.${db}.${t}`;
  const timeChoices = () => [
    ...cols.filter((c) => isTime(c.type)).map((c) => ({ name: c.name, type: c.type, sk: c.sk })),
    ...rf.filter((f) => f.type === "DateTime").map((f) => ({ name: f.name, type: "DateTime (dynamic field)", dynamic: true })),
  ];
  // Saved choice for this table, else the time column of the sorting key,
  // else a usual name (Timestamp, event_time, ts…), else the first one; "" = none.
  const pickTime = () => {
    const ch = timeChoices();
    const saved = localStorage.getItem(timeKey());
    if (saved === "") return null;
    if (saved && ch.some((c) => c.name === saved)) return saved;
    const usual = /^(timestamp|event_time|eventtime|time|ts|datetime|date|event_date|created_at|created|log_time)$/i;
    return (ch.find((c) => c.sk && !c.dynamic) || ch.find((c) => usual.test(c.name)) || ch[0])?.name || null;
  };
  const drawTimePicker = () => {
    const ch = timeChoices();
    $("#ex-time").innerHTML = ch.map((c) => `<option value="${esc(c.name)}" ${c.name === timeCol ? "selected" : ""}>${esc(c.name)} · ${esc(c.type)}</option>`).join("") +
      `<option value="" ${timeCol ? "" : "selected"}>no time field</option>`;
    $("#ex-time").disabled = !ch.length;
    $("#ex-time").title = ch.length ? "Time field used by the time range, the histogram and the sort" : "This table has no Date/DateTime column (a dynamic field typed DateTime also works)";
    $("#ex-range").disabled = !timeCol;
    $("#ex-range").title = timeCol ? `Time range on ${timeCol}` : "No time field: the time range does not apply";
  };

  const drawFields = () => {
    const item = (name, type, dynamic) => `<div class="ex-field">
      <label class="check" title="${esc(type)}"><input type="checkbox" data-show="${esc(name)}" ${shown.has(name) ? "checked" : ""}>
        <span class="mono ex-fname">${esc(name)}</span></label>
      <span class="ex-factions">${dynamic ? `<span class="badge" title="${esc(dynamic.expr)}">dynamic</span><button class="icon" data-rfedit="${esc(name)}" title="Edit">✎</button>` : ""}
        <button class="icon" data-top="${esc(name)}" title="Top values / stats">▤</button></span>
      <div class="sub">${dynamic ? esc(RF_TYPES[dynamic.type] === "as is" ? "expression" : RF_TYPES[dynamic.type]) : typePill(type)}</div></div>`;
    $("#ex-fields").innerHTML = (rf.length ? `<div class="nav-sep" style="margin-left:0">Dynamic fields</div>` + rf.map((f) => item(f.name, f.type, f)).join("") : `<p class="muted small">No dynamic fields yet. Add one to pull a value out of a column at query time: a number out of a log line, a JSON key, a map entry…</p>`) +
      `<div class="nav-sep" style="margin-left:0">Columns</div>` + cols.map((c) => item(c.name, c.type)).join("");
    $$("[data-show]").forEach((c) => (c.onchange = () => { c.checked ? shown.add(c.dataset.show) : shown.delete(c.dataset.show); localStorage.setItem(colsKey(db, t), JSON.stringify([...shown])); search(); }));
    $$("[data-rfedit]").forEach((b) => (b.onclick = () => editField(rf.find((f) => f.name === b.dataset.rfedit))));
    $$("[data-top]").forEach((b) => (b.onclick = () => topValues(b.dataset.top)));
  };

  const loadTable = async () => {
    const v = $("#ex-table").value.trim();
    [db, t] = v.split(/\.(.*)/s);
    if (!db || !t) return;
    localStorage.setItem(`clickview.explore.${state.cluster.name}`, v);
    history.replaceState(null, "", `#/${encodeURIComponent(state.cluster.name)}/explore?table=${encodeURIComponent(v)}`);
    cols = await sql(`SELECT name, type, is_in_sorting_key AS sk, is_in_primary_key AS pk FROM system.columns WHERE database = ${lit(db)} AND table = ${lit(t)} ORDER BY position`);
    if (!cols.length) { $("#ex-results").innerHTML = `<div class="err-box">No table ${esc(v)} on the connected node.</div>`; return; }
    await loadHistMeta();
    rf = loadRF(db, t);
    // The WHERE box is remembered per table: it often uses that table's dynamic fields.
    $("#ex-where").value = prefs.get(`explore.where:${state.cluster.name}.${db}.${t}`, "");
    timeCol = pickTime();
    drawTimePicker();
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(colsKey(db, t)) || "null"); } catch (_) { /* default */ }
    // Default columns: the time column, then the most telling ones (service,
    // level, message…), then the sorting key, then the first plain columns.
    const plain = cols.filter((c) => c.name !== timeCol && !isTime(c.type) && !/^(Map|Array|Tuple|Nested|JSON)/.test(c.type));
    const score = (c) => (/^(service|severity|level|status|host|message|msg|body|log|event|url|path)/i.test(c.name) ? 0 : c.sk ? 1 : 2);
    const picks = [...plain].sort((a, b) => score(a) - score(b) || cols.indexOf(a) - cols.indexOf(b)).slice(0, 5);
    shown = new Set(saved || [timeCol, ...cols.filter((c) => picks.includes(c)).map((c) => c.name), ...rf.map((f) => f.name)].filter(Boolean));
    drawFields();
    await search();
  };

  // readForm takes the toolbar's current values (range, WHERE, rows).
  const readForm = () => Object.assign(ui, { range: $("#ex-range").value, where: $("#ex-where").value.trim(), limit: Number($("#ex-limit").value) });
  // rowsQuery is the SELECT that fetches the rows shown in the table.
  const rowsQuery = () => {
    const known = new Set([...cols.map((c) => c.name), ...rf.map((f) => f.name)]);
    const visible = [...shown].filter((n) => known.has(n));
    const select = [...visible.filter((n) => !rf.some((f) => f.name === n)).map(ident), ...rfSelect()].join(",\n  ") || "*";
    const order = timeCol ? `\nORDER BY ${ident(timeCol)} DESC` : "";
    return { q: `SELECT\n  ${select}\nFROM ${fq(db, t)}\nWHERE ${whereSQL()}${order}\nLIMIT ${ui.limit}`, visible };
  };

  const search = async () => {
    readForm();
    if (db) prefs.set(`explore.where:${state.cluster.name}.${db}.${t}`, ui.where);
    if (!db) return;
    const { q, visible } = rowsQuery();
    $("#ex-sql").innerHTML = sqlHTML(q) + `<div style="margin-top:8px"><button class="sm" id="ex-console">Open in console</button></div>`;
    $("#ex-console").onclick = () => openInConsole(q);
    $("#ex-results").innerHTML = `<div class="loading">Searching…</div>`;
    try {
      // A histogram problem must not hide the rows.
      const [r, hist] = await Promise.all([sqlRaw(q), timeCol ? histogram().catch(() => null) : Promise.resolve(null)]);
      const d = r.data;
      const rows = d.data;
      $("#ex-meta").textContent = `${fmtNum(rows.length)} rows shown${d.rows_before_limit_at_least ? ` of ≥ ${fmtNum(d.rows_before_limit_at_least)} matching` : ""} · read ${fmtQty(d.statistics?.rows_read)} rows (${fmtBytes(d.statistics?.bytes_read)}) in ${fmtDurMs((d.statistics?.elapsed || 0) * 1000)}`;
      // Time column first, then the dynamic fields (what you are exploring), then the other columns.
      const plainCols = visible.filter((n) => !rf.some((f) => f.name === n));
      const order2 = [...plainCols.filter((n) => n === timeCol), ...rf.map((f) => f.name).filter((n) => shown.has(n)), ...plainCols.filter((n) => n !== timeCol)];
      const meta = Object.fromEntries(d.meta.map((m) => [m.name, m.type]));
      const box = $("#ex-results");
      box._sort = null;
      renderTable(box, order2.map((n) => ({
        key: n, label: `${esc(n)}${rf.some((f) => f.name === n) ? ' <span class="badge">rt</span>' : ""}<div class="sub" style="font-weight:400">${esc(meta[n] || "")}</div>`,
        num: /Int|Float|Decimal/.test(meta[n] || "") && !/Array|Map|Tuple/.test(meta[n]),
        html: (row) => { const v = row[n]; return v === null || v === undefined ? `<span class="muted">NULL</span>` : `<span class="${rf.some((f) => f.name === n) ? "ex-rt" : ""}">${esc(typeof v === "object" ? JSON.stringify(v) : v)}</span>`; },
      })), rows.map((x, i) => ({ ...x, _i: i })), { tableCls: "result-table", sortKey: "_none", empty: "No rows match", rowAttr: (x) => `data-exrow="${x._i}" style="cursor:pointer"`,
        onRender: () => $$("[data-exrow]").forEach((tr) => (tr.onclick = () => showJSON("Row", rows[tr.dataset.exrow]))) });
      if (hist) drawHist(hist);
      $("#ex-hist-panel").hidden = !timeCol || !hist;
    } catch (e) {
      $("#ex-results").innerHTML = `<div class="err-box">${esc(e.message)}</div>`;
    }
  };

  // ---- histogram
  // Rows over time for the current filter (dynamic fields allowed in it).
  // A subquery defines the dynamic fields so the WHERE box can use them.
  // With sample, it reads a sample of the table (SAMPLE n needs a sampling
  // key) and carries each row's _sample_factor so the counts can be scaled up.
  const SAMPLE_ROWS = 2000000;
  const histFrom = (sample = false) => `(SELECT ${[rf.some((f) => f.name === timeCol) ? "" : ident(timeCol), sample ? "_sample_factor AS _sf" : "", ...rfSelect()].filter(Boolean).join(", ")} FROM ${fq(db, t)}${sample ? ` SAMPLE ${SAMPLE_ROWS}` : ""} WHERE ${whereSQL()})`;
  const histQuery = (from, step, sample = false) => `SELECT toUInt32(toStartOfInterval(toDateTime(${ident(timeCol)}), INTERVAL ${step} SECOND)) AS b, ${sample ? "sum(_sf) AS c, max(_sf) AS f" : "count() AS c"} FROM ${from} GROUP BY b ORDER BY b`;
  const histSpanQuery = (from) => `SELECT toUInt32(min(toDateTime(${ident(timeCol)}))) AS a, toUInt32(max(toDateTime(${ident(timeCol)}))) AS z FROM ${from}`;
  const HIST_STEPS = { "15m": 30, "1h": 60, "24h": 1800, "7d": 3 * 3600, "30d": 12 * 3600 };
  // All time: about 200 bars between the oldest and newest row, in whole minutes/hours/days.
  const spanStep = (first, last) => {
    const raw = Math.max(60, Math.ceil(((last || 0) - (first || 0)) / 200));
    return [60, 300, 900, 1800, 3600, 3 * 3600, 6 * 3600, 12 * 3600, 86400, 7 * 86400, 30 * 86400].find((x) => x >= raw) || 30 * 86400;
  };
  // Start of the time range in epoch seconds, as SQL (0 for all time).
  const histLo = (span) => (span === "all" ? "0" : `toInt64(toUInt32(now() - INTERVAL ${EX_RANGES[span]}))`);
  // Under this many rows an exact count is quick, and an estimate made from
  // a few granules would be coarse: count exactly instead.
  const HIST_EXACT_UNDER = 2000000;

  // Estimates. A MergeTree table (or a Distributed table over one) whose
  // primary key holds the time field can be counted from its primary index:
  // mergeTreeIndex() lists every granule (about 8,192 rows) with its row count
  // and the key values of its first row, without reading any column data.
  // Each granule's rows are spread evenly between its first time and the
  // next granule's, so the cost depends on the number of granules, not on
  // the time range. A table with a sampling key can be sampled instead,
  // which also works with a WHERE filter.
  const loadHistMeta = async () => {
    histMeta = { granules: null, sample: false };
    const [tm] = await sqlSafe(`SELECT engine, engine_full, sampling_key FROM system.tables WHERE database = ${lit(db)} AND name = ${lit(t)}`);
    if (!tm) return;
    if (/MergeTree$/.test(tm.engine)) {
      histMeta.granules = { db, table: t, cluster: null, pk: new Set(cols.filter((c) => Number(c.pk)).map((c) => c.name)) };
      histMeta.sample = !!tm.sampling_key;
    } else if (tm.engine === "Distributed") {
      // Distributed('cluster', 'db', 'local_table'[, sharding_key]): read each shard's index.
      const m = /^Distributed\(\s*'?([^',\s]+)'?\s*,\s*'?([^',\s]+)'?\s*,\s*'?([^',)\s]+)'?/.exec(tm.engine_full || "");
      if (!m) return;
      const [, cl, ldb, lt] = m;
      const pk = await sqlSafe(`SELECT DISTINCT name FROM cluster(${lit(cl)}, system.columns) WHERE database = ${lit(ldb)} AND table = ${lit(lt)} AND is_in_primary_key`);
      if (pk.length) histMeta.granules = { db: ldb, table: lt, cluster: cl, pk: new Set(pk.map((x) => x.name)) };
    }
  };
  const granulesOK = () => !ui.histExact && !ui.where && !!histMeta?.granules && !histMeta.noGranules &&
    histMeta.granules.pk.has(timeCol) && !rf.some((f) => f.name === timeCol);
  const sampleOK = () => !ui.histExact && !!histMeta?.sample && !histMeta.noSample && !rf.some((f) => f.name === timeCol);
  // One row per granule: r rows, starting at t0, the next granule of the same
  // part starting at t1 (the last "final" mark holds the part's last row).
  // On a Distributed table the window runs on each shard, inside view().
  const granuleSrc = () => {
    const g = histMeta.granules, tc = ident(timeCol);
    const inner = `SELECT rows_in_granule AS r, toInt64(toUInt32(toDateTime(${tc}))) AS t0,
      toInt64(toUInt32(toDateTime(leadInFrame(${tc}) OVER (PARTITION BY part_name ORDER BY mark_number ROWS BETWEEN CURRENT ROW AND 1 FOLLOWING)))) AS t1
    FROM mergeTreeIndex(${lit(g.db)}, ${lit(g.table)})`;
    return g.cluster ? `cluster(${lit(g.cluster)}, view(${inner}))` : `(${inner})`;
  };
  const granuleSpanQuery = () => `SELECT min(t0) AS a, max(t0) AS z FROM ${granuleSrc()}`;
  // A granule whose next start is earlier (the time field is not the first
  // key column and the granule crosses into the next key value) or very far
  // away is counted at its own start time.
  const granuleQuery = (step, lo) => `SELECT toUInt32(b) AS b, round(sum(w)) AS c FROM (
  SELECT greatest(t0, ${lo}) AS s, arrayJoin(range(intDiv(s, ${step}) * ${step}, te + 1, ${step})) AS b,
    if(te = t0, toFloat64(r), r * greatest(0, least(te, b + ${step}) - greatest(s, b)) / (te - t0)) AS w
  FROM (SELECT r, t0, if(t1 >= t0 AND t1 - t0 <= ${typeof step === "number" ? 400 * step : `400 * ${step}`}, t1, t0) AS te FROM ${granuleSrc()} WHERE r > 0)
  WHERE te >= ${lo} AND (te > t0 OR t0 >= ${lo})
)
GROUP BY b ORDER BY b`;

  // histogram returns the buckets and how they were counted: "granules"
  // (estimated from the primary index), "sample" (estimated from a sample)
  // or "exact".
  const histogram = async () => {
    const span = EX_RANGES[ui.range] ? ui.range : "all";
    if (granulesOK()) {
      try {
        let step = HIST_STEPS[span], first = null, last = null;
        if (span === "all") {
          const [mm] = await sql(granuleSpanQuery());
          first = Number(mm?.a) || 0; last = Number(mm?.z) || 0;
          step = spanStep(first, last);
        }
        const rows = await sql(granuleQuery(step, histLo(span)));
        const total = rows.reduce((n, r) => n + Number(r.c), 0);
        if (total >= HIST_EXACT_UNDER) return { step, rows, span, first, last, how: "granules" };
      } catch (_) {
        // mergeTreeIndex() is missing (ClickHouse before 24.4) or not allowed: count exactly.
        histMeta.noGranules = true;
      }
    }
    const exact = async (sample) => {
      const from = histFrom(sample);
      let step = HIST_STEPS[span], first = null, last = null;
      if (span === "all") {
        const [mm] = await sql(histSpanQuery(from));
        first = mm?.a; last = mm?.z;
        step = spanStep(first, last);
      }
      const rows = await sql(histQuery(from, step, sample));
      const f = sample ? Math.max(1, ...rows.map((r) => Number(r.f) || 1)) : 1;
      return { step, rows, span, first, last, how: f > 1 ? "sample" : "exact", factor: f };
    };
    if (sampleOK()) {
      try { return await exact(true); } catch (_) { histMeta.noSample = true; }
    }
    return exact(false);
  };

  // Debug query: the SQL a search with the toolbar's current values would
  // send to ClickHouse, shown without running anything.
  const debugQuery = () => {
    readForm();
    if (!db) return toast("Pick a table first", true);
    const { q } = rowsQuery();
    const block = (label, text) => `<h3 style="margin:14px 0 6px">${label}</h3><div class="panel">${sqlHTML(text)}</div>`;
    let body = block("Rows", q);
    if (timeCol) {
      const span = EX_RANGES[ui.range] ? ui.range : "all";
      const step = span === "all" ? "<step>" : HIST_STEPS[span];
      const all = span === "all" ? " (the step is picked from the span, about 200 bars)" : "";
      if (granulesOK()) {
        body += `<p class="muted small" style="margin:14px 0 0">The histogram is estimated from the primary index: <code>mergeTreeIndex()</code> lists each granule (about 8,192 rows) with its row count and the time of its first row, so no column data is read. When the estimate comes to under ${fmtQty(HIST_EXACT_UNDER)} rows, or the index can't be read, the exact query below runs instead.</p>`;
        if (span === "all") body += block("Histogram estimate, step 1: time span", granuleSpanQuery());
        body += block(`Histogram estimate${span === "all" ? ", step 2" : ""}: rows per bucket${all}`, granuleQuery(step, histLo(span)));
      }
      const sample = !granulesOK() && sampleOK();
      if (sample) body += `<p class="muted small" style="margin:14px 0 0">The table has a sampling key, so the histogram reads a sample of about ${fmtQty(SAMPLE_ROWS)} rows and weighs each one by <code>_sample_factor</code>.</p>`;
      const from = histFrom(sample);
      if (span === "all") body += block(`Histogram${granulesOK() ? " exact fallback" : ""}, step 1: time span`, histSpanQuery(from));
      body += block(`Histogram${granulesOK() ? " exact fallback" : ""}${span === "all" ? ", step 2" : ""}: rows per bucket${all}`, histQuery(from, step, sample));
    }
    body = `<p class="muted small">clickview sends these statements to ClickHouse as they are, with settings on the HTTP request: <code>default_format=JSON</code>, <code>readonly=2</code> and <code>skip_unavailable_shards=1</code>. Nothing here has been run.</p>` + body;
    modal({ title: `Debug query · ${db}.${t}`, body, wide: true, buttons: [
      { label: "Copy rows query", onClick: () => { navigator.clipboard?.writeText(q); toast("Query copied"); return false; } },
      { label: "Open in console", onClick: () => openInConsole(q) },
      { label: "Close", cls: "primary" },
    ] });
  };
  // "Nice" top of the y scale: 1, 2, 2.5 or 5 times a power of ten.
  const niceTop = (v) => {
    if (v <= 1) return 1;
    const e = 10 ** Math.floor(Math.log10(v)), f = v / e;
    return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * e;
  };
  const fmtBucket = (b, step) => {
    const a = new Date(b * 1000), z = new Date((b + step) * 1000);
    const day = (d) => d.toLocaleDateString();
    if (step >= 86400) return `${day(a)} – ${day(new Date((b + step - 1) * 1000))}`;
    return `${a.toLocaleString()} – ${day(a) === day(z) ? z.toLocaleTimeString() : z.toLocaleString()}`;
  };
  const drawHist = ({ step, rows, span, last, how, factor }) => {
    const secs = { "15m": 900, "1h": 3600, "24h": 86400, "7d": 604800, "30d": 2592000 }[span];
    rows = rows.map((r) => ({ b: Number(r.b), c: Number(r.c) }));
    const end = span === "all" ? (rows[rows.length - 1]?.b ?? Math.floor((Number(last) || Date.now() / 1000) / step) * step) : Math.floor(Date.now() / 1000 / step) * step;
    const start = span !== "all" ? end - secs + step : (rows[0]?.b ?? end);
    const by = new Map(rows.map((r) => [r.b, r.c]));
    const n = Math.min(400, Math.max(1, Math.round((end - start) / step) + 1));
    const buckets = [...Array(n)].map((_, i) => ({ b: start + i * step, c: by.get(start + i * step) || 0 }));
    const peak = Math.max(0, ...buckets.map((x) => x.c));
    const top = niceTop(peak);
    const approx = how !== "exact";
    // y scale: 0, the middle (when it is a whole number) and the top, with grid lines.
    const ticks = [0, top / 2, top].filter((v) => Number.isInteger(v));
    $("#ex-hist-y").innerHTML = ticks.map((v) => `<span style="bottom:${(100 * v) / top}%">${fmtQty(v)}</span>`).join("");
    $("#ex-hist-grid").innerHTML = ticks.filter((v) => v > 0).map((v) => `<i style="bottom:${(100 * v) / top}%"></i>`).join("");
    $("#ex-hist").innerHTML = buckets.map((x) => `<i style="height:${(100 * x.c) / top}%"></i>`).join("");
    $("#ex-hist").classList.toggle("approx", approx);
    const mode = how === "granules"
      ? `<span class="badge" title="Counted from the primary index (mergeTreeIndex): each granule of about 8,192 rows is spread over its time span. Fast on any range; bars are close but not exact.">≈ estimated from granules</span> <a href="#" id="ex-hist-toggle">count exactly</a>`
      : how === "sample"
        ? `<span class="badge" title="Counted on a sample of the table (SAMPLE ${fmtNum(SAMPLE_ROWS)}), each row weighted by its sample factor">≈ estimated from a 1/${fmtNum(Math.round(factor))} sample</span> <a href="#" id="ex-hist-toggle">count exactly</a>`
        : ui.histExact && (histMeta?.granules?.pk.has(timeCol) || histMeta?.sample)
          ? `exact counts · <a href="#" id="ex-hist-toggle" title="Estimate the histogram from the primary index or a sample when possible (faster on long ranges)">estimate when possible</a>`
          : "exact counts";
    $("#ex-hist-axis").innerHTML = `<span>${new Date(start * 1000).toLocaleString()}</span><span>rows per ${fmtSec(step)} · ${mode}</span><span>${new Date(end * 1000).toLocaleString()}</span>`;
    const tog = $("#ex-hist-toggle");
    if (tog) tog.onclick = async (e) => {
      e.preventDefault();
      ui.histExact = !ui.histExact;
      tog.textContent = "counting…";
      try { drawHist(await histogram()); } catch (err) { toast(err.message, true); }
    };
    // Hover: the whole column under the pointer counts, not just the bar, so
    // short bars are easy to hit.
    const plot = $("#ex-hist-plot"), tip = $("#ex-hist-tip"), bars = $("#ex-hist").children;
    let on = -1;
    const hide = () => { tip.hidden = true; if (on >= 0) bars[on]?.classList.remove("on"); on = -1; };
    plot.onmouseleave = hide;
    plot.onmousemove = (e) => {
      const r = plot.getBoundingClientRect();
      const i = Math.min(n - 1, Math.max(0, Math.floor(((e.clientX - r.left) / r.width) * n)));
      if (i !== on) {
        if (on >= 0) bars[on]?.classList.remove("on");
        bars[i]?.classList.add("on");
        on = i;
        const x = buckets[i];
        tip.innerHTML = `<b>${approx ? "≈ " : ""}${fmtNum(Math.round(x.c))}</b> rows<div class="muted">${esc(fmtBucket(x.b, step))}</div>`;
      }
      tip.hidden = false;
      const w = tip.offsetWidth, px = e.clientX - r.left;
      tip.style.left = `${Math.min(r.width - w / 2, Math.max(w / 2, px))}px`;
    };
  };

  // Top values (or numeric stats) of a column or dynamic field, for the current filter.
  const topValues = async (name) => {
    const f = rf.find((x) => x.name === name);
    // The subquery defines every dynamic field, so the WHERE box can use any of them.
    const inner = `SELECT ${ident(name)} AS v FROM (SELECT *${rf.length ? ", " + rfSelect().join(", ") : ""} FROM ${fq(db, t)} WHERE ${whereSQL()})`;
    const body = `<div id="tv" class="loading">Counting…</div>`;
    modal({ title: `${name}${f ? " (dynamic field)" : ""}`, body, wide: true, buttons: [{ label: "Close" }] });
    try {
      const [tv, st] = await Promise.all([
        sql(`SELECT ifNull(toString(v), '') AS value, count() AS c FROM (${inner} LIMIT 1000000) GROUP BY value ORDER BY c DESC LIMIT 20`),
        sql(`SELECT count() AS n, countIf(v IS NOT NULL AND toString(v) != '') AS filled, toString(minIf(v, toString(v) != '')) AS mn, toString(max(v)) AS mx,
               if(toTypeName(v) LIKE '%Int%' OR toTypeName(v) LIKE '%Float%' OR toTypeName(v) LIKE '%Decimal%', toString(round(avg(toFloat64OrNull(toString(v))), 2)), '') AS avg,
               if(toTypeName(v) LIKE '%Int%' OR toTypeName(v) LIKE '%Float%' OR toTypeName(v) LIKE '%Decimal%', toString(round(quantile(0.95)(toFloat64OrNull(toString(v))), 2)), '') AS p95
             FROM (${inner} LIMIT 1000000)`).catch(() => []),
      ]);
      const s = st[0] || {};
      const max = Math.max(1, ...tv.map((x) => x.c));
      $("#tv").className = "";
      $("#tv").innerHTML = `<div class="kpi-row">
          <div class="card"><div class="label">Rows looked at</div><div class="value">${fmtNum(s.n)}</div><div class="sub">first 1M matching rows</div></div>
          <div class="card"><div class="label">With a value</div><div class="value">${pct(s.filled, s.n).toFixed(1)}%</div><div class="sub">${fmtNum(s.filled)} not NULL or empty</div></div>
          <div class="card"><div class="label">Min / max</div><div class="value" style="font-size:15px">${esc(s.mn ?? "–")} / ${esc(s.mx ?? "–")}</div><div class="sub">${s.avg ? `avg ${esc(s.avg)} · p95 ${esc(s.p95)}` : ""}</div></div></div>
        <table class="feat"><thead><tr><th>Value</th><th class="num">Rows</th><th></th></tr></thead><tbody>${tv.map((x) => `<tr><td class="mono small">${x.value === "" ? '<span class="muted">(empty)</span>' : esc(x.value)}</td>
          <td class="num">${fmtNum(x.c)}</td><td style="width:40%"><div class="col-bar"><i style="width:${(100 * x.c) / max}%"></i></div></td></tr>`).join("")}</tbody></table>`;
    } catch (e) { $("#tv").className = "err-box"; $("#tv").textContent = e.message; }
  };

  // The dynamic field editor: template → expression → preview on 100 rows → save.
  const editField = (orig) => {
    const strCols = cols.filter((c) => /String/.test(c.type) && !/^Map/.test(c.type));
    const mapCols = cols.filter((c) => /^Map/.test(c.type));
    const f = orig ? { ...orig } : { name: "", expr: "", type: "", tpl: "regex", src: strCols.find((c) => /body|message|msg|log/i.test(c.name))?.name || strCols[0]?.name || cols[0].name, param: RF_TEMPLATES.regex.def };
    const p = modal({ title: orig ? `Edit dynamic field ${orig.name}` : "New dynamic field", wide: true, body: `
      <p class="muted small">A dynamic field is a ClickHouse expression evaluated when you search, like an Elasticsearch runtime field. It is saved with your preferences for
        <b>${esc(db)}.${esc(t)}</b> only: the table is not changed. Use its name in the WHERE box, as a column, or in Top values.</p>
      <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:12px">
        <div class="form-row"><label>Name</label><input type="text" id="rf-name" value="${esc(f.name)}" placeholder="latency_ms" spellcheck="false"></div>
        <div class="form-row"><label>Template</label><select id="rf-tpl">${Object.entries(RF_TEMPLATES).map(([k, v]) => `<option value="${k}" ${k === (f.tpl || "custom") ? "selected" : ""}>${esc(v.label)}</option>`).join("")}</select></div>
        <div class="form-row"><label>Type</label><select id="rf-type">${Object.entries(RF_TYPES).map(([k, v]) => `<option value="${k}" ${k === f.type ? "selected" : ""}>${esc(v)}</option>`).join("")}</select></div>
      </div>
      <div style="display:grid;grid-template-columns:1fr 2fr;gap:12px" id="rf-tplrow">
        <div class="form-row"><label>Source column</label><select id="rf-src"></select></div>
        <div class="form-row"><label id="rf-plabel">Pattern</label><input type="text" id="rf-param" value="${esc(f.param || "")}" spellcheck="false" style="font-family:var(--mono)"></div>
      </div>
      <div class="form-row"><label>Expression (ClickHouse SQL; edit freely)</label><textarea id="rf-expr" class="sql-editor" rows="3" spellcheck="false" style="min-height:70px">${esc(f.expr)}</textarea>
        <div class="muted small">Sent as <code id="rf-final"></code></div></div>
      <div class="toolbar"><button id="rf-preview">▶ Preview on 100 rows</button><span id="rf-stats" class="small"></span></div>
      <div id="rf-out"></div>`,
      buttons: [
        ...(orig ? [{ label: "Delete", cls: "danger", onClick: () => { rf = rf.filter((x) => x.name !== orig.name); saveRF(db, t, rf); shown.delete(orig.name); if (timeCol === orig.name) timeCol = pickTime(); drawTimePicker(); drawFields(); search(); } }] : []),
        { label: "Cancel" },
        { label: "Save field", cls: "primary", onClick: () => {
          const name = $("#rf-name").value.trim(), expr = $("#rf-expr").value.trim();
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) { toast("Name: letters, digits and _ only, not starting with a digit", true); return false; }
          if (cols.some((c) => c.name === name)) { toast(`${name} is already a column of the table`, true); return false; }
          if (rf.some((x) => x.name === name && x.name !== orig?.name)) { toast(`There is already a dynamic field ${name}`, true); return false; }
          if (!expr) { toast("Expression is empty", true); return false; }
          const nf = { name, expr, type: $("#rf-type").value, tpl: $("#rf-tpl").value, src: $("#rf-src").value, param: $("#rf-param").value };
          rf = orig ? rf.map((x) => (x.name === orig.name ? nf : x)) : [...rf, nf];
          saveRF(db, t, rf);
          if (orig && orig.name !== name) shown.delete(orig.name);
          shown.add(name);
          localStorage.setItem(colsKey(db, t), JSON.stringify([...shown]));
          if (!timeChoices().some((c) => c.name === timeCol)) timeCol = pickTime();
          drawTimePicker(); drawFields(); search();
        } },
      ] });
    const srcOptions = () => {
      const tpl = $("#rf-tpl").value;
      const list = tpl === "map" ? mapCols : tpl === "custom" ? cols : strCols;
      const cur = $("#rf-src").value || f.src;
      $("#rf-src").innerHTML = list.map((c) => `<option ${c.name === cur ? "selected" : ""}>${esc(c.name)}</option>`).join("") || `<option value="">(no suitable column)</option>`;
      $("#rf-tplrow").style.display = tpl === "custom" ? "none" : "grid";
      $("#rf-plabel").textContent = RF_TEMPLATES[tpl].param;
    };
    const rebuild = () => {
      const tpl = $("#rf-tpl").value;
      if (tpl !== "custom" && $("#rf-src").value) $("#rf-expr").value = RF_TEMPLATES[tpl].build($("#rf-src").value, $("#rf-param").value);
      final();
    };
    const final = () => { $("#rf-final").textContent = `${castExpr($("#rf-expr").value.trim() || "…", $("#rf-type").value)} AS ${$("#rf-name").value.trim() || "name"}`; };
    $("#rf-tpl").onchange = () => {
      const tpl = $("#rf-tpl").value;
      if (tpl !== "custom") $("#rf-param").value = RF_TEMPLATES[tpl].def;
      if (tpl === "map" && !$("#rf-name").value) $("#rf-name").value = "status_code";
      srcOptions(); rebuild();
    };
    $("#rf-src").onchange = rebuild;
    $("#rf-param").oninput = rebuild;
    $("#rf-expr").oninput = () => { $("#rf-tpl").value = "custom"; srcOptions(); final(); };
    $("#rf-type").onchange = final;
    $("#rf-name").oninput = final;
    $("#rf-preview").onclick = async () => {
      const expr = $("#rf-expr").value.trim();
      if (!expr) return;
      const src = $("#rf-tpl").value !== "custom" ? $("#rf-src").value : "";
      const e = castExpr(expr, $("#rf-type").value);
      $("#rf-out").innerHTML = `<div class="loading">Running…</div>`;
      try {
        const from = rf.length ? `(SELECT *, ${rfSelect().join(", ")} FROM ${fq(db, t)})` : fq(db, t);
        const rows = await sql(`SELECT ${src ? `${ident(src)} AS source, ` : ""}${e} AS value, toTypeName(${e}) AS type FROM ${from} WHERE ${timeCond() || "1"} ${timeCol ? `ORDER BY ${ident(timeCol)} DESC` : ""} LIMIT 100`);
        const hit = rows.filter((r) => r.value !== null && r.value !== "" && !(typeof r.value === "object" && !Object.keys(r.value).length)).length;
        $("#rf-stats").innerHTML = `<b>${hit}</b> of ${rows.length} rows have a value · result type <code>${esc(rows[0]?.type || "?")}</code>`;
        $("#rf-out").innerHTML = `<div class="table-wrap" style="max-height:40vh"><table class="result-table"><thead><tr>${src ? `<th>${esc(src)}</th>` : ""}<th>value</th></tr></thead><tbody>${rows.map((r) => `<tr>
          ${src ? `<td class="mono small" style="max-width:520px;overflow:hidden;text-overflow:ellipsis" title="${esc(typeof r.source === "object" ? JSON.stringify(r.source) : r.source)}">${esc(typeof r.source === "object" ? JSON.stringify(r.source) : r.source)}</td>` : ""}
          <td class="mono small">${r.value === null || r.value === "" ? '<span class="muted">—</span>' : `<b class="ex-rt">${esc(typeof r.value === "object" ? JSON.stringify(r.value) : r.value)}</b>`}</td></tr>`).join("")}</tbody></table></div>`;
      } catch (err) { $("#rf-stats").textContent = ""; $("#rf-out").innerHTML = `<div class="err-box">${esc(err.message)}</div>`; }
    };
    srcOptions();
    if (!orig) rebuild(); else final();
    return p;
  };

  $("#ex-add").onclick = () => editField(null);
  $("#ex-go").onclick = search;
  $("#ex-debug").onclick = debugQuery;
  $("#ex-where").onkeydown = (e) => { if (e.key === "Enter") search(); };
  $("#ex-range").onchange = search;
  $("#ex-time").onchange = () => {
    timeCol = $("#ex-time").value || null;
    localStorage.setItem(timeKey(), timeCol || "");
    drawTimePicker();
    if (timeCol) { shown.add(timeCol); localStorage.setItem(colsKey(db, t), JSON.stringify([...shown])); }
    drawFields();
    search();
  };
  $("#ex-limit").onchange = search;
  $("#ex-table").onchange = loadTable;
  $("#ex-table").onkeydown = (e) => { if (e.key === "Enter") loadTable(); };
  exploreTenantTools();
  if (await loadViewFromLink(query)) return;
  await loadTable();
}

// ---------------------------------------------------------------- boot

const PAGES = {
  fleet: { title: "Fleet", render: renderFleet },
  overview: { title: "Overview", render: renderOverview },
  explore: { title: "Explore", render: renderExplore },
  nodes: { title: "Nodes", render: renderNodes },
  tables: { title: "Databases & tables", render: renderTables },
  columns: { title: "Columns", render: renderColumns },
  parts: { title: "Parts", render: renderParts },
  replication: { title: "Replication", render: renderReplication },
  queries: { title: "Running queries", render: renderQueries },
  merges: { title: "Merges & mutations", render: renderMerges },
  ttl: { title: "TTL", render: renderTTL },
  querylog: { title: "Query log", render: renderQueryLog },
  console: { title: "SQL console", render: renderConsole },
  backups: { title: "Backups", render: renderBackups },
  rebalance: { title: "Rebalance shards", render: renderRebalance },
  settings: { title: "Settings", render: renderSettings },
  dashboards: { title: "Dashboards", render: renderDashboards },
  alerts: { title: "Alerts", render: renderAlerts },
  reports: { title: "Reports", render: renderReports },
  audit: { title: "Audit log", render: renderAudit },
};

async function boot() {
  const r = await raw("GET", "/api/config");
  state.config = r.data;
  $("#whoami").onclick = showWhoami;
  $("#prefs-btn").onclick = showSettings;
  if ($("#app-version")) $("#app-version").textContent = state.config.version ? "v" + state.config.version : "";
  const sel = $("#cluster");
  sel.innerHTML = state.config.clusters.map((c) => `<option value="${esc(c.name)}">${esc(c.name)}${c.description ? " — " + esc(c.description) : ""}</option>`).join("");
  sel.onchange = () => { state.cluster = state.config.clusters.find((c) => c.name === sel.value); state.topo = null; go(state.page); };
  window.addEventListener("hashchange", route);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("#modal").hidden) $("#modal [data-close]").click(); });
  await route();
  setInterval(refreshHealthPill, 30000);
}

boot();
