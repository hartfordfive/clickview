# Changelog

All notable changes to clickview are listed here. Versions follow
[semantic versioning](https://semver.org/).

## [0.2.0] - unreleased

### Added
- **Fleet page**: every configured cluster side by side (version, nodes, disk,
  queries, parts, replication, failed queries), with problems highlighted.
- **Alerts**: a read-only SQL query, a threshold and a check interval, with
  ok → pending → firing → resolved states, templates (replication lag, too
  many parts, disk full, failed queries…), a preview and a test send.
  "🔔 Alert…" in Explore turns a search into an alert.
- **Notification channels** (`tenant.channels`): Slack, email, PagerDuty,
  webhooks and Alertmanager (all peers, custom labels, re-sent while firing).
- **Dashboards**: up to 30 shared SQL panels (number, table, bars, line) with
  a dashboard time range, drag-to-reorder and half/full width.
- **Scheduled reports**: a query's results as CSV by email, Slack or webhook,
  hourly to monthly in any time zone.
- **Audit log** (admins): writes, refused statements, kills, failed logins and
  changes to tenant items, with filters, CSV export and a retention period.
- **Explore**: saved views (private or shared, openable by link), a "Debug
  query" button, and a histogram with a y-axis scale and per-bar counts on
  hover. On large tables the histogram is estimated from the primary index
  (`mergeTreeIndex()`) or a sample instead of a full scan, with a "count
  exactly" switch.
- **Rebalance shards** (Tools, see `docs/REBALANCE.md`): copy missing schemas
  to new nodes, see how balanced each table is across shards, and plan and run
  part moves (`FETCH`/`ATTACH`/`DROP PART`) as an approved background job.
- **Storage backends** (`storage:`): keep tenant data and user preferences in
  files (default), SQLite or Postgres. Preferences (console tabs, Explore
  fields…) now follow the user to any browser.
- Config: `tenant:` block (`public_url`, `audit`, `smtp`, `channels`),
  `node_url`/`node_urls` to reach nodes directly, and optional `/debug/pprof/`
  on its own listener (`server.pprof`). `/healthz` works by IP even with
  `server.allowed_hosts`.
- Docs: `docs/TENANT.md`, and a "Tenant features" section on the product site.

### Changed
- The team features are now called tenant features: the config block is
  `tenant:` (the old name `team:` is still read).
- Sidebar: Fleet at the top, a "Tenant" group, and "Rebalance shards" under Tools.
- "Runtime fields" are now "dynamic fields" (old saved views still open).
- Tenant API routes return lists as `[]`, never `null`.

## [0.1.0] - 2026-11-28

First release: a single Go binary that serves a web UI for watching and
managing one or more ClickHouse clusters.

### Added
- **Cluster health**: an Overview with red/yellow/green health checks, a
  shards × replicas topology diagram, queries per minute, storage and
  versions, and a Nodes page with CPU, memory, disk, merges and replication
  delay per node.
- **Data and schema**: Databases & tables, Columns (type conflicts and schema
  drift between nodes), Parts (too many parts, replicas that disagree,
  detached parts), Replication (queues, Keeper, Distributed sends) and TTL
  (rules and an expiry timeline of the data on disk).
- **Queries**: running queries with EXPLAIN and Kill, merges and mutations,
  the query log with top patterns and errors, and a SQL console with tabs,
  history and CSV export.
- **Explore**: browse a table's rows by time range and WHERE, with a
  rows-over-time histogram, top values and runtime fields (named expressions
  added at query time).
- **Operations**: backups, server and MergeTree settings, roles and logins,
  a `/metrics` endpoint with cluster metrics for Prometheus (served from a
  cached snapshot, so scrapes add no load on ClickHouse), and the product site.
