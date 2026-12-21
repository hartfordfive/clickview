// clickview: Rebalance shards page.
//
// 1. Copy table schemas to nodes that lack them (a new shard or replica).
// 2. Measure how each table's data is spread over the shards and propose
//    part moves that even it out.
// 3. Once a person approves a plan, move the parts (ReplicatedMergeTree:
//    FETCH PART on the new shard, ATTACH PART, DROP PART on the old one)
//    and follow the job live.
//
// Uses the helpers of app.js ($, esc, raw, api, renderTable, modal…).
"use strict";

// Created on first use: app.js (which defines persisted) loads after this file.
let rbUI = null;
const rb = { schema: null, overview: null, plan: null, job: null, polling: false };

async function rbApi(method, path, body) {
  const r = await raw(method, api("rebalance/" + path), body);
  if (!r.ok) throw new ApiError(r.status, r.data);
  return r.data;
}

const shardCls = (n) => `shc${(Number(n) - 1) % 8}`;
const shardChip = (n) => `<span class="rb-shard ${shardCls(n)}">shard ${esc(n)}</span>`;
const spreadPill = (p) => `<span class="pill ${p <= 10 ? "green" : p <= 30 ? "yellow" : "red"}" title="How far the most unbalanced shard is from its share of this table">${Number(p).toFixed(0)}%</span>`;

const rbDiagram = () => `
<svg viewBox="0 0 860 132" class="ttl-flow" role="img" aria-label="How rebalancing works">
  <defs><marker id="rbarw" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" class="flow-arrow"/></marker></defs>
  <g class="flow-box"><rect x="6" y="20" width="190" height="92" rx="9"/><text x="101" y="44" text-anchor="middle" class="flow-t">Add nodes</text><text x="101" y="64" text-anchor="middle" class="flow-s">put them in &lt;remote_servers&gt;</text><text x="101" y="80" text-anchor="middle" class="flow-s">with their own {shard} and</text><text x="101" y="96" text-anchor="middle" class="flow-s">{replica} macros</text></g>
  <line x1="198" y1="66" x2="226" y2="66" class="flow-line" marker-end="url(#rbarw)"/>
  <g class="flow-box"><rect x="230" y="20" width="190" height="92" rx="9"/><text x="325" y="44" text-anchor="middle" class="flow-t">1 · Copy schemas</text><text x="325" y="64" text-anchor="middle" class="flow-s">missing databases and tables,</text><text x="325" y="80" text-anchor="middle" class="flow-s">copied from a node that has them</text><text x="325" y="98" text-anchor="middle" class="flow-m">CREATE … IF NOT EXISTS</text></g>
  <line x1="422" y1="66" x2="450" y2="66" class="flow-line" marker-end="url(#rbarw)"/>
  <g class="flow-box"><rect x="454" y="20" width="190" height="92" rx="9"/><text x="549" y="44" text-anchor="middle" class="flow-t">2 · Plan</text><text x="549" y="64" text-anchor="middle" class="flow-s">size of every part on every shard;</text><text x="549" y="80" text-anchor="middle" class="flow-s">move the biggest parts that fit</text><text x="549" y="96" text-anchor="middle" class="flow-s">until each shard has its share</text></g>
  <line x1="646" y1="66" x2="674" y2="66" class="flow-line" marker-end="url(#rbarw)"/>
  <g class="flow-box ok"><rect x="678" y="20" width="176" height="92" rx="9"/><text x="766" y="44" text-anchor="middle" class="flow-t">3 · Approve &amp; move</text><text x="766" y="62" text-anchor="middle" class="flow-m">FETCH PART → ATTACH</text><text x="766" y="76" text-anchor="middle" class="flow-s">on the new shard, then</text><text x="766" y="92" text-anchor="middle" class="flow-m">DROP PART</text><text x="766" y="104" text-anchor="middle" class="flow-s">on the old one</text></g>
</svg>`;

// One move, shown before a person starts the job.
const rbMoveDiagram = () => `
<svg viewBox="0 0 760 150" class="ttl-flow rb-move" role="img" aria-label="How one part moves">
  <defs><marker id="rbarw2" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" class="flow-arrow"/></marker></defs>
  <g class="flow-box due"><rect x="6" y="10" width="220" height="130" rx="9"/><text x="116" y="32" text-anchor="middle" class="flow-t">old shard</text>
    <text x="116" y="58" text-anchor="middle" class="flow-s">replica 1 · replica 2</text><rect x="66" y="72" width="100" height="26" rx="5" class="rb-part"/><text x="116" y="90" text-anchor="middle" class="flow-m">part</text>
    <text x="116" y="124" text-anchor="middle" class="flow-s">③ DROP PART (both replicas)</text></g>
  <line x1="168" y1="85" x2="530" y2="85" class="flow-line" marker-end="url(#rbarw2)"/>
  <text x="380" y="76" text-anchor="middle" class="flow-m">① FETCH PART … FROM '&lt;keeper path&gt;'</text>
  <text x="380" y="104" text-anchor="middle" class="flow-s">copied replica to replica, not through clickview</text>
  <g class="flow-box ok"><rect x="534" y="10" width="220" height="130" rx="9"/><text x="644" y="32" text-anchor="middle" class="flow-t">new shard</text>
    <text x="644" y="58" text-anchor="middle" class="flow-s">replica 1 · replica 2</text><rect x="594" y="72" width="100" height="26" rx="5" class="rb-part"/><text x="644" y="90" text-anchor="middle" class="flow-m">part</text>
    <text x="644" y="124" text-anchor="middle" class="flow-s">② ATTACH PART (both replicas)</text></g>
</svg>`;

async function renderRebalance(el) {
  rbUI = rbUI || persisted("rebalance", { filter: "", unbalanced: false, tolerance: 10, maxMoves: 500, maxPartMB: "" }, null);
  el.innerHTML = pageHead("Rebalance shards", `<span class="muted small" id="rb-updated"></span><button id="rb-refresh">↻ Refresh</button>`) + `
    <div class="panel">${rbDiagram()}
      <p class="muted small" style="margin:8px 0 0">After you add nodes to the cluster, copy the table schemas to them, then move parts from the full shards to the new ones.
      clickview talks to each node directly (its <code>node_url</code> / <code>node_urls</code> in the config) and checks it reached the right one before it changes anything.
      Moving parts needs <b>Replicated*MergeTree</b> tables; parts are never split, so a table with a few huge parts may not balance exactly.</p>
    </div>
    <div id="rb-nodes"></div>
    <h2>1 · Copy table schemas to new nodes</h2><div class="panel" id="rb-schema"><div class="loading">Comparing every node…</div></div>
    <h2 style="margin-top:22px">2 · Data balance across shards</h2>
    <div class="toolbar"><input type="search" id="rb-filter" placeholder="Filter tables…" value="${esc(rbUI.filter)}">
      <label class="check"><input type="checkbox" id="rb-unbalanced" ${rbUI.unbalanced ? "checked" : ""}> only unbalanced (over 10%)</label></div>
    <div id="rb-tables"><div class="loading">Reading every shard…</div></div>
    <div id="rb-plan"></div>
    <div id="rb-job"></div>`;
  $("#rb-refresh").onclick = () => rbLoad();
  $("#rb-filter").oninput = (e) => { rbUI.filter = e.target.value; rbDrawTables(); };
  $("#rb-unbalanced").onchange = (e) => { rbUI.unbalanced = e.target.checked; rbDrawTables(); };
  rb.plan = null;
  await rbLoad();
  rbPollJob(true);
}

async function rbLoad() {
  const [schema, overview] = await Promise.allSettled([rbApi("GET", "schema"), rbApi("GET", "tables")]);
  if (overview.status === "rejected") {
    // No multi-node cluster, or no node reachable: nothing else can work.
    $("#rb-schema").innerHTML = `<div class="err-box">${esc(overview.reason.message)}</div>`;
    $("#rb-tables").innerHTML = "";
    $("#rb-nodes").innerHTML = "";
    return;
  }
  rb.overview = overview.value;
  rb.schema = schema.status === "fulfilled" ? schema.value : { error: schema.reason.message };
  rbDrawNodes();
  rbDrawSchema();
  rbDrawTables();
  updated("#rb-updated");
}

function rbDrawNodes() {
  const ov = rb.overview;
  const shards = ov.shards.map((s) => {
    const reps = ov.nodes.filter((n) => n.shard === s);
    return `<div class="rb-node-shard"><div>${shardChip(s)}${ov.weights[s] && ov.weights[s] !== 1 ? ` <span class="muted small">weight ${esc(ov.weights[s])}</span>` : ""}</div>
      ${reps.map((n) => `<div class="rb-node ${n.error ? "bad" : ""}" title="${esc(n.error || `${n.url} (from ${n.source}) · ClickHouse ${n.version}`)}">
        <span class="dot ${n.error ? "red" : "green"}"></span><b>${esc(n.host)}</b> <span class="muted small">replica ${esc(n.replica)}</span></div>`).join("")}</div>`;
  }).join("");
  const bad = ov.nodes.filter((n) => n.error);
  const snippet = "node_urls:\n" + bad.map((n) => `  "${n.host}:${n.port}": http://HOST:8123   # HTTP url of ${n.host} (shard ${n.shard}, replica ${n.replica})`).join("\n");
  $("#rb-nodes").innerHTML = `<div class="rb-nodes">${shards}</div>` + (bad.length ? `<div class="err-box">${bad.map((n) => `<div><b>${esc(n.host)}</b> (shard ${esc(n.shard)}, replica ${esc(n.replica)}): ${esc(n.error)}</div>`).join("")}
    <div class="small" style="margin-top:8px">clickview must reach every node's HTTP port directly. It tries, in order: the node's <code>node_urls</code> entry, any of the cluster's <code>urls</code> that turns out to be that node,
    then <code>node_url</code> (default: the first url's scheme and port with the node's host name). The simplest fix is usually to list every node in <code>urls</code>; or add to this cluster in the config:</div>
    <pre class="json" style="margin:6px 0 0">${esc(snippet)}</pre></div>` : "");
}

// ---------------------------------------------------------------- 1. schemas

function rbDrawSchema() {
  const box = $("#rb-schema");
  const s = rb.schema;
  if (s.error) { box.innerHTML = `<div class="err-box">${esc(s.error)}</div>`; return; }
  const warn = s.warnings?.length ? `<div class="rb-warn">${s.warnings.map((w) => `<div>⚠ ${esc(w)}</div>`).join("")}</div>` : "";
  const differ = s.differ?.length ? `<p class="muted small">Defined differently on some nodes (clickview never changes existing tables): ${s.differ.map((d) => `<code>${esc(d)}</code>`).join(", ")}</p>` : "";
  if (!s.missing.length) {
    box.innerHTML = `<p>✅ All ${s.nodes.length} nodes have the same ${fmtNum(s.objects)} databases and tables.</p>${differ}${warn}`;
    return;
  }
  const byNode = {};
  s.missing.forEach((m) => (byNode[`${m.shard}/${m.replica}`] = byNode[`${m.shard}/${m.replica}`] || []).push(m));
  const nodes = Object.keys(byNode);
  box.innerHTML = `
    <p><b>${fmtNum(s.missing.length)}</b> object${s.missing.length === 1 ? "" : "s"} missing on <b>${nodes.length}</b> node${nodes.length === 1 ? "" : "s"}.
      They run on each node in this order: databases, tables, dictionaries, Distributed tables, views, materialized views. Nothing that exists is changed.</p>
    <div class="toolbar"><label class="check"><input type="checkbox" id="rb-sch-all" checked> select all</label><span class="spacer"></span>
      <button class="primary" id="rb-sch-apply" ${canWrite() ? "" : "disabled title=\"Admins only, on a cluster that is not read_only\""}>Create selected…</button></div>
    ${nodes.map((k) => {
      const list = byNode[k];
      return `<h3 class="rb-h3">${shardChip(list[0].shard)} <b>${esc(list[0].host)}</b> <span class="muted small">replica ${esc(list[0].replica)} · ${list.length} missing</span></h3>
      <div class="table-wrap"><table><thead><tr><th style="width:28px"></th><th>Kind</th><th>Name</th><th>Engine</th><th>Copied from</th><th></th></tr></thead><tbody>
      ${list.map((m) => `<tr data-mid="${esc(m.id)}"><td><input type="checkbox" class="rb-sch-cb" value="${esc(m.id)}" checked></td>
        <td><span class="pill">${esc(m.kind)}</span></td>
        <td><b>${esc(m.database)}${m.name ? "." + esc(m.name) : ""}</b>${(m.warnings || []).map((w) => `<div class="small" style="color:var(--yellow)">⚠ ${esc(w)}</div>`).join("")}</td>
        <td class="small">${esc(m.engine)}</td><td class="small">${esc(m.source)}</td>
        <td class="actions"><button class="sm" data-sql="${esc(m.id)}">SQL</button> <span class="rb-res"></span></td></tr>`).join("")}
      </tbody></table></div>`;
    }).join("")}${differ}${warn}`;
  const byID = Object.fromEntries(s.missing.map((m) => [m.id, m]));
  $$("[data-sql]", box).forEach((b) => (b.onclick = () => {
    const m = byID[b.dataset.sql];
    modal({ title: `${m.database}${m.name ? "." + m.name : ""} on ${m.host}`, wide: true, body: `<div class="panel">${sqlHTML(m.statement)}</div>`, buttons: [{ label: "Copy", onClick: () => { navigator.clipboard?.writeText(m.statement); toast("Copied"); return false; } }, { label: "Close" }] });
  }));
  $("#rb-sch-all").onchange = (e) => $$(".rb-sch-cb", box).forEach((c) => (c.checked = e.target.checked));
  $("#rb-sch-apply").onclick = async () => {
    const ids = $$(".rb-sch-cb", box).filter((c) => c.checked).map((c) => c.value);
    if (!ids.length) return toast("Nothing selected", true);
    const chosen = s.missing.filter((m) => ids.includes(m.id));
    const hosts = [...new Set(chosen.map((m) => m.host))];
    const ok = await modal({ title: "Create missing schema", wide: true, body: `<p>Runs ${chosen.length} statement${chosen.length === 1 ? "" : "s"} on ${hosts.map((h) => `<b>${esc(h)}</b>`).join(", ")}, one node at a time. A node stops at its first error.</p>
      <div class="panel rb-sqllist">${chosen.map((m) => `<div class="muted small">-- on ${esc(m.host)}</div>${sqlHTML(m.statement)}`).join("<br>")}</div>`,
      buttons: [{ label: "Cancel", value: false }, { label: `Create on ${hosts.length} node${hosts.length === 1 ? "" : "s"}`, value: true, cls: "primary" }] });
    if (!ok) return;
    $("#rb-sch-apply").disabled = true;
    try {
      const res = await rbApi("POST", "schema/apply", { ids });
      let good = 0;
      res.results.forEach((r) => {
        if (r.ok) good++;
        const cell = $(`tr[data-mid="${CSS.escape(r.id)}"] .rb-res`, box);
        if (cell) cell.innerHTML = r.ok ? `<span class="pill green">created</span>` : `<span class="pill red" title="${esc(r.error)}">failed</span>`;
      });
      const failed = res.results.filter((r) => !r.ok);
      if (failed.length) {
        modal({ title: `${good} created, ${failed.length} failed`, wide: true, body: failed.map((r) => `<div class="err-box"><b>${esc(byID[r.id] ? `${byID[r.id].database}.${byID[r.id].name || ""} on ${byID[r.id].host}` : r.id)}</b><br>${esc(r.error)}</div>`).join(""), buttons: [{ label: "Close" }] });
      } else toast(`${good} object${good === 1 ? "" : "s"} created`);
      setTimeout(rbLoad, 1200);
    } catch (e) { toast(e.message, true); $("#rb-sch-apply").disabled = false; }
  };
}

// ---------------------------------------------------------------- 2. balance

function stackHTML(t, shards) {
  const total = t.bytes || 0;
  if (!total) return `<span class="muted small">empty</span>`;
  return `<div class="rb-stack">${shards.map((s) => {
    const x = t.shards.find((y) => y.shard === s);
    const b = x?.bytes || 0;
    const w = (100 * b) / total;
    return w > 0 ? `<i class="${shardCls(s)}" style="width:${w.toFixed(2)}%" title="shard ${s}: ${fmtBytes(b)} (${w.toFixed(0)}%), ${fmtNum(x.parts)} parts"></i>` : "";
  }).join("")}</div><div class="sub">${shards.map((s) => {
    const x = t.shards.find((y) => y.shard === s);
    return x?.present === false ? `<span style="color:var(--red)">${s}: missing</span>` : `${s}: ${fmtBytes(x?.bytes || 0)}`;
  }).join(" · ")}</div>`;
}

function rbDrawTables() {
  const ov = rb.overview;
  if (!ov) return;
  const f = rbUI.filter.trim().toLowerCase();
  const rows = ov.tables.filter((t) => (!f || `${t.database}.${t.table}`.toLowerCase().includes(f)) && (!rbUI.unbalanced || t.spread_pct > 10));
  renderTable($("#rb-tables"), [
    { key: "name", label: "Table", sort: (r) => `${r.database}.${r.table}`, html: (r) => `${esc(r.database)}.<b>${esc(r.table)}</b>` },
    { key: "engine", label: "Engine", html: (r) => `<span class="small">${esc(r.engine)}</span>${r.replicated ? "" : `<div class="sub">plan only (not replicated)</div>`}` },
    { key: "bytes", label: "Size", num: true, html: (r) => `${fmtBytes(r.bytes)}<div class="sub">${fmtNum(r.rows)} rows</div>` },
    { key: "dist", label: "Spread over shards", nosort: true, html: (r) => stackHTML(r, ov.shards) },
    { key: "spread_pct", label: "Off balance", num: true, title: "Largest distance of a shard from its share (by weight)", html: (r) => (r.bytes ? spreadPill(r.spread_pct) : "–") },
    { key: "_a", label: "", nosort: true, cls: "actions", html: (r) => `<button class="sm ${r.spread_pct > 10 ? "primary" : ""}" data-plan="${esc(r.database)}\u001f${esc(r.table)}" ${r.bytes ? "" : "disabled"}>Plan…</button>` },
  ], rows, { sortKey: "bytes", sortDir: -1, empty: ov.tables.length ? "No table matches" : "No MergeTree tables",
    onRender: () => $$("[data-plan]").forEach((b) => (b.onclick = () => { const [db, t] = b.dataset.plan.split("\u001f"); rbMakePlan(db, t); })) });
  if (ov.warnings?.length) $("#rb-tables").insertAdjacentHTML("beforeend", `<div class="rb-warn">${ov.warnings.map((w) => `<div>⚠ ${esc(w)}</div>`).join("")}</div>`);
}

async function rbMakePlan(db, table) {
  const box = $("#rb-plan");
  box.innerHTML = `<h2>Plan · ${esc(db)}.${esc(table)}</h2><div class="panel"><div class="loading">Reading parts on every shard…</div></div>`;
  box.scrollIntoView({ behavior: "smooth", block: "start" });
  const opts = { tolerance_pct: Number(rbUI.tolerance) || 10, max_moves: Number(rbUI.maxMoves) || 500, max_part_bytes: rbUI.maxPartMB ? Math.round(Number(rbUI.maxPartMB) * 1048576) : 0 };
  try {
    const res = await rbApi("POST", "plan", { database: db, table, options: opts });
    rb.plan = res;
    rbDrawPlan();
  } catch (e) {
    box.innerHTML = `<h2>Plan · ${esc(db)}.${esc(table)}</h2><div class="err-box">${esc(e.message)}</div>`;
  }
}

// Bars per shard: now, after the plan, and the target.
function rbChart(p) {
  const max = Math.max(1, ...p.shards.flatMap((s) => [s.bytes, s.after_bytes, s.target]));
  const w = (b) => ((100 * b) / max).toFixed(2) + "%";
  return `<div class="rb-chart">${p.shards.map((s) => `
    <div class="rb-chart-row"><div class="rb-chart-label">${shardChip(s.shard)}</div>
      <div class="rb-chart-bars">
        <div class="rb-track" title="now: ${fmtBytes(s.bytes)}, ${fmtNum(s.parts)} parts"><i class="now ${shardCls(s.shard)}" style="width:${w(s.bytes)}"></i><b style="left:${w(s.target)}"></b><span>now ${fmtBytes(s.bytes)} <em>${s.deviation_pct >= 0 ? "+" : ""}${s.deviation_pct.toFixed(0)}%</em></span></div>
        <div class="rb-track" title="after: ${fmtBytes(s.after_bytes)}, ${fmtNum(s.after_parts)} parts"><i class="after ${shardCls(s.shard)}" style="width:${w(s.after_bytes)}"></i><b style="left:${w(s.target)}"></b><span>after ${fmtBytes(s.after_bytes)} <em>${s.after_deviation_pct >= 0 ? "+" : ""}${s.after_deviation_pct.toFixed(0)}%</em></span></div>
      </div></div>`).join("")}
    <div class="legend small"><span><i class="rb-key now"></i> now</span><span><i class="rb-key after"></i> after the plan</span><span><b class="rb-key-target"></b> target share</span></div></div>`;
}

function rbDrawPlan() {
  const box = $("#rb-plan");
  const { plan, runnable } = rb.plan;
  const p = plan.proposal;
  const moves = p.moves || [];
  const can = canWrite() && runnable;
  const why = !canWrite() ? "Admins only, on a cluster that is not read_only" : !runnable ? (plan.blockers.length ? "See what blocks this plan above" : "Nothing to move") : "";
  box.innerHTML = `<h2 style="margin-top:22px">Plan · ${esc(plan.database)}.${esc(plan.table)} <button class="icon" id="rb-plan-close" title="Close the plan">✕</button></h2>
    <div class="panel">
      <div class="toolbar">
        <label class="small">Balanced within <input type="number" id="rb-tol" min="1" max="90" value="${esc(rbUI.tolerance)}" style="width:60px"> %</label>
        <label class="small">at most <input type="number" id="rb-max" min="1" max="10000" value="${esc(rbUI.maxMoves)}" style="width:80px"> moves</label>
        <label class="small">skip parts over <input type="number" id="rb-maxpart" min="0" placeholder="no limit" value="${esc(rbUI.maxPartMB)}" style="width:90px"> MB</label>
        <button id="rb-replan">↻ Plan again</button><span class="spacer"></span>
        <span class="muted small">${esc(plan.engine)} · made ${new Date(plan.created_at).toLocaleTimeString()}</span>
      </div>
      <div class="kpi-row">
        <div class="card"><div class="label">Parts to move</div><div class="value">${fmtNum(moves.length)}</div><div class="sub">of ${fmtNum(p.shards.reduce((a, s) => a + s.parts, 0))}</div></div>
        <div class="card"><div class="label">Data to move</div><div class="value">${fmtBytes(p.move_bytes)}</div><div class="sub">${fmtNum(p.move_rows)} rows</div></div>
        <div class="card ${p.spread_pct > 30 ? "red" : ""}"><div class="label">Off balance now</div><div class="value">${p.spread_pct.toFixed(0)}%</div><div class="sub">worst shard vs. its share</div></div>
        <div class="card"><div class="label">After the plan</div><div class="value">${p.after_spread_pct.toFixed(0)}%</div><div class="sub">${p.balanced ? "already balanced" : p.stop_reason ? esc(p.stop_reason) : "within " + rbUI.tolerance + "%"}</div></div>
      </div>
      ${rbChart(p)}
      ${plan.blockers.length ? `<div class="err-box"><b>clickview cannot run this plan:</b>${plan.blockers.map((b) => `<div>• ${esc(b)}</div>`).join("")}</div>` : ""}
      ${plan.warnings.length ? `<div class="rb-warn">${plan.warnings.map((w) => `<div>${/safe/.test(w) ? "✓" : "⚠"} ${esc(w)}</div>`).join("")}</div>` : ""}
      <div id="rb-moves"></div>
      <div class="toolbar" style="margin-top:12px">
        <button id="rb-runbook" ${moves.length ? "" : "disabled"}>Show SQL runbook</button>
        <button id="rb-copy" ${moves.length ? "" : "disabled"}>Copy SQL</button>
        <span class="spacer"></span>
        <button class="primary" id="rb-start" ${can ? "" : `disabled title="${esc(why)}"`}>Approve &amp; start relocation…</button>
      </div>
    </div>`;
  renderTable($("#rb-moves"), [
    { key: "i", label: "#", num: true },
    { key: "name", label: "Part", html: (m) => `<span class="mono small">${esc(m.name)}</span>` },
    { key: "partition", label: "Partition", html: (m) => `<span class="mono small">${esc(m.partition)}</span>` },
    { key: "rows", label: "Rows", num: true, html: (m) => fmtNum(m.rows) },
    { key: "bytes", label: "Size", num: true, html: (m) => fmtBytes(m.bytes) },
    { key: "from", label: "Move", html: (m) => `${shardChip(m.from)} → ${shardChip(m.to)}` },
  ], moves.map((m, i) => ({ ...m, i: i + 1 })), { sortKey: "i", sortDir: 1, limit: 300, empty: p.balanced ? "Already balanced: nothing to move 👍" : "No part can be moved without overshooting" });
  const readOpts = () => { rbUI.tolerance = $("#rb-tol").value; rbUI.maxMoves = $("#rb-max").value; rbUI.maxPartMB = $("#rb-maxpart").value; };
  $("#rb-replan").onclick = () => { readOpts(); rbMakePlan(plan.database, plan.table); };
  $("#rb-plan-close").onclick = () => { rb.plan = null; box.innerHTML = ""; };
  $("#rb-runbook").onclick = () => modal({ title: "SQL runbook", wide: true, body: `<p class="muted small">The same steps as the job, to run by hand on the node named above each statement.</p><pre class="json rb-runbook">${esc(plan.runbook)}</pre>`,
    buttons: [{ label: "Copy", onClick: () => { navigator.clipboard?.writeText(plan.runbook); toast("Copied"); return false; } }, { label: "Close" }] });
  $("#rb-copy").onclick = () => { navigator.clipboard?.writeText(plan.runbook); toast("SQL runbook copied"); };
  $("#rb-start").onclick = () => rbStart();
}

async function rbStart() {
  const { plan } = rb.plan;
  const p = plan.proposal;
  const ok = await modal({ title: `Move ${p.moves.length} parts of ${plan.database}.${plan.table}?`, wide: true, body: `
    ${rbMoveDiagram()}
    <ul class="small" style="margin:10px 0">
      <li>${fmtNum(p.moves.length)} parts, <b>${fmtBytes(p.move_bytes)}</b> (${fmtNum(p.move_rows)} rows), one after another. Each part is copied between replicas, not through clickview.</li>
      <li>Merges of this table are paused on the source shards while the job runs, so a part cannot be merged away between its copy and its drop. They start again at the end, even after an error.</li>
      <li>For a moment after ② a part's rows are on both shards: a query through a Distributed table may count them twice until ③.</li>
      <li>You can cancel: the job stops after the part it is moving. A part merged since the plan was made is skipped.</li>
    </ul>
    ${plan.warnings.filter((w) => !/safe/.test(w)).map((w) => `<div class="rb-warn">⚠ ${esc(w)}</div>`).join("")}
    <div class="form-row" style="margin-top:12px"><label>Type <b>${esc(plan.table)}</b> to approve</label><input type="text" id="typed-confirm" autocomplete="off"></div>`,
    buttons: [{ label: "Cancel", value: false }, { label: "Start relocation", value: true, cls: "danger solid", onClick: () => {
      if ($("#typed-confirm").value !== plan.table) { toast("Name does not match", true); return false; }
    } }] });
  if (!ok) return;
  try {
    const res = await rbApi("POST", "job", { plan_id: plan.id });
    rb.job = res.job;
    rb.plan = null;
    $("#rb-plan").innerHTML = "";
    toast("Relocation started");
    rbDrawJob();
    rbPollJob(false);
  } catch (e) {
    toast(e.message, true);
  }
}

// ---------------------------------------------------------------- 3. job

async function rbPollJob(first) {
  try {
    const res = await rbApi("GET", "job");
    const was = rb.job?.state;
    rb.job = res.job;
    rbDrawJob();
    if (rb.job?.state === "running") {
      if (!rb.polling) {
        rb.polling = true;
        const tick = async () => {
          if (state.page !== "rebalance") { rb.polling = false; return; }
          try { const r = await rbApi("GET", "job"); rb.job = r.job; rbDrawJob(); } catch (_) { /* keep polling */ }
          if (rb.job?.state === "running") setTimeout(tick, 2000);
          else {
            rb.polling = false;
            toast(`Relocation ${rb.job?.state}`, rb.job?.state === "failed");
            rbLoad();
          }
        };
        setTimeout(tick, 1500);
      }
    } else if (!first && was === "running") rbLoad();
  } catch (_) { /* the page still works without the job panel */ }
}

const JOB_PILL = { running: "yellow", done: "green", failed: "red", cancelled: "" };
const MOVE_PILL = { pending: "", running: "yellow", done: "green", skipped: "", failed: "red" };

function rbDrawJob() {
  const box = $("#rb-job");
  const j = rb.job;
  if (!box) return;
  if (!j) { box.innerHTML = ""; return; }
  const count = (st) => j.moves.filter((m) => m.state === st).length;
  const cur = j.moves.find((m) => m.state === "running");
  const ended = j.finished ? ` · ended ${new Date(j.finished).toLocaleTimeString()} (${fmtDurMs(j.finished - j.started)})` : "";
  box.innerHTML = `<h2 style="margin-top:22px">3 · Relocation · ${esc(j.database)}.${esc(j.table)} <span class="pill ${JOB_PILL[j.state] || ""}">${esc(j.state)}${j.cancel_requested && j.state === "running" ? " · stopping" : ""}</span></h2>
    <div class="panel">
      <div class="toolbar"><span class="muted small">started by ${esc(j.started_by)} at ${new Date(j.started).toLocaleTimeString()}${ended}</span><span class="spacer"></span>
        ${j.state === "running" ? `<button class="danger" id="rb-cancel" ${canWrite() && !j.cancel_requested ? "" : "disabled"}>Cancel after this part</button>` : ""}</div>
      ${progress(j.total_bytes ? j.done_bytes / j.total_bytes : 0, `${fmtBytes(j.done_bytes)} of ${fmtBytes(j.total_bytes)}`)}
      <p class="small" style="margin:8px 0">${count("done")} moved · ${count("skipped")} skipped · ${count("failed")} failed · ${count("pending")} waiting${cur ? ` · now: <span class="mono">${esc(cur.name)}</span> (${esc(cur.step)})` : ""}</p>
      ${j.error ? `<div class="err-box">${esc(j.error)}</div>` : ""}
      <div id="rb-job-moves"></div>
      <details style="margin-top:10px"><summary class="small">Job log (${j.log.length} lines)</summary><pre class="json rb-runbook">${esc(j.log.join("\n"))}</pre></details>
    </div>`;
  const tbl = $("#rb-job-moves");
  const prevSort = tbl._sort;
  renderTable(tbl, [
    { key: "i", label: "#", num: true },
    { key: "name", label: "Part", html: (m) => `<span class="mono small">${esc(m.name)}</span>` },
    { key: "bytes", label: "Size", num: true, html: (m) => fmtBytes(m.bytes) },
    { key: "from", label: "Move", html: (m) => `${shardChip(m.from)} → ${shardChip(m.to)}` },
    { key: "state", label: "State", html: (m) => `<span class="pill ${MOVE_PILL[m.state] || ""}">${esc(m.state)}${m.state === "running" && m.step ? " · " + esc(m.step) : ""}</span>${m.message ? `<div class="sub" style="max-width:420px;white-space:normal">${esc(m.message)}</div>` : ""}` },
    { key: "took", label: "Took", num: true, html: (m) => (m.finished && m.started ? fmtDurMs(m.finished - m.started) : "") },
  ], j.moves.map((m, i) => ({ ...m, i: i + 1 })), { sortKey: prevSort?.key || "i", sortDir: prevSort?.dir || 1, limit: 500 });
  const c = $("#rb-cancel");
  if (c) c.onclick = async () => {
    try { await rbApi("POST", "job/cancel", {}); toast("The job stops after the part it is moving"); rbPollJob(false); } catch (e) { toast(e.message, true); }
  };
}
