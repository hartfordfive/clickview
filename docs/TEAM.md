# clickview team features

These features are free and on for everyone, with no license key. They help
a team share the work of looking after ClickHouse:

| Feature         | Where                                                                   |
|-----------------|-------------------------------------------------------------------------|
| Alerts          | Alerts page: SQL + threshold rules sent to Slack, email, PagerDuty, Alertmanager, webhooks |
| Saved views and dashboards | Saved and shared Explore searches, Dashboards page          |
| Audit log       | Audit log page: who ran what, changed what, killed what, failed to log in |
| Scheduled reports | Reports page: scheduled CSV exports by email or Slack                 |
| Fleet           | Fleet page: every configured cluster side by side (no cluster limit)    |

## Configuration

```yaml
storage:                          # where everything below is saved (see "Storage")
  type: file                      # file (default), sqlite or postgres
  dir: ./clickview-data
team:
  public_url: https://clickview.example.com
  audit:
    retention_days: 90
    log_reads: false              # true also records SELECTs from the SQL console
  smtp: { host: smtp.example.com, port: 587, username: ..., password_file: ..., from: ..., tls: starttls }
  channels:
    - { name: ops-slack, type: slack,     url: ${SLACK_WEBHOOK_URL} }
    - { name: oncall,    type: pagerduty, routing_key: ${PAGERDUTY_ROUTING_KEY} }
    - { name: am,        type: alertmanager, urls: [http://am-0:9093, http://am-1:9093, http://am-2:9093], labels: { team: data } }
    - { name: dba-team,  type: email,     to: [dba@example.com] }
    - { name: hooks,     type: webhook,   url: https://hooks.example.com/clickview }
```

Alertmanager channels get alerts only (not reports). List every peer of an
Alertmanager cluster under `urls:` (a single `url:` also works): each alert
goes to all peers at once, as Alertmanager recommends, and the peers remove
the duplicates. It counts as sent when at least one peer accepts it; a peer
that refuses is logged with its URL (password hidden). Each alert is posted to
`/api/v2/alerts` with labels `alertname` (the rule name), `cluster`, `rule_id`,
`source=clickview`, `severity=warning` plus the channel's `labels`, and is sent
again on every evaluation while it fires, so Alertmanager's grouping,
silences, inhibition and routing all apply. A resolved alert is sent with
`endsAt` = now.

Channels live in the config file, not the UI, because they hold secrets.
Everything else is saved in the storage backend described below.

## Storage

Alerts and their state, saved views, dashboards, report schedules, each
user's preferences and the audit log are saved in one backend, picked by the
`storage:` block:

| `type`     | Where | Settings |
|------------|-------|----------|
| `file` (default) | JSON files (written atomically, mode 0600) and one JSON-lines audit file per day in `dir` | `dir`, default `./clickview-data` |
| `sqlite`   | One SQLite database file (pure Go driver, no cgo) | `path`, default `<dir>/clickview.db` |
| `postgres` | A PostgreSQL database. clickview creates tables `clickview_records` and `clickview_audit` on start | `dsn` (e.g. `postgres://clickview:${CLICKVIEW_PG_PASSWORD}@db:5432/clickview?sslmode=require`) or `dsn_file` |

`team.data_dir`, the old name of `storage.dir`, is still read. Each clickview
loads the store at startup and keeps it in memory, so two clickview
processes must not share one store. Switching backends starts empty: the data
of the old backend is not copied. Back up the folder, the SQLite file or the
database.

### Preferences
What each user's browser remembers (page filters and choices, SQL console tabs
and history, Explore's dynamic fields and columns, refresh intervals) is saved
under their user name, so it follows them to any browser. The browser keeps a
working copy in localStorage; the first time a user opens this version, what
their browser already has is uploaded. Without `auth:`, every visitor shares
one set of preferences (user `local`). Limits: 2,000 keys and 4 MB per user.
API: `GET /api/prefs`, and `PATCH /api/prefs` with
`{"set": {"clickview.<key>": "<value>" | null}, "replace": false}`.

## Features

### Alerts
A rule is a read-only SQL query on one cluster that returns one number, an
operator and a threshold (`value > 30`). It runs every N seconds (minimum 30).
States: `ok` → `pending` (breached, waiting `for` checks) → `firing` → back to
`ok` (a "resolved" message is sent). Query errors give `error` and are only
sent if "notify on errors" is on. State is saved, so a restart does not re-send.
Templates: replication lag, read-only replicas, too many parts, disk full,
failed queries, stuck mutations. Operators and admins create alerts; viewers
can see them. From Explore, "Alert on this search" pre-fills a count rule.

### Saved views and dashboards
Explore searches (table, filter, time range, columns, dynamic fields) can be
saved as private or shared. Shared views are listed for everyone and open from
a link (`#/prod/explore?view=v_…`). Dashboards are up to 30 SQL panels
(number, table, bars, line). `{range}` in a panel query becomes the dashboard's
time range. Owners and admins edit; everyone sees shared ones.

### Audit log
Every change and every risky action is one event. With the file backend it is
one JSON line in `<dir>/audit/audit-YYYY-MM-DD.jsonl`; with SQLite and
PostgreSQL it is one row of `clickview_audit`:

```json
{"time":"2026-11-29T14:02:11Z","user":"olga","role":"operator","remote":"10.0.4.7",
 "cluster":"prod","action":"query.write","target":"ALTER TABLE logs.events DELETE WHERE …",
 "outcome":"ok"}
```

Recorded: SQL console writes (and reads if `log_reads`), refused statements,
query and mutation kills, failed logins, and create/update/delete of alerts,
views, dashboards and reports. Days older than `retention_days` are deleted.
The Audit log page (admins only) filters by time, user, cluster, action,
outcome and text, and exports CSV. Ship the folder to your SIEM if you need
tamper-evidence.

### Scheduled reports
A report is a read-only query sent as a CSV attachment on a schedule: hourly
(at minute M), daily (at HH:MM), weekly (weekday + time) or monthly (day 1–28
+ time), in any time zone. Up to 100,000 rows. "Run now" sends it immediately.
The page shows the last run, row count, status and next run.

### Fleet
One table of every configured cluster: version, uptime, nodes, worst disk,
running queries, max parts in a partition, replication problems and failed
queries in the last hour. Problems are coloured. Click a row to open that cluster.

## API

| Method | Path | Notes |
|---|---|---|
| GET/POST, PUT/DELETE `/{id}` | `/api/alerts` | |
| POST | `/api/alerts/preview`, `/api/alerts/{id}/test-notify` | |
| GET/POST, PUT/DELETE `/{id}` | `/api/views`, `/api/dashboards` | |
| GET/POST, PUT/DELETE `/{id}`, POST `/{id}/run` | `/api/reports` | |
| GET | `/api/audit` (`?format=csv`) | admins only |
| GET | `/api/fleet` | |

## Where the code is

`internal/team/` (the package name is historical), `internal/server/team.go`
and `web/static/team.js`. The config block is still called `team:`.
