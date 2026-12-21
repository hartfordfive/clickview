// clickview tenant pages: Fleet, Dashboards, Alerts, Reports, Audit log, and
// the saved views of Explore. Loaded before app.js and uses its helpers
// (sql, raw, modal, renderTable…) at call time. All of them are free.
"use strict";

// tenantApi calls a tenant-feature JSON route and throws ApiError on failure.
async function tenantApi(method, path, body) {
  const r = await raw(method, path, body);
  if (!r.ok) throw new ApiError(r.status, r.data);
  // Older servers (and records saved before the fix) can send null for an empty list.
  const d = r.data;
  if (d && typeof d === "object") {
    for (const k of ["rules", "history", "channels", "reports", "views", "dashboards", "events", "clusters"]) if (d[k] === null) d[k] = [];
  }
  return d;
}
const ago = (t) => {
  if (!t || t.startsWith("0001")) return "–";
  const s = (Date.now() - new Date(t)) / 1000;
  return s < 0 ? "in " + fmtSec(-s) : fmtSec(s) + " ago";
};
const when = (t) => (!t || t.startsWith("0001") ? "–" : new Date(t).toLocaleString());
const isAdmin = () => role() === "admin";
const isOperator = () => role() === "admin" || role() === "operator";
const myName = () => state.config?.user || "local";
const mine = (owner) => isAdmin() || owner === myName();
const clusterOptions = (sel) => state.config.clusters.map((c) => `<option ${c.name === sel ? "selected" : ""}>${esc(c.name)}</option>`).join("");
// channelPicker is the "Send to" field: a dropdown of the channels set under
// tenant.channels in the config, and a chip for each one picked (× removes it).
// A picked channel that is no longer in the config keeps its chip, marked, so
// it can be removed.
const channelChip = (name, type) => `<span class="ch-chip" data-ch="${esc(name)}">${esc(name)}<span class="badge ${type ? "" : "warn"}">${esc(type || "not in config")}</span><button type="button" class="ch-x" title="Remove ${esc(name)}" aria-label="Remove ${esc(name)}">×</button></span>`;
const channelPicker = (channels, picked = []) => {
  if (!channels.length) return `<div class="ch-picker"><select disabled><option>No channels configured</option></select>
    <span class="muted small">Add Slack, email, PagerDuty, Alertmanager or webhook channels under <code>tenant.channels</code> in the config, then restart clickview.</span></div>`;
  const typeOf = Object.fromEntries(channels.map((c) => [c.name, c.type]));
  return `<div class="ch-picker"><span class="ch-chips">${picked.map((n) => channelChip(n, typeOf[n])).join("")}</span>
    <select class="ch-add" aria-label="Add a channel"><option value="">+ Add a channel…</option>${channels.map((c) =>
      `<option value="${esc(c.name)}" data-type="${esc(c.type)}" ${picked.includes(c.name) ? "disabled" : ""}>${esc(c.name)} (${esc(c.type)})</option>`).join("")}</select></div>`;
};
const pickedChannels = () => $$(".ch-chip").map((c) => c.dataset.ch);
document.addEventListener("change", (e) => {
  const sel = e.target.closest?.(".ch-add");
  if (!sel || !sel.value) return;
  const opt = sel.selectedOptions[0];
  sel.closest(".ch-picker").querySelector(".ch-chips").insertAdjacentHTML("beforeend", channelChip(opt.value, opt.dataset.type));
  opt.disabled = true;
  sel.value = "";
});
document.addEventListener("click", (e) => {
  const x = e.target.closest?.(".ch-x");
  if (!x) return;
  const chip = x.closest(".ch-chip");
  const opt = [...chip.closest(".ch-picker").querySelectorAll(".ch-add option")].find((o) => o.value === chip.dataset.ch);
  if (opt) opt.disabled = false;
  chip.remove();
});

// ---------------------------------------------------------------- fleet

async function renderFleet(el) {
  el.innerHTML = pageHead("Fleet", refreshControl("fleet"), "every cluster in this clickview, side by side") + `<div class="kpi-row" id="fl-cards"></div><div id="fl-table"></div>
    <p class="muted small">Each cluster is read through its remote_servers cluster (all nodes). Thresholds: disk over 85 %, more than 300 parts in a partition, a replica read-only or more than 5 minutes behind.</p>`;
  const load = async () => {
    const d = await tenantApi("GET", "/api/fleet");
    const rows = d.clusters;
    const level = (r) => {
      if (!r.ok || r.nodes_down) return "red";
      if ((r.disk_used_pct ?? 0) > 85 || r.max_parts_per_partition > 300 || r.replicas_readonly || r.max_replica_delay_seconds > 300) return "yellow";
      return "green";
    };
    const n = (c) => rows.filter((r) => level(r) === c).length;
    $("#fl-cards").innerHTML = `<div class="card"><div class="label">Clusters</div><div class="value">${rows.length}</div></div>
      <div class="card ${n("green") ? "green" : ""}"><div class="label">Healthy</div><div class="value">${n("green")}</div></div>
      <div class="card ${n("yellow") ? "yellow" : ""}"><div class="label">Need a look</div><div class="value">${n("yellow")}</div></div>
      <div class="card ${n("red") ? "red" : ""}"><div class="label">Down or degraded</div><div class="value">${n("red")}</div></div>`;
    renderTable($("#fl-table"), [
      { key: "cluster", label: "Cluster", html: (r) => `<a href="#/${encodeURIComponent(r.cluster)}/overview"><b>${esc(r.cluster)}</b></a>${r.description ? `<div class="sub">${esc(r.description)}</div>` : ""}` },
      { key: "_s", label: "Status", sort: (r) => ["red", "yellow", "green"].indexOf(level(r)), html: (r) => `<span class="pill ${level(r)}" title="${esc(r.error || "")}">${r.ok ? { red: "degraded", yellow: "check", green: "healthy" }[level(r)] : "unreachable"}</span>` },
      { key: "version", label: "Version", html: (r) => `<span class="mono small">${esc(r.version || "–")}</span>` },
      { key: "nodes", label: "Nodes", num: true, html: (r) => `${r.nodes}${r.nodes_down ? ` <span class="pill red">${r.nodes_down} down</span>` : ""}` },
      { key: "uptime_seconds", label: "Uptime", num: true, html: (r) => (r.ok ? fmtSec(r.uptime_seconds) : "–") },
      { key: "disk_used_pct", label: "Fullest disk", num: true, html: (r) => (r.disk_used_pct == null ? "–" : bar(r.disk_used_pct, 75, 85)) },
      { key: "running_queries", label: "Running", num: true, html: (r) => fmtNum(r.running_queries) },
      { key: "max_parts_per_partition", label: "Max parts / partition", num: true, html: (r) => `<span class="${r.max_parts_per_partition > 300 ? "pill yellow" : ""}">${fmtNum(r.max_parts_per_partition)}</span>` },
      { key: "max_replica_delay_seconds", label: "Replication", num: true, html: (r) => `${r.max_replica_delay_seconds ? fmtSec(r.max_replica_delay_seconds) + " behind" : "in sync"}<div class="sub">${fmtNum(r.replication_queue)} queued${r.replicas_readonly ? ` · <b style="color:var(--red)">${r.replicas_readonly} read-only</b>` : ""}</div>` },
      { key: "errors_1h", label: "Failed queries (1 h)", num: true, html: (r) => (r.errors_1h == null ? "–" : fmtNum(r.errors_1h)) },
    ], rows, { sortKey: "_s", sortDir: 1, empty: "No clusters" });
  };
  startAutoRefresh("fleet", load);
  await load();
}

// ---------------------------------------------------------------- explore: saved views

// exploreTenantTools adds "Views" and "Alert on this search" to Explore.
function exploreTenantTools() {
  const box = $("#ex-tenant");
  if (!box) return;
  box.innerHTML = `<button id="ex-views">☆ Views</button>` +
    `<button id="ex-alert" title="Create an alert that counts the rows matching this search">🔔 Alert…</button>`;
  $("#ex-views").onclick = () => showViews();
  $("#ex-alert").onclick = () => alertFromSearch();
}

// currentSearch reads what Explore shows from what it keeps in this browser.
function currentSearch() {
  const table = $("#ex-table").value.trim();
  const [db, t] = table.split(/\.(.*)/s);
  let columns = [];
  try { columns = JSON.parse(localStorage.getItem(colsKey(db, t)) || "[]"); } catch (_) { /* none */ }
  return {
    table, db, t, columns, dynamic_fields: loadRF(db, t),
    where: $("#ex-where").value.trim(), range: $("#ex-range").value,
    time_field: localStorage.getItem(`clickview.time.${state.cluster.name}.${db}.${t}`) ?? ($("#ex-time").value || ""),
  };
}

// openView writes a view's settings where Explore reads them, then opens it.
function openView(v) {
  const [db, t] = v.table.split(/\.(.*)/s);
  saveRF(db, t, v.dynamic_fields || []);
  if (v.columns?.length) localStorage.setItem(colsKey(db, t), JSON.stringify(v.columns));
  localStorage.setItem(`clickview.time.${state.cluster.name}.${db}.${t}`, v.time_field || "");
  prefs.set(`explore.where:${state.cluster.name}.${db}.${t}`, v.where || "");
  exploreUI.where = v.where || "";
  if (v.range) exploreUI.range = v.range;
  const target = `#/${encodeURIComponent(state.cluster.name)}/explore?table=${encodeURIComponent(v.table)}&view=${encodeURIComponent(v.id)}`;
  if (location.hash === target) route(); else location.hash = target;
}

async function showViews() {
  const d = await tenantApi("GET", `/api/views?cluster=${encodeURIComponent(state.cluster.name)}`);
  const cur = currentSearch();
  const list = d.views.map((v) => `<tr><td><a href="#" data-open="${esc(v.id)}"><b>${esc(v.name)}</b></a><div class="sub mono">${esc(v.table)}${v.where ? " · " + esc(v.where) : ""}</div></td>
    <td>${v.shared ? '<span class="pill green">tenant</span>' : '<span class="pill">private</span>'}</td><td class="small">${esc(v.owner)}</td>
    <td class="actions nowrap"><button class="sm" data-link="${esc(v.id)}" title="Copy a link to this view">Link</button>${mine(v.owner) ? `<button class="sm danger" data-del="${esc(v.id)}">Delete</button>` : ""}</td></tr>`).join("");
  const p = modal({ title: "Saved views", wide: true, body: `
    <div class="table-wrap" style="max-height:45vh"><table><thead><tr><th>View</th><th>Shared</th><th>Owner</th><th></th></tr></thead>
      <tbody>${list || `<tr><td colspan="4" class="empty">No saved views on ${esc(state.cluster.name)} yet</td></tr>`}</tbody></table></div>
    <h4 style="margin-top:16px">Save what you see now</h4>
    <div class="toolbar"><input type="text" id="vw-name" placeholder="Name, e.g. Checkout errors" style="flex:1">
      <label class="check"><input type="checkbox" id="vw-shared" checked> share with the tenant</label><button class="primary" id="vw-save">Save view</button></div>
    <p class="muted small mono">${esc(cur.table)} · ${esc(cur.range)} · ${esc(cur.where || "no filter")} · ${cur.dynamic_fields.length} dynamic field(s), ${cur.columns.length} column(s)</p>`,
    buttons: [{ label: "Close" }] });
  $$("[data-open]").forEach((a) => (a.onclick = (e) => { e.preventDefault(); $("#modal [data-close]").click(); openView(d.views.find((v) => v.id === a.dataset.open)); }));
  $$("[data-link]").forEach((b) => (b.onclick = () => {
    const v = d.views.find((x) => x.id === b.dataset.link);
    navigator.clipboard?.writeText(`${location.origin}/#/${encodeURIComponent(state.cluster.name)}/explore?table=${encodeURIComponent(v.table)}&view=${v.id}`);
    toast("Link copied");
  }));
  $$("[data-del]").forEach((b) => (b.onclick = async () => {
    try { await tenantApi("DELETE", `/api/views/${b.dataset.del}`); toast("View deleted"); $("#modal [data-close]").click(); showViews(); } catch (e) { toast(e.message, true); }
  }));
  $("#vw-save").onclick = async () => {
    const name = $("#vw-name").value.trim();
    if (!name) return toast("Give the view a name", true);
    try {
      await tenantApi("POST", "/api/views", { name, cluster: state.cluster.name, table: cur.table, where: cur.where, range: cur.range, time_field: cur.time_field || "", columns: cur.columns, dynamic_fields: cur.dynamic_fields, shared: $("#vw-shared").checked });
      toast(`Saved “${name}”`);
      $("#modal [data-close]").click();
    } catch (e) { toast(e.message, true); }
  };
  return p;
}

// loadViewFromLink applies ?view=<id> when someone opens a shared link.
async function loadViewFromLink(query) {
  const id = query.get("view");
  if (!id || state._viewApplied === id) return false;
  const d = await tenantApi("GET", `/api/views?cluster=${encodeURIComponent(state.cluster.name)}`).catch(() => null);
  const v = d?.views.find((x) => x.id === id);
  if (!v) { toast("That view no longer exists or is private", true); return false; }
  state._viewApplied = id;
  openView(v);
  return true;
}

// ---------------------------------------------------------------- alerts

// Templates read every node through the remote cluster (S() from app.js).
const ALERT_TEMPLATES = () => [
  { name: "Replication lag", sql: `SELECT max(absolute_delay) FROM ${S("replicas")}`, op: ">", threshold: 300, note: "A replica is more than 5 minutes behind. Check the Replication page." },
  { name: "Read-only replicas", sql: `SELECT countIf(is_readonly) FROM ${S("replicas")}`, op: ">", threshold: 0, note: "Usually Keeper is unreachable from that node." },
  { name: "Too many parts in a partition", sql: `SELECT max(c) FROM (SELECT count() AS c FROM ${S("parts")} WHERE active GROUP BY hostName(), database, table, partition_id)`, op: ">", threshold: 300, note: "Inserts are too small or too frequent; ClickHouse slows inserts at 1000 and refuses them at 3000." },
  { name: "Disk almost full", sql: `SELECT max(1 - free_space / total_space) * 100 FROM ${S("disks")} WHERE total_space > 0`, op: ">", threshold: 85, note: "Percent used on the fullest disk of any node." },
  { name: "Failed queries", sql: `SELECT count() FROM ${S("query_log")} WHERE event_time > now() - INTERVAL 5 MINUTE AND type IN ('ExceptionBeforeStart', 'ExceptionWhileProcessing') AND is_initial_query`, op: ">", threshold: 20, note: "Failed queries in the last 5 minutes." },
  { name: "Stuck mutations", sql: `SELECT count() FROM ${S("mutations")} WHERE NOT is_done AND create_time < now() - INTERVAL 1 HOUR`, op: ">", threshold: 0, note: "A mutation has run for more than an hour. See Merges & mutations." },
  { name: "Custom query", sql: "SELECT count() FROM db.table WHERE …", op: ">", threshold: 0, note: "" },
];

function alertFromSearch() {
  const s = currentSearch();
  if (!s.db) return;
  const rf = s.dynamic_fields.map((f) => `${castExpr(f.expr, f.type)} AS ${ident(f.name)}`);
  const time = s.time_field ? `${ident(s.time_field)} >= now() - INTERVAL 5 MINUTE` : "";
  const where = [time, s.where ? `(${s.where})` : ""].filter(Boolean).join(" AND ") || "1";
  const q = `${rf.length ? "WITH " + rf.join(", ") + "\n" : ""}SELECT count() FROM ${fq(s.db, s.t)}\nWHERE ${where}`;
  editAlert({ name: `${s.t}: ${s.where || "rows"}`.slice(0, 80), cluster: state.cluster.name, sql: q, op: ">", threshold: 0, every_seconds: 300, for: 1, channels: [], enabled: true,
    note: `Rows matching the Explore search on ${s.table} in the last 5 minutes.` });
}

async function editAlert(rule, after) {
  const d = await tenantApi("GET", "/api/alerts");
  const isNew = !rule?.id;
  const r = { cluster: state.cluster.name, op: ">", threshold: 0, every_seconds: 60, for: 1, channels: [], enabled: true, notify_errors: false, ...(rule || {}) };
  const tpls = ALERT_TEMPLATES();
  const every = [30, 60, 300, 900, 3600];
  await modal({ title: isNew ? "New alert" : `Edit alert · ${r.name}`, wide: true, body: `
    ${isNew && !rule?.sql ? `<div class="form-row"><label>Start from</label><select id="al-tpl">${tpls.map((t, i) => `<option value="${i}">${esc(t.name)}</option>`).join("")}</select></div>` : ""}
    <div style="display:grid;grid-template-columns:2fr 1fr;gap:12px">
      <div class="form-row"><label>Name</label><input type="text" id="al-name" value="${esc(r.name || "")}"></div>
      <div class="form-row"><label>Cluster</label><select id="al-cluster">${clusterOptions(r.cluster)}</select></div></div>
    <div class="form-row"><label>Query: the first column of the first row is the value</label><textarea id="al-sql" class="sql-editor" style="min-height:110px" spellcheck="false">${esc(r.sql || "")}</textarea></div>
    <div style="display:grid;grid-template-columns:repeat(4,1fr);gap:12px">
      <div class="form-row"><label>Fire when the value is</label><select id="al-op">${[">", ">=", "<", "<=", "=", "!="].map((o) => `<option ${o === r.op ? "selected" : ""}>${o}</option>`).join("")}</select></div>
      <div class="form-row"><label>Threshold</label><input type="number" id="al-thr" value="${r.threshold}" step="any"></div>
      <div class="form-row"><label>Check every</label><select id="al-every">${every.map((s) => `<option value="${s}" ${s === r.every_seconds ? "selected" : ""}>${fmtSec(s)}</option>`).join("")}</select></div>
      <div class="form-row"><label>For (checks in a row)</label><input type="number" id="al-for" min="1" max="20" value="${r.for}"></div></div>
    <div class="form-row"><label>Send to</label><div>${channelPicker(d.channels || [], r.channels)}</div></div>
    <div class="form-row"><label>Note sent with the alert (runbook, owner…)</label><input type="text" id="al-note" value="${esc(r.note || "")}"></div>
    <div class="toolbar"><label class="check"><input type="checkbox" id="al-on" ${r.enabled ? "checked" : ""}> enabled</label>
      <label class="check"><input type="checkbox" id="al-err" ${r.notify_errors ? "checked" : ""}> also notify when the query fails</label>
      <span class="spacer"></span><button id="al-test">Test the query</button></div><div id="al-out" class="small"></div>`,
    buttons: [{ label: "Cancel" }, { label: isNew ? "Create alert" : "Save", cls: "primary", onClick: async () => {
      const body = form();
      try { await tenantApi(isNew ? "POST" : "PUT", isNew ? "/api/alerts" : `/api/alerts/${r.id}`, body); toast(isNew ? "Alert created" : "Alert saved"); after?.(); }
      catch (e) { toast(e.message, true); return false; }
    } }] });
  function form() {
    return { name: $("#al-name").value, cluster: $("#al-cluster").value, sql: $("#al-sql").value, op: $("#al-op").value, threshold: Number($("#al-thr").value),
      every_seconds: Number($("#al-every").value), for: Number($("#al-for").value), channels: pickedChannels(), enabled: $("#al-on").checked, notify_errors: $("#al-err").checked, note: $("#al-note").value };
  }
}
// The modal's handlers are set after its HTML is in place.
document.addEventListener("change", (e) => {
  if (e.target.id !== "al-tpl") return;
  const t = ALERT_TEMPLATES()[e.target.value];
  $("#al-name").value = t.name; $("#al-sql").value = t.sql; $("#al-op").value = t.op; $("#al-thr").value = t.threshold; $("#al-note").value = t.note;
});
document.addEventListener("click", async (e) => {
  if (e.target.id !== "al-test") return;
  const out = $("#al-out");
  out.innerHTML = `<span class="muted">Running…</span>`;
  try {
    const r = await tenantApi("POST", "/api/alerts/preview", { cluster: $("#al-cluster").value, sql: $("#al-sql").value, op: $("#al-op").value, threshold: Number($("#al-thr").value) });
    out.innerHTML = r.error ? `<div class="err-box">${esc(r.error)}</div>`
      : `Value now: <b>${esc(r.value)}</b> → ${r.would_fire ? '<span class="pill red">would fire</span>' : '<span class="pill green">OK</span>'}`;
  } catch (err) { out.innerHTML = `<div class="err-box">${esc(err.message)}</div>`; }
});

async function renderAlerts(el, query) {
  el.innerHTML = pageHead("Alerts", `${refreshControl("alerts")}<button class="primary" id="al-new" ${isOperator() ? "" : 'disabled title="Viewers cannot create alerts"'}>+ New alert</button>`) +
    `<div class="kpi-row" id="al-cards"></div><div id="al-table"></div><h2 style="margin-top:20px">History</h2><div id="al-hist"></div>`;
  const ST = { ok: ["green", "OK"], pending: ["yellow", "pending"], firing: ["red", "FIRING"], error: ["yellow", "error"] };
  const load = async () => {
    const d = await tenantApi("GET", "/api/alerts");
    const st = (r) => (r.enabled ? d.states[r.id]?.state || "ok" : "off");
    const count = (s) => (d.rules || []).filter((r) => st(r) === s).length;
    $("#al-cards").innerHTML = `<div class="card ${count("firing") ? "red" : "green"}"><div class="label">Firing</div><div class="value">${count("firing")}</div></div>
      <div class="card ${count("pending") ? "yellow" : ""}"><div class="label">Pending</div><div class="value">${count("pending")}</div></div>
      <div class="card ${count("error") ? "yellow" : ""}"><div class="label">Query errors</div><div class="value">${count("error")}</div></div>
      <div class="card"><div class="label">Rules</div><div class="value">${(d.rules || []).length}</div><div class="sub">${count("off")} disabled · ${(d.channels || []).length} channel(s)</div></div>`;
    renderTable($("#al-table"), [
      { key: "_st", label: "State", sort: (r) => ["firing", "error", "pending", "ok", "off"].indexOf(st(r)), html: (r) => { const s = st(r); const [c, l] = ST[s] || ["", "disabled"]; return `<span class="pill ${c}" title="${esc(d.states[r.id]?.error || "")}">${l}</span>${s !== "off" && d.states[r.id] ? `<div class="sub">since ${ago(d.states[r.id].since)}</div>` : ""}`; } },
      { key: "name", label: "Alert", html: (r) => `<b>${esc(r.name)}</b><div class="sub mono trunc" style="max-width:420px" title="${esc(r.sql)}">${esc(r.sql)}</div>` },
      { key: "cluster", label: "Cluster", html: (r) => `<span class="nowrap">${esc(r.cluster)}</span>` },
      { key: "_v", label: "Value / condition", nosort: true, html: (r) => `<b>${d.states[r.id]?.value ?? "–"}</b> <span class="muted">${esc(r.op)} ${esc(r.threshold)}</span><div class="sub">every ${fmtSec(r.every_seconds)}${r.for > 1 ? `, ${r.for}× in a row` : ""}</div>` },
      { key: "_last", label: "Checked", nosort: true, html: (r) => `<span class="small">${ago(d.states[r.id]?.last_eval)}</span>` },
      { key: "channels", label: "Sends to", nosort: true, html: (r) => (r.channels || []).map((c) => `<span class="badge">${esc(c)}</span>`).join("") || '<span class="muted small">nobody</span>' },
      { key: "owner", label: "Owner" },
      { key: "_a", label: "", nosort: true, cls: "actions", html: (r) => mine(r.owner) ? `<button class="sm" data-edit="${r.id}">Edit</button><button class="sm" data-test="${r.id}" ${(r.channels || []).length ? "" : "disabled"}>Test send</button><button class="sm danger" data-del="${r.id}">Delete</button>` : "" },
    ], d.rules, { sortKey: "_st", empty: "No alerts yet. Start from a template: replication lag, disk, too many parts, failed queries…" });
    renderTable($("#al-hist"), [
      { key: "time", label: "When", html: (h) => `<span class="small nowrap">${when(h.time)}</span>` },
      { key: "name", label: "Alert" },
      { key: "_c", label: "Change", nosort: true, html: (h) => `<span class="pill ${(ST[h.from] || [""])[0]}">${esc(h.from)}</span> → <span class="pill ${(ST[h.to] || [""])[0]}">${esc(h.to)}</span>` },
      { key: "value", label: "Value", num: true, html: (h) => esc(h.value ?? "–") },
      { key: "notified", label: "Notification", nosort: true, html: (h) => (h.notified ? `<span class="small" style="color:var(--red)">${esc(h.notified)}</span>` : '<span class="muted small">sent / none needed</span>') },
    ], d.history, { sortKey: "_none", limit: 100, empty: "Nothing has fired yet" });
    $$("[data-edit]").forEach((b) => (b.onclick = () => editAlert(d.rules.find((r) => r.id === b.dataset.edit), load)));
    $$("[data-test]").forEach((b) => (b.onclick = async () => { try { const r = await tenantApi("POST", `/api/alerts/${b.dataset.test}/test-notify`); toast("Test sent to " + r.sent.join(", ")); } catch (e) { toast(e.message, true); } }));
    $$("[data-del]").forEach((b) => (b.onclick = async () => {
      const r = d.rules.find((x) => x.id === b.dataset.del);
      if (!(await confirmDialog("Delete alert", `<p>Delete <b>${esc(r.name)}</b>? Its history stays.</p>`, "Delete"))) return;
      try { await tenantApi("DELETE", `/api/alerts/${r.id}`); load(); } catch (e) { toast(e.message, true); }
    }));
  };
  $("#al-new").onclick = () => editAlert(null, load);
  startAutoRefresh("alerts", load);
  await load();
}

// ---------------------------------------------------------------- reports

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
function describeSchedule(s) {
  return { hourly: `every hour at :${String(s.minute || 0).padStart(2, "0")}`, daily: `every day at ${s.at}`, weekly: `every ${WEEKDAYS[s.weekday || 0]} at ${s.at}`, monthly: `on day ${s.day} at ${s.at}` }[s.every] + (s.every !== "hourly" ? ` ${s.timezone || "UTC"}` : "");
}

async function editReport(rep, after) {
  const d = await tenantApi("GET", "/api/reports");
  const isNew = !rep?.id;
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const r = { cluster: state.cluster.name, max_rows: 10000, enabled: true, channels: [], schedule: { every: "weekly", at: "08:00", weekday: 1, day: 1, minute: 0, timezone: tz },
    sql: `SELECT database, table, count() AS parts, sum(rows) AS rows, formatReadableSize(sum(bytes_on_disk)) AS size\nFROM ${S1("parts")}\nWHERE active\nGROUP BY database, table\nORDER BY sum(bytes_on_disk) DESC\nLIMIT 50`, ...(rep || {}) };
  const s = r.schedule;
  await modal({ title: isNew ? "New report" : `Edit report · ${r.name}`, wide: true, body: `
    <div style="display:grid;grid-template-columns:2fr 1fr;gap:12px">
      <div class="form-row"><label>Name</label><input type="text" id="rp-name" value="${esc(r.name || "")}" placeholder="Biggest tables, weekly"></div>
      <div class="form-row"><label>Cluster</label><select id="rp-cluster">${clusterOptions(r.cluster)}</select></div></div>
    <div class="form-row"><label>Query (read-only; the result is sent as CSV)</label><textarea id="rp-sql" class="sql-editor" style="min-height:130px" spellcheck="false">${esc(r.sql)}</textarea></div>
    <div style="display:grid;grid-template-columns:repeat(5,1fr);gap:12px">
      <div class="form-row"><label>Send</label><select id="rp-every">${["hourly", "daily", "weekly", "monthly"].map((e) => `<option ${e === s.every ? "selected" : ""}>${e}</option>`).join("")}</select></div>
      <div class="form-row" data-for="daily weekly monthly"><label>At</label><input type="time" id="rp-at" value="${esc(s.at || "08:00")}"></div>
      <div class="form-row" data-for="weekly"><label>On</label><select id="rp-wd">${WEEKDAYS.map((w, i) => `<option value="${i}" ${i === s.weekday ? "selected" : ""}>${w}</option>`).join("")}</select></div>
      <div class="form-row" data-for="monthly"><label>Day of month</label><input type="number" id="rp-day" min="1" max="28" value="${s.day || 1}"></div>
      <div class="form-row" data-for="hourly"><label>Minute</label><input type="number" id="rp-min" min="0" max="59" value="${s.minute || 0}"></div>
      <div class="form-row" data-for="daily weekly monthly"><label>Time zone</label><input type="text" id="rp-tz" value="${esc(s.timezone || tz)}"></div></div>
    <div class="form-row"><label>Send to</label><div>${channelPicker((d.channels || []).filter((c) => c.type !== "pagerduty" && c.type !== "alertmanager"), r.channels)}</div></div>
    <div class="toolbar"><label class="check"><input type="checkbox" id="rp-on" ${r.enabled ? "checked" : ""}> enabled</label>
      <label class="check">at most <input type="number" id="rp-max" value="${r.max_rows}" min="1" max="100000" style="width:90px"> rows</label>
      <span class="spacer"></span><button id="rp-preview">Preview</button></div><div id="rp-out"></div>`,
    buttons: [{ label: "Cancel" }, { label: isNew ? "Create report" : "Save", cls: "primary", onClick: async () => {
      const body = { name: $("#rp-name").value, cluster: $("#rp-cluster").value, sql: $("#rp-sql").value, channels: pickedChannels(), enabled: $("#rp-on").checked, max_rows: Number($("#rp-max").value),
        schedule: { every: $("#rp-every").value, at: $("#rp-at").value, weekday: Number($("#rp-wd").value), day: Number($("#rp-day").value), minute: Number($("#rp-min").value), timezone: $("#rp-tz").value.trim() } };
      try { await tenantApi(isNew ? "POST" : "PUT", isNew ? "/api/reports" : `/api/reports/${r.id}`, body); toast(isNew ? "Report created" : "Report saved"); after?.(); }
      catch (e) { toast(e.message, true); return false; }
    } }] });
}
document.addEventListener("change", (e) => { if (e.target.id === "rp-every") showScheduleFields(); });
function showScheduleFields() {
  const ev = $("#rp-every")?.value;
  $$("[data-for]").forEach((f) => (f.style.display = f.dataset.for.split(" ").includes(ev) ? "" : "none"));
}
new MutationObserver(() => { if ($("#rp-every")) showScheduleFields(); }).observe(document.getElementById("modal") || document.body, { childList: true, subtree: true });
document.addEventListener("click", async (e) => {
  if (e.target.id !== "rp-preview") return;
  const out = $("#rp-out");
  out.innerHTML = `<div class="loading">Running…</div>`;
  try {
    const r = await raw("POST", `/api/clusters/${encodeURIComponent($("#rp-cluster").value)}/query`, { sql: `SELECT * FROM (${$("#rp-sql").value.replace(/;\s*$/, "")}) LIMIT 20` });
    if (!r.ok) throw new ApiError(r.status, r.data);
    const rows = r.data.data;
    const box = document.createElement("div");
    out.innerHTML = `<p class="muted small">First ${rows.length} rows of what would be sent:</p>`;
    out.appendChild(box);
    renderTable(box, (r.data.meta || []).map((m) => ({ key: m.name, label: esc(m.name), html: (x) => esc(typeof x[m.name] === "object" ? JSON.stringify(x[m.name]) : x[m.name]) })), rows, { sortKey: "_none", tableCls: "result-table" });
  } catch (err) { out.innerHTML = `<div class="err-box">${esc(err.message)}</div>`; }
});

async function renderReports(el) {
  el.innerHTML = pageHead("Reports", `<button class="primary" id="rp-new" ${isOperator() ? "" : 'disabled title="Viewers cannot create reports"'}>+ New report</button>`) +
    `<div id="rp-table"></div><p class="muted small">Reports run a read-only query on a schedule and send the result as a CSV file by email, or a preview to Slack or a webhook. Channels are set under <code>tenant.channels</code> in the config.</p>`;
  const load = async () => {
    const d = await tenantApi("GET", "/api/reports");
    renderTable($("#rp-table"), [
      { key: "name", label: "Report", html: (r) => `<b>${esc(r.name)}</b><div class="sub mono trunc" style="max-width:420px" title="${esc(r.sql)}">${esc(r.sql.split("\n")[0])}</div>` },
      { key: "cluster", label: "Cluster", html: (r) => `<span class="nowrap">${esc(r.cluster)}</span>` },
      { key: "_s", label: "Schedule", nosort: true, html: (r) => `${esc(describeSchedule(r.schedule))}${r.enabled ? `<div class="sub">next ${when(r.next_run)}</div>` : '<div class="sub">disabled</div>'}` },
      { key: "channels", label: "Sends to", nosort: true, html: (r) => (r.channels || []).map((c) => `<span class="badge">${esc(c)}</span>`).join("") },
      { key: "last_run", label: "Last run", html: (r) => r.last_status ? `<span class="pill ${r.last_status === "ok" ? "green" : "red"}" title="${esc(r.last_error || "")}">${esc(r.last_status)}</span> <span class="small">${ago(r.last_run)}</span>${r.last_status === "ok" ? `<div class="sub">${fmtNum(r.last_rows)} row${r.last_rows === 1 ? "" : "s"}</div>` : `<div class="sub" style="color:var(--red)">${esc(r.last_error)}</div>`}` : '<span class="muted small">never</span>' },
      { key: "owner", label: "Owner" },
      { key: "_a", label: "", nosort: true, cls: "actions", html: (r) => `${isOperator() ? `<button class="sm" data-run="${r.id}">Send now</button>` : ""}${mine(r.owner) ? `<button class="sm" data-edit="${r.id}">Edit</button><button class="sm danger" data-del="${r.id}">Delete</button>` : ""}` },
    ], d.reports, { sortKey: "name", empty: "No reports yet. Example: the 50 biggest tables, every Monday at 08:00, to the DBA mailing list." });
    $$("[data-edit]").forEach((b) => (b.onclick = () => editReport(d.reports.find((r) => r.id === b.dataset.edit), load)));
    $$("[data-run]").forEach((b) => (b.onclick = async () => { b.disabled = true; try { const r = await tenantApi("POST", `/api/reports/${b.dataset.run}/run`); toast(`Sent ${fmtNum(r.last_rows)} rows`); } catch (e) { toast(e.message, true); } load(); }));
    $$("[data-del]").forEach((b) => (b.onclick = async () => {
      const r = d.reports.find((x) => x.id === b.dataset.del);
      if (!(await confirmDialog("Delete report", `<p>Delete <b>${esc(r.name)}</b>?</p>`, "Delete"))) return;
      try { await tenantApi("DELETE", `/api/reports/${r.id}`); load(); } catch (e) { toast(e.message, true); }
    }));
  };
  $("#rp-new").onclick = () => editReport(null, load);
  await load();
}

// ---------------------------------------------------------------- audit log

// persisted() is in app.js, loaded after this file: create on first use.
let auditPrefs;
const auditUI = () => (auditPrefs ||= persisted("audit", { range: "7d", user: "", action: "", outcome: "", text: "" }));
const AUDIT_ACTIONS = { "": "all actions", sql: "SQL (changes)", "query.kill": "killed queries", "mutation.kill": "killed mutations", login: "failed logins", alert: "alerts", report: "reports", view: "views", dashboard: "dashboards", audit: "audit log reads" };

async function renderAudit(el) {
  const ui = auditUI();
  if (!isAdmin()) { el.innerHTML = pageHead("Audit log") + `<div class="err-box">Only admins can read the audit log.</div>`; return; }
  el.innerHTML = pageHead("Audit log", `<a class="button" id="au-csv" href="#">⤓ Export CSV</a>`, "who changed what, on every cluster") + `
    <div class="toolbar">
      <select id="au-range">${["24h", "7d", "30d", "90d"].map((r) => `<option ${r === ui.range ? "selected" : ""} value="${r}">last ${r}</option>`).join("")}</select>
      <select id="au-action">${Object.entries(AUDIT_ACTIONS).map(([k, v]) => `<option value="${k}" ${k === ui.action ? "selected" : ""}>${v}</option>`).join("")}</select>
      <select id="au-outcome">${["", "ok", "refused", "error"].map((o) => `<option value="${o}" ${o === ui.outcome ? "selected" : ""}>${o || "any outcome"}</option>`).join("")}</select>
      <input type="search" id="au-user" placeholder="user" value="${esc(ui.user)}" style="min-width:120px;width:140px">
      <input type="search" id="au-text" placeholder="Search statements, query ids, names…" value="${esc(ui.text)}" style="flex:1">
    </div><div class="kpi-row" id="au-cards"></div><div id="au-table"></div><p class="muted small" id="au-note"></p>`;
  const params = () => {
    const secs = { "24h": 86400, "7d": 604800, "30d": 2592000, "90d": 7776000 }[ui.range];
    const p = new URLSearchParams({ from: new Date(Date.now() - secs * 1000).toISOString().replace(/\.\d+Z$/, "Z"), limit: "2000" });
    for (const k of ["user", "action", "outcome", "text"]) if (ui[k]) p.set(k, ui[k]);
    return p;
  };
  const load = async () => {
    const d = await tenantApi("GET", "/api/audit?" + params());
    const ev = d.events;
    const users = new Set(ev.map((e) => e.user));
    $("#au-cards").innerHTML = `<div class="card"><div class="label">Events</div><div class="value">${fmtNum(ev.length)}</div><div class="sub">${ev.length >= 2000 ? "first 2,000 shown" : "last " + ui.range}</div></div>
      <div class="card"><div class="label">People</div><div class="value">${users.size}</div></div>
      <div class="card ${ev.some((e) => e.outcome === "refused") ? "yellow" : ""}"><div class="label">Refused</div><div class="value">${fmtNum(ev.filter((e) => e.outcome === "refused").length)}</div><div class="sub">role, read-only or bad login</div></div>
      <div class="card ${ev.some((e) => e.outcome === "error") ? "red" : ""}"><div class="label">Failed</div><div class="value">${fmtNum(ev.filter((e) => e.outcome === "error").length)}</div></div>`;
    renderTable($("#au-table"), [
      { key: "time", label: "When", html: (e) => `<span class="small nowrap" title="${esc(e.time)}">${when(e.time)}</span>` },
      { key: "user", label: "Who", html: (e) => `<b>${esc(e.user)}</b><div class="sub nowrap">${esc([e.role, e.remote].filter(Boolean).join(" · "))}</div>` },
      { key: "cluster", label: "Cluster", html: (e) => `<span class="nowrap">${esc(e.cluster || "–")}</span>` },
      { key: "action", label: "Action", html: (e) => `<span class="badge" style="margin:0">${esc(e.action)}</span>` },
      { key: "target", label: "What", html: (e) => `<span class="mono small trunc" style="display:inline-block;max-width:520px" title="${esc(e.target)}">${esc(e.target)}</span>` },
      { key: "outcome", label: "Result", html: (e) => `<span class="pill ${{ ok: "green", refused: "yellow", error: "red" }[e.outcome] || ""}" title="${esc(e.message || "")}">${esc(e.outcome)}</span>${e.message ? `<div class="sub trunc" style="max-width:260px" title="${esc(e.message)}">${esc(e.message)}</div>` : ""}` },
    ], ev, { sortKey: "_none", limit: 1000, empty: "Nothing recorded for these filters" });
    $("#au-note").textContent = `Kept for ${d.retention_days} days under tenant.data_dir/audit (one JSON-lines file per day). Page queries and reads are not recorded unless tenant.audit.log_reads is set.`;
  };
  const set = (k) => (e) => { ui[k] = e.target.value.trim(); load(); };
  $("#au-range").onchange = set("range"); $("#au-action").onchange = set("action"); $("#au-outcome").onchange = set("outcome");
  $("#au-user").onchange = set("user"); $("#au-text").onchange = set("text");
  $("#au-csv").onclick = (e) => { e.preventDefault(); const p = params(); p.set("format", "csv"); location.href = "/api/audit?" + p; };
  await load();
}

// ---------------------------------------------------------------- dashboards

const DASH_RANGES = { "15m": "15 MINUTE", "1h": "1 HOUR", "6h": "6 HOUR", "24h": "24 HOUR", "7d": "7 DAY", "30d": "30 DAY" };
let dashPrefs;
const dashUI = () => (dashPrefs ||= persisted("dash", { range: "24h" }));

async function renderDashboards(el, query) {
  const id = query.get("id");
  const d = await tenantApi("GET", `/api/dashboards?cluster=${encodeURIComponent(state.cluster.name)}`);
  const dash = d.dashboards.find((x) => x.id === id);
  if (!dash) {
    el.innerHTML = pageHead("Dashboards", `<button class="primary" id="db-new">+ New dashboard</button>`) + `<div id="db-list"></div>
      <p class="muted small">A dashboard is a grid of panels, each a read-only query run with your own role. Write <code>{range}</code> in a panel's SQL for the dashboard's time range, e.g. <code>WHERE event_time > now() - {range}</code>.</p>`;
    renderTable($("#db-list"), [
      { key: "name", label: "Dashboard", html: (x) => `<a href="#/${encodeURIComponent(state.cluster.name)}/dashboards?id=${x.id}"><b>${esc(x.name)}</b></a><div class="sub">${esc(x.description || "")}</div>` },
      { key: "_p", label: "Panels", num: true, sort: (x) => x.panels.length, html: (x) => x.panels.length },
      { key: "shared", label: "Shared", html: (x) => (x.shared ? '<span class="pill green">tenant</span>' : '<span class="pill">private</span>') },
      { key: "owner", label: "Owner" },
      { key: "updated", label: "Updated", html: (x) => `<span class="small">${ago(x.updated)}</span>` },
    ], d.dashboards, { sortKey: "name", empty: `No dashboards on ${esc(state.cluster.name)} yet. “+ New dashboard” starts from a cluster-health example you can edit.` });
    $("#db-new").onclick = () => editDashboard(null);
    return;
  }
  el.innerHTML = pageHead(dash.name, `<select id="db-range">${Object.keys(DASH_RANGES).map((r) => `<option ${r === dashUI().range ? "selected" : ""}>${r}</option>`).join("")}</select>${refreshControl("dash")}
    <button id="db-link">Copy link</button>${mine(dash.owner) ? `<button id="db-edit">Edit</button>` : ""}`, `${dash.shared ? "shared" : "private"} · by ${esc(dash.owner)}`) +
    `${dash.description ? `<p class="muted">${esc(dash.description)}</p>` : ""}<div class="dash-grid">${dash.panels.map((p) => dashPanelHTML(p, mine(dash.owner))).join("")}</div>`;
  const load = () => Promise.all(dash.panels.map((p) => drawPanel(p, $(`#pn-${p.id}`))));
  $("#db-range").onchange = (e) => { dashUI().range = e.target.value; load(); };
  $("#db-link").onclick = () => { navigator.clipboard?.writeText(location.href); toast("Link copied"); };
  if ($("#db-edit")) $("#db-edit").onclick = () => editDashboard(dash);
  if (mine(dash.owner)) arrangeDashboard(dash, $(".dash-grid"));
  startAutoRefresh("dash", load);
  await load();
}

// One panel on the dashboard page. Whoever may edit the dashboard gets a
// grip to drag the panel elsewhere (or move it with the arrow keys) and a
// button to switch it between half and full width.
const dashPanelHTML = (p, canArrange) => `<div class="panel dash-panel ${p.wide ? "wide" : ""}" data-pid="${esc(p.id)}">
  <div class="dash-head">${canArrange ? `<button type="button" class="dash-grip" title="Drag to move this panel (or focus it and use the arrow keys)" aria-label="Move panel ${esc(p.title)}">⠿</button>` : ""}<h2>${esc(p.title)}</h2>
    ${canArrange ? `<button type="button" class="dash-width icon" title="${p.wide ? "Make half width" : "Make full width"}" aria-label="${p.wide ? "Make half width" : "Make full width"}">${p.wide ? "⇥⇤" : "⇤⇥"}</button>` : ""}</div>
  <div id="pn-${esc(p.id)}"><div class="loading">Loading…</div></div></div>`;

// arrangeDashboard lets the owner (or an admin) reposition the panels of the
// dashboard on its page: drag a panel by its grip, or focus the grip and use
// the arrow keys; the width button toggles half / full row. Each change is
// saved at once as the dashboard's layout (order and widths only).
function arrangeDashboard(dash, grid) {
  const panels = () => $$(".dash-panel", grid);
  const layout = () => panels().map((el) => ({ id: el.dataset.pid, wide: el.classList.contains("wide") }));
  const sig = (l) => l.map((x) => x.id + (x.wide ? "+" : "")).join(",");
  let saved = sig(layout());
  const save = async () => {
    const l = layout();
    if (sig(l) === saved) return;
    try {
      const d = await tenantApi("PUT", `/api/dashboards/${dash.id}/layout`, { panels: l });
      saved = sig(l);
      dash.panels = d.panels;
      dash.updated = d.updated;
      toast("Layout saved");
    } catch (e) {
      toast(`Layout not saved: ${e.message}`, true);
      route(); // redraw from what the server holds
    }
  };

  // Drag and drop. A panel is draggable only while its grip is held, so text
  // in tables can still be selected.
  let dragged = null;
  grid.addEventListener("pointerdown", (e) => {
    const grip = e.target.closest(".dash-grip");
    if (grip) grip.closest(".dash-panel").draggable = true;
  });
  grid.addEventListener("dragstart", (e) => {
    dragged = e.target.closest?.(".dash-panel");
    if (!dragged?.draggable) { dragged = null; return; }
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", dragged.dataset.pid);
    requestAnimationFrame(() => dragged?.classList.add("dragging"));
    grid.classList.add("arranging");
  });
  grid.addEventListener("dragover", (e) => {
    if (!dragged) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    const over = e.target.closest(".dash-panel");
    if (!over || over === dragged) return;
    // Before or after the panel under the pointer: by the horizontal half for
    // a half-width panel, by the vertical half for a full-width one.
    const r = over.getBoundingClientRect();
    const after = over.classList.contains("wide") ? e.clientY > r.top + r.height / 2 : e.clientX > r.left + r.width / 2;
    const ref = after ? over.nextElementSibling : over;
    if (ref !== dragged && dragged.nextElementSibling !== ref) grid.insertBefore(dragged, ref);
  });
  grid.addEventListener("drop", (e) => { if (dragged) e.preventDefault(); });
  grid.addEventListener("dragend", () => {
    if (!dragged) return;
    dragged.classList.remove("dragging");
    dragged.draggable = false;
    dragged = null;
    grid.classList.remove("arranging");
    save();
  });
  const release = () => panels().forEach((el) => { if (el !== dragged) el.draggable = false; });
  grid.addEventListener("pointerup", release);
  grid.addEventListener("pointercancel", release);

  // Keyboard: arrows move the focused panel one place earlier or later.
  grid.addEventListener("keydown", (e) => {
    const grip = e.target.closest(".dash-grip");
    if (!grip) return;
    const el = grip.closest(".dash-panel");
    const earlier = e.key === "ArrowUp" || e.key === "ArrowLeft", later = e.key === "ArrowDown" || e.key === "ArrowRight";
    if (!earlier && !later) return;
    e.preventDefault();
    if (earlier && el.previousElementSibling) grid.insertBefore(el, el.previousElementSibling);
    else if (later && el.nextElementSibling) grid.insertBefore(el.nextElementSibling, el);
    else return;
    grip.focus();
    save();
  });

  grid.addEventListener("click", (e) => {
    const b = e.target.closest(".dash-width");
    if (!b) return;
    const wide = b.closest(".dash-panel").classList.toggle("wide");
    b.textContent = wide ? "⇥⇤" : "⇤⇥";
    b.title = wide ? "Make half width" : "Make full width";
    b.setAttribute("aria-label", b.title);
    save();
  });
}

async function drawPanel(p, box) {
  try {
    const rows = await sql(p.sql.replaceAll("{range}", `INTERVAL ${DASH_RANGES[dashUI().range]}`));
    const keys = Object.keys(rows[0] || {});
    if (!rows.length) { box.innerHTML = `<div class="empty">No rows</div>`; return; }
    if (p.kind === "number") {
      const v = rows[0][keys[0]];
      box.innerHTML = `<div class="dash-number">${esc(typeof v === "number" ? fmtNum(v) : v)}</div>${keys[1] ? `<div class="muted small">${esc(rows[0][keys[1]])}</div>` : ""}`;
    } else if (p.kind === "table") {
      box._sort = null;
      renderTable(box, keys.map((k) => ({ key: k, label: esc(k), num: typeof rows[0][k] === "number", html: (r) => esc(typeof r[k] === "number" ? fmtNum(r[k]) : r[k]) })), rows, { sortKey: "_none", limit: 200 });
    } else {
      const [lk, vk] = keys;
      const vals = rows.map((r) => Number(r[vk]) || 0);
      const peak = Math.max(1, ...vals);
      if (p.kind === "bars") {
        box.innerHTML = `<div class="spark dash-bars" style="height:120px">${rows.map((r, i) => `<i style="height:${(100 * vals[i]) / peak}%" data-i="${i}"></i>`).join("")}<div class="dash-tip" hidden></div></div>`;
        barTips($(".dash-bars", box), rows, lk, vk, vals);
      } else {
        const w = 600, h = 120, n = Math.max(1, rows.length - 1);
        const pts = vals.map((v, i) => `${((i / n) * w).toFixed(1)},${(h - (v / peak) * (h - 6) - 3).toFixed(1)}`).join(" ");
        box.innerHTML = `<svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" style="width:100%;height:120px"><polyline points="${pts}" fill="none" stroke="var(--accent)" stroke-width="2" vector-effect="non-scaling-stroke"/></svg>`;
      }
      box.innerHTML += `<div class="muted small" style="display:flex;justify-content:space-between"><span>${esc(rows[0][lk])}</span><span>peak ${fmtNum(peak)}</span><span>${esc(rows[rows.length - 1][lk])}</span></div>`;
    }
  } catch (e) { box.innerHTML = `<div class="err-box">${esc(e.message)}</div>`; }
}

// barTips shows, while the pointer is over a bar, its label (the date or
// bucket, as the query returned it) and its exact value.
function barTips(spark, rows, lk, vk, vals) {
  const tip = $(".dash-tip", spark);
  const hide = () => { tip.hidden = true; $$("i.on", spark).forEach((b) => b.classList.remove("on")); };
  spark.addEventListener("pointermove", (e) => {
    // Pick the bar by the pointer's x, so the gaps between thin bars count too.
    const r = spark.getBoundingClientRect();
    const i = Math.min(rows.length - 1, Math.max(0, Math.floor(((e.clientX - r.left) / r.width) * rows.length)));
    const bar = $(`i[data-i="${i}"]`, spark);
    $$("i.on", spark).forEach((b) => b !== bar && b.classList.remove("on"));
    bar.classList.add("on");
    tip.innerHTML = `<b>${esc(rows[i][lk])}</b><span>${esc(vk)}: <b>${vals[i].toLocaleString()}</b></span>`;
    tip.hidden = false;
    // Keep the tip inside the panel: centered on the bar, clamped to the edges.
    const br = bar.getBoundingClientRect();
    const x = Math.min(Math.max(br.left + br.width / 2 - r.left - tip.offsetWidth / 2, 0), r.width - tip.offsetWidth);
    tip.style.left = `${x}px`;
  });
  spark.addEventListener("pointerleave", hide);
}

// The starting point for a new dashboard: a cluster health board.
const DASH_EXAMPLE = () => [
  { title: "Queries per minute", kind: "bars", sql: `SELECT toStartOfMinute(event_time) AS t, count() AS queries\nFROM ${S("query_log")}\nWHERE event_time > now() - {range} AND type = 'QueryFinish' AND is_initial_query\nGROUP BY t ORDER BY t`, wide: true },
  { title: "Failed queries", kind: "number", sql: `SELECT count() FROM ${S("query_log")}\nWHERE event_time > now() - {range} AND type IN ('ExceptionBeforeStart', 'ExceptionWhileProcessing')` },
  { title: "Rows inserted", kind: "number", sql: `SELECT sum(written_rows) FROM ${S("query_log")}\nWHERE event_time > now() - {range} AND query_kind = 'Insert' AND type = 'QueryFinish'` },
  { title: "Slowest queries", kind: "table", sql: `SELECT user, round(query_duration_ms / 1000, 1) AS seconds, substring(query, 1, 120) AS query\nFROM ${S("query_log")}\nWHERE event_time > now() - {range} AND type = 'QueryFinish'\nORDER BY query_duration_ms DESC LIMIT 10`, wide: true },
];

async function editDashboard(dash) {
  const isNew = !dash;
  const d = dash ? structuredClone(dash) : { name: "", description: "", shared: true, cluster: state.cluster.name, panels: DASH_EXAMPLE() };
  const panelHTML = (p, i) => `<div class="panel" data-panel="${i}" style="margin-bottom:10px">
    <div class="toolbar" style="margin-bottom:6px"><input type="text" data-f="title" value="${esc(p.title)}" placeholder="Panel title" style="flex:1">
      <select data-f="kind">${["number", "table", "bars", "line"].map((k) => `<option ${k === p.kind ? "selected" : ""}>${k}</option>`).join("")}</select>
      <label class="check"><input type="checkbox" data-f="wide" ${p.wide ? "checked" : ""}> wide</label>
      <button class="sm" data-mv="-1" data-i="${i}" title="Move up" aria-label="Move panel up" ${i === 0 ? "disabled" : ""}>↑</button><button class="sm" data-mv="1" data-i="${i}" title="Move down" aria-label="Move panel down" ${i === d.panels.length - 1 ? "disabled" : ""}>↓</button>
      <button class="sm danger" data-rm="${i}">Remove</button></div>
    <textarea data-f="sql" class="sql-editor" style="min-height:80px" spellcheck="false">${esc(p.sql)}</textarea></div>`;
  const read = () => $$("[data-panel]").map((el, i) => ({ id: d.panels[i]?.id, title: $("[data-f=title]", el).value, kind: $("[data-f=kind]", el).value, wide: $("[data-f=wide]", el).checked, sql: $("[data-f=sql]", el).value }));
  const draw = () => {
    $("#dp-panels").innerHTML = d.panels.map(panelHTML).join("");
    $$("[data-rm]").forEach((b) => (b.onclick = () => { d.panels = read(); d.panels.splice(Number(b.dataset.rm), 1); draw(); }));
    $$("[data-mv]").forEach((b) => (b.onclick = () => {
      const i = Number(b.dataset.i), j = i + Number(b.dataset.mv);
      d.panels = read();
      [d.panels[i], d.panels[j]] = [d.panels[j], d.panels[i]];
      draw();
      $(`[data-panel="${j}"] [data-mv="${b.dataset.mv}"]`)?.focus();
    }));
  };
  const p = modal({ title: isNew ? "New dashboard" : `Edit dashboard · ${d.name}`, wide: true, body: `
    <div style="display:grid;grid-template-columns:2fr 3fr;gap:12px"><div class="form-row"><label>Name</label><input type="text" id="dp-name" value="${esc(d.name)}" placeholder="Cluster health"></div>
      <div class="form-row"><label>Description</label><input type="text" id="dp-desc" value="${esc(d.description || "")}"></div></div>
    <label class="check"><input type="checkbox" id="dp-shared" ${d.shared ? "checked" : ""}> share with the tenant</label>
    <h4>Panels <span class="muted small">number: first value · table · bars / line: first column = label or time, second = value</span></h4>
    <div id="dp-panels" style="max-height:52vh;overflow:auto"></div><button id="dp-add" class="sm">+ Panel</button>`,
    buttons: [
      ...(isNew ? [] : [{ label: "Delete", cls: "danger", onClick: async () => {
        if (!confirm(`Delete dashboard “${d.name}”?`)) return false;
        try { await tenantApi("DELETE", `/api/dashboards/${d.id}`); go("dashboards"); } catch (e) { toast(e.message, true); return false; }
      } }]),
      { label: "Cancel" },
      { label: isNew ? "Create" : "Save", cls: "primary", onClick: async () => {
        const body = { name: $("#dp-name").value, description: $("#dp-desc").value, shared: $("#dp-shared").checked, cluster: d.cluster, panels: read() };
        try {
          const saved = await tenantApi(isNew ? "POST" : "PUT", isNew ? "/api/dashboards" : `/api/dashboards/${d.id}`, body);
          toast("Dashboard saved");
          go("dashboards", "id=" + saved.id);
          if (!isNew) route();
        } catch (e) { toast(e.message, true); return false; }
      } }] });
  draw();
  $("#dp-add").onclick = () => { d.panels = read(); d.panels.push({ title: "New panel", kind: "table", sql: "SELECT 1" }); draw(); };
  return p;
}
