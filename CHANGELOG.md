# Changelog

All notable changes to clickview are listed here. Versions follow
[semantic versioning](https://semver.org/).

## [0.2.0] - unreleased

Every feature below is free and on for everyone. There is no paid edition and
no license key.

### Added
- **Alerts page**: a rule is a read-only SQL query that returns one number,
  a comparison and a threshold, checked every N seconds (30 s minimum). States
  go ok → pending → firing → resolved, with a "for N checks" delay, optional
  notification on query errors, and state kept across restarts so nothing is
  sent twice.
- Alert templates: replication lag, read-only replicas, too many parts in a
  partition, disk full, failed queries and stuck mutations. Includes a preview
  ("would it fire now?") and a "send a test" button.
- "🔔 Alert…" in Explore turns the current search into a row-count alert.
- "Debug query" in Explore shows the SQL the current search sends to ClickHouse
  (rows and histogram) without running it, with copy and "Open in console".
- **Notification channels** set up in the config (`team.channels`): Slack,
  email (SMTP), PagerDuty (Events API v2), generic webhooks and Prometheus
  Alertmanager.
- Alertmanager channels post to every peer listed under `urls:` (the peers
  remove duplicates), add custom `labels` for routing, and re-send firing
  alerts on every check so silences, grouping and inhibition work.
- **Saved views in Explore**: save a search (table, filter, time range,
  columns, dynamic fields) as private or shared, and open a shared one from a
  link (`#/<cluster>/explore?view=<id>`).
- **Dashboards page**: up to 30 SQL panels (number, table, bars, line) with a
  dashboard time range (`{range}` in panel queries), shared with the team.
- **Scheduled reports page**: send a query's results as CSV (up to 100,000
  rows) by email, Slack or webhook, hourly, daily, weekly or monthly in any
  time zone, with "Run now" and last-run status.
- **Audit log page** (admins): every write statement, refused statement,
  query or mutation kill, failed login, and change to alerts, views,
  dashboards and reports, with filters and CSV export. Kept in the storage
  backend (one JSON-lines file per day with `type: file`), deleted after
  `team.audit.retention_days` (default 90). `team.audit.log_reads: true` also
  records SELECTs from the SQL console.
- **Fleet page**: every configured cluster side by side (version, uptime,
  nodes, worst disk, running queries, parts per partition, replication,
  failed queries in the last hour), with problems highlighted. No limit on
  the number of clusters.
- **Storage backends**: a new `storage:` config block says where clickview
  keeps alerts, views, dashboards, reports, preferences and the audit log:
  `type: file` (default, JSON files in `dir`, `./clickview-data`), `sqlite`
  (one database file, `path`) or `postgres` (`dsn` or `dsn_file`; tables are
  created on start). `team.data_dir` is still read as the old name of
  `storage.dir`.
- **Preferences saved on the server**: page choices, SQL console tabs and
  history, and Explore's dynamic fields and columns are saved per user in the
  storage backend, so they follow the user to any browser. What a browser
  already has is uploaded the first time. New API: `GET` and `PATCH /api/prefs`.
- New `team:` config block: `public_url` for links in alerts and reports,
  `audit`, `smtp` and `channels`. See `docs/TEAM.md` and `config.example.yaml`.
- `docs/TEAM.md` documents the team features, their config and API.
- Product site: a "Team features" section with screenshots.

### Changed
- The sidebar has a Fleet link at the top and a new "Team" group (Dashboards,
  Alerts, Reports, Audit log).
- Team-feature API routes always return lists as `[]`, never `null`.
- "Runtime fields" in Explore are now called "dynamic fields". Saved views
  store them as `dynamic_fields`; views saved as `runtime_fields` still open.

## [0.1.0] - 2026-11-28

- First release: overview and health checks, nodes, databases and tables,
  columns, parts, replication, TTL, Explore with runtime fields, running
  queries, merges and mutations, query log, SQL console, backups, settings,
  roles and logins, Prometheus metrics, and the product site.
