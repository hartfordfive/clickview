# clickview

**A small web tool for observing and managing ClickHouse clusters.** It shows
the whole cluster at a glance (health checks, topology, nodes, tables, parts,
replication), has a **top-like Running queries view** that links each
distributed query to its sub-queries on the shards with a Kill button, tracks
merges and mutations, searches the query log, and has a tabbed SQL console.
It also exposes **Prometheus metrics** that ClickHouse's own endpoint does not.

It is one Go binary with the UI built in. You give it a YAML file listing
your clusters, open `http://localhost:8080`, and pick a cluster from the dropdown.
It is the ClickHouse sibling of [esadmin](https://github.com/hartfordfive/esadmin)
and works the same way.

![Running queries](docs/screenshots/07-queries.png)

---

## In 30 seconds

```bash
# 1. Try it on a local 4-node cluster (needs only the `clickhouse` binary)
make demo                     # then open http://127.0.0.1:8090

# 2. Use it for real
cp config.example.yaml config.yaml   # edit: list your clusters
make build && ./bin/clickview run -c config.yaml
```

The minimum config looks like this:

```yaml
clusters:
  - name: local
    urls: [http://localhost:8123]
```

---

## How it fits together

```
┌─────────┐  GET /, /static/*      ┌──────────────────────────────┐   HTTP 8123/8443     ┌─────────────┐
│ browser │ ─────────────────────▶ │ clickview                      │ ───────────────────▶ │ ClickHouse  │
│         │  POST /api/…/query     │  • role check (sqlguard)     │  one statement,      │ node (any)  │
│ app.js  │ ◀───────────────────── │  • readonly=2 on reads       │  JSON, query_id      │      │      │
└─────────┘  JSON / text           │  • query tree, kill          │  clickview-…           │      │ clusterAllReplicas()
                                   │  • background poller ──────┐ │                      │      ▼      │
 Prometheus ── GET /metrics ─────▶ │    (cached snapshot)       │ │                      │ every node  │
                                   └────────────────────────────┴─┘                      └─────────────┘
```

The browser never talks to ClickHouse directly. Everything goes through clickview, which:

1. **serves the UI** (`index.html`, `app.js`, `style.css`), embedded in the binary with `go:embed`. Plain JavaScript, no framework, no build step.
2. **runs SQL** at `POST /api/clusters/{cluster}/query`. Every page is built from ordinary system tables (`system.parts`, `system.replicas`, `system.processes`…). Before sending, clickview classifies the statement (read / operator / write) and checks the user's role. Reads are always sent with `readonly=2`, so ClickHouse itself refuses them if they would change anything. Credentials stay on the server.
3. **reads every node at once** with `clusterAllReplicas('<remote_cluster>', system.X)`. `displayName()` in each row says which node it came from. The remote cluster is detected automatically (see [SETUP.md](SETUP.md)).
4. **builds the query tree** at `GET /api/clusters/{cluster}/queries`: `system.processes` from every node, each sub-query linked to its `initial_query_id`.
5. **polls each cluster in the background** for `/metrics`. Prometheus scrapes read a cached snapshot, so scraping never adds load on ClickHouse.

### Example: one distributed query, seen as a tree

`SELECT country, count() FROM events GROUP BY country` sent to `ch-1`, where
`events` is a `Distributed` table over 2 shards:

```
system.processes (all nodes)                         Running queries page
──────────────────────────────────────────────       ─────────────────────────────────────────────
node   query_id  initial_query_id  is_initial         ▾ SELECT country, count() FROM events…   ch-1  [Kill]
ch-1   A         A                 1          ──▶       · SELECT `country`, count() FROM events_local  ch-4
ch-4   b7…       A                 0
```

Shard 1 is answered by `ch-1` itself (a local read, not a separate query);
shard 2 by `ch-4`. Killing the parent stops the sub-queries with it.

### Example: what happens when you click Kill

```
Browser                         clickview                                   ClickHouse
  │ POST /api/clusters/prod/queries/kill {"query_id":"A"}
  │ ───────────────────────────▶ │ operator/admin and not read_only?  → 403 if not
  │                              │ KILL QUERY WHERE query_id = 'A' ASYNC ───▶ │ connected node
  │                              │   no row back? (running on another node)   │
  │                              │ KILL QUERY ON CLUSTER 'prod' WHERE … ────▶ │ every node (via Keeper)
  │                              │ clickview_kills_total{result=…}++            │
  │ ◀─────────────────────────── │ audit log line                             │
  │ toast "Kill sent (waiting)", tree reloads
```

---

## Pages

| Page | What it shows | Built from |
|---|---|---|
| **Overview** | Health checks (red/yellow/green), topology diagram (shards × replicas), queries per minute for the last hour, storage and compression, versions | `system.clusters`, `replicas`, `disks`, `mutations`, `query_log`… |
| **Nodes** | One row per node: shard/replica, CPU, memory, disk, queries, merges vs. pool size, connections, parts, max parts per partition, replication delay, version, uptime | `system.metrics`, `asynchronous_metrics`, `disks` |
| **Databases & tables** | Every table: engine, nodes it exists on, rows (each shard once), size on disk, compression ratio, parts, partitions. Details: DDL, columns, partitions, per-node, parts. Actions: optimize, sync/restart replica, flush Distributed queue, truncate, drop | `system.tables`, `parts`, `columns` |
| **Columns** | Every column of a `db.table` glob: type, codec, stored size and share of the data, plus **type conflicts** between tables and **schema drift** between nodes | `system.columns` on all nodes |
| **Parts** | A tables × nodes grid of active parts, coloured by the worst partition (vs. `parts_to_delay_insert`), Δ when replicas of a shard disagree, plus detached parts | `system.parts`, `detached_parts` |
| **Replication** | Replicas (read-only, delay, queue, log lag, errors), the replication queue, Keeper sessions and Distributed send queues | `system.replicas`, `replication_queue`, `zookeeper_connection`, `distribution_queue` |
| **TTL** | Retention of every MergeTree table of a database on every node: rules (DELETE / MOVE / RECOMPRESS / GROUP BY, column TTLs), an **expiry timeline** of the data on disk, how much is past its TTL but still on disk, TTLs that differ between nodes, stale (not materialized) TTLs, last TTL merge, an exact "Scan rows" count. Per table: plain-language rules, partitions by expiry, TTL per node, Materialize / Change / Remove TTL | `system.tables`, `parts` (`delete_ttl_info_*`, `move_ttl_info`…), `part_log` |
| **Explore** | Browse a table's rows (time range, WHERE, rows-over-time histogram with a y scale and per-bar counts, estimated from the primary index or a sample on large tables, top values) with **dynamic fields**: named ClickHouse expressions (regex extract, JSON key, key=value, map value, custom) kept in your browser and added to the SELECT as `expr AS name`, usable in WHERE. A preview runs a field on 100 rows. A **time field** picker per table (any Date/DateTime column, or a dynamic field typed DateTime) drives the time range, the histogram and the sort; it defaults to the sorting key's time column. Nothing is changed on the server | the table itself |
| **Running queries** | The top-like view: tree or flat, filters by kind/user/text, progress, memory, threads, EXPLAIN, Kill | `GET /api/…/queries` |
| **Merges & mutations** | Running merges with progress and ETA; mutations with parts to do, fail reason and Kill | `system.merges`, `mutations` |
| **Query log** | Recent queries, **top patterns** (`normalizeQuery`, total/avg/p95 time) and errors, with filters and profile events | `system.query_log` on all nodes |
| **SQL console** | Tabs, history, examples, table/JSON/text results, CSV export, Format SQL, EXPLAIN, Kill for the running statement | `POST /api/…/query` |
| **Backups** | BACKUP / RESTORE history and status; start one from an editable statement | `system.backups` |
| **Rebalance shards** | After adding nodes: copy missing databases and tables to them (`CREATE … IF NOT EXISTS`), see how each table is spread over the shards, get a plan of part moves that evens it out, and run it after approval (ReplicatedMergeTree: `FETCH PART` → `ATTACH PART` on the new shard, `DROP PART` on the old one), with live progress and cancel. See [docs/REBALANCE.md](docs/REBALANCE.md) | `system.tables`, `parts`, `replicas` on each node |
| **Settings** | Server, query/profile and MergeTree settings, "only changed" by default | `system.server_settings`, `settings`, `merge_tree_settings` |
| **Fleet** | Every configured cluster side by side: version, nodes, disk, queries, parts, replication, failed queries | each cluster's `system.*` tables |
| **Dashboards, Alerts, Reports, Audit log** | Tenant features, free like everything else: shared Explore views and SQL dashboards, threshold alerts to Slack / email / PagerDuty / Alertmanager / webhooks, scheduled CSV reports, and a searchable audit log. See [docs/TENANT.md](docs/TENANT.md) | your SQL, the `storage:` backend |

**Settings** (top right) shows what clickview remembers for you, saved on the server in the `storage:` backend
(files, SQLite or PostgreSQL) so it follows you to any browser: filters, checkboxes,
time ranges, row limits and refresh intervals of every page, SQL console tabs and history, Explore dynamic fields
and columns. **Export** saves them to a JSON file and **Import** restores it (merge or replace; every entry is
validated and unknown ones are skipped). No credentials are ever stored or exported: ClickHouse passwords live in
the server config, and secrets found in saved SQL (`IDENTIFIED BY '…'`, `s3(…, 'key', 'secret')`, `password = '…'`)
are replaced by `'***'` in the export.

The **Who am I** button shows the clickview login and role, the ClickHouse
account, its grants (`SHOW GRANTS FINAL`), quota usage and a ✓/✗ table of what
that account allows in clickview.

### TTL page

```
              -30d   -7d   now  +7d  +30d   +90d          +1y      ← shared √ scale of "days from now"
otel_logs      ·      ·  ▆▇│▇▇▇▇▇▇▇▇▇▇▇▇▇▌     ·             ·      DELETE 30 days
events_local   ·      ·    │          ·      ▌             ▐       DELETE 90 days, but parts still expire in 2 years:
                                              ↑ retention  ↑ parts  TTL changed without MATERIALIZE TTL
               ▇ red: past TTL, still on disk  ▇ amber: expiring today  ▇ green: later
```

Each bar is the data on disk grouped by the day it expires (`delete_ttl_info_max` of its parts).
Data past its TTL is normal for a while: TTL is applied by background merges, at most every
`merge_with_ttl_timeout` (4 h), and with `ttl_only_drop_parts = 1` a part is only dropped once all
its rows expired. The page says which case applies; "How ClickHouse applies a TTL" draws the cycle.
A TTL changed with `materialize_ttl_after_modify = 0` leaves old parts with their old expiry, which
part metadata cannot reveal: **Scan rows** counts rows already past the TTL with a full scan of every node.
Open a table's TTL tab directly with `#/<cluster>/ttl?table=db.table`.

### Health checks

The badge next to the cluster picker re-runs these every 30 s:

| Check | Yellow | Red |
|---|---|---|
| Nodes answering `clusterAllReplicas()` | | any missing |
| Read-only replicas / expired Keeper sessions | | any |
| Replication delay (`absolute_delay`) | > 5 min | > 1 h |
| Replication queue entries failing (> 3 tries) | any | |
| Disk usage (local disks) | ≥ 80 % | ≥ 90 % |
| Parts in one partition (`MaxPartCountForPartition`) | ≥ ⅓ of `parts_to_delay_insert` | ≥ `parts_to_delay_insert` |
| Mutations | running > 1 h | failing (`latest_fail_reason`) |
| Distributed send queues | errors, or > 1000 files | |
| Detached parts (broken, unexpected…) | any | |
| Queries running > 10 min | any | |

---

## Configuration

See [config.example.yaml](config.example.yaml) for every option. The main ones:

```yaml
listen: "127.0.0.1:8080"
clusters:
  - name: prod
    urls: [https://ch1:8443, https://ch2:8443]   # failover on connection errors
    username: clickview
    password: ${CH_PROD_PASSWORD}                # or password_file:
    remote_cluster: prod                         # default: detected; "-" = this node only
    read_only: false                             # true: only reads, whatever the role
```

### Roles

| | viewer | operator | admin |
|---|:-:|:-:|:-:|
| Every page, `SELECT` / `SHOW` / `DESCRIBE` / `EXPLAIN` in the console | ✓ | ✓ | ✓ |
| Kill queries and mutations | | ✓ | ✓ |
| `SYSTEM FLUSH LOGS`, `SYSTEM DROP … CACHE`, `SYSTEM SYNC/RESTART REPLICA`, `SYSTEM START …`, `CHECK TABLE` | | ✓ | ✓ |
| `OPTIMIZE`, `TRUNCATE`, `DROP`, `ALTER`, `INSERT`, `CREATE`, `BACKUP`, anything else | | | ✓ |

Without an `auth:` block everyone is an admin, which is only allowed on a
loopback address. [SETUP.md](SETUP.md) has the matching ClickHouse grants.

### How a statement is classified

```
"SELECT …", "WITH …", "SHOW …", "DESCRIBE …", "EXPLAIN …", "EXISTS …"   → read      (readonly=2)
"KILL QUERY|MUTATION …", "SYSTEM FLUSH LOGS", "SYSTEM DROP MARK CACHE",
"SYSTEM SYNC|RESTART REPLICA …", "SYSTEM START …", "CHECK TABLE …"       → operator
anything else, including "SYSTEM DROP REPLICA" and "SYSTEM STOP MERGES"  → write     (admin)
"SELECT 1; DROP TABLE t"                                                → refused: one statement at a time
```

Comments and string contents are ignored when classifying, so
`/* SELECT */ DROP TABLE t` is a write and `SELECT 'DROP TABLE'` a read.

---

## Prometheus metrics

ClickHouse already exports `system.metrics`, `system.events` and
`system.asynchronous_metrics` itself (`<prometheus>` in `config.xml`, port
9363). clickview does not repeat them; it adds what needs a query across the
cluster:

| Metric | Labels | Meaning |
|---|---|---|
| `clickview_poll_up` | cluster | 1 if the cluster answered the last poll |
| `clickview_nodes`, `clickview_nodes_unreachable` | cluster | nodes in `system.clusters` / not answering `clusterAllReplicas()` |
| `clickview_queries_running` | cluster, node | running queries (incl. sub-queries) |
| `clickview_queries_max_elapsed_seconds` | cluster, kind | age of the oldest running query per kind |
| `clickview_queries_long_running` | cluster, kind | queries older than `long_query_threshold` |
| `clickview_queries_memory_bytes` | cluster, node | memory used by running queries |
| `clickview_merges_running`, `clickview_merges_max_elapsed_seconds` | cluster, node | merges and the longest one |
| `clickview_mutations_unfinished`, `_stuck`, `_failing` | cluster | mutations not done / older than `stuck_mutation_after` / with a fail reason |
| `clickview_parts_max_per_partition` | cluster, node | worst partition, to compare with… |
| `clickview_parts_to_delay_insert` | cluster | …the MergeTree setting where inserts slow down |
| `clickview_replication_queue_failing`, `_max_age_seconds` | cluster, node | queue entries with an exception / oldest entry |
| `clickview_kills_total` | cluster, target, result | kills sent from the UI |
| `clickview_clickhouse_request_duration_seconds` | cluster, kind, code | latency of clickview → ClickHouse calls |
| `clickview_http_requests_total` | route, code | requests served |

Example alerts:

```yaml
- alert: ClickHouseTooManyParts
  expr: clickview_parts_max_per_partition > 0.5 * on(cluster) group_left clickview_parts_to_delay_insert
  for: 10m
- alert: ClickHouseMutationFailing
  expr: clickview_mutations_failing > 0
  for: 15m
- alert: ClickHouseNodeUnreachable
  expr: clickview_nodes_unreachable > 0
  for: 2m
```

---

## Screenshots

| | |
|---|---|
| ![Overview](docs/screenshots/01-overview.png) Overview | ![Nodes](docs/screenshots/02-nodes.png) Nodes |
| ![Tables](docs/screenshots/03-tables.png) Databases & tables | ![Columns](docs/screenshots/04-columns.png) Columns |
| ![Parts](docs/screenshots/05-parts.png) Parts | ![Replication](docs/screenshots/06-replication.png) Replication |
| ![Merges](docs/screenshots/08-merges.png) Merges & mutations | ![Query log](docs/screenshots/10-querylog-top.png) Query log, top patterns |
| ![Console](docs/screenshots/11-console.png) SQL console | ![Settings](docs/screenshots/12-settings.png) Settings |
| ![TTL](docs/screenshots/13-ttl.png) TTL audit | ![TTL of a table](docs/screenshots/14-ttl-table.png) TTL of one table |

Regenerate them with `make demo` running and `scripts/screenshots.sh` (headless Chrome).

---

## Demo cluster

`make demo` needs nothing but the `clickhouse` binary (`brew install clickhouse`):

```
scripts/demo-cluster.sh start   4 servers on 127.0.0.1, data in ./.demo
                                ┌─ shard 1 ─────────────┐ ┌─ shard 2 ─────────────┐
                                │ ch-demo-1  :18121 ★   │ │ ch-demo-3  :18123     │
                                │ ch-demo-2  :18122     │ │ ch-demo-4  :18124     │
                                └───────────────────────┘ └───────────────────────┘
                                ★ also runs ClickHouse Keeper (:19181)
scripts/populate.sh             database clickview_demo: events (Distributed → ReplicatedMergeTree),
                                http_logs, users (ReplacingMergeTree), a materialized view, …
scripts/load.sh                 slow distributed SELECTs ("analyst"), INSERTs ("etl"),
                                a few errors and one mutation that fails on purpose
clickview                         http://127.0.0.1:8090 (config.demo.yaml)
```

### OpenTelemetry logs test data

`scripts/otel-logs.sh` creates `otel.otel_logs` with the exact schema of the OTel Collector ClickHouse exporter
(same columns, codecs, skip indexes, partitioning and TTL) and fills it inside ClickHouse with `INSERT … SELECT FROM numbers()`:

```bash
scripts/otel-logs.sh                    # 1M rows on localhost:8123 (default / changeme)
scripts/otel-logs.sh -n 50m -d 14 -r    # recreate, then 50M rows over the last 14 days
scripts/otel-logs.sh -c prod -n 100m    # ON CLUSTER: ReplicatedMergeTree + otel_logs_dist (Distributed)
```

Rows look like a small microservice shop: 12 services with pods, versions and k8s/cloud resource attributes,
~55% INFO, 37% DEBUG, 6% WARN, 2% ERROR/FATAL, HTTP attributes, and trace ids on 70% of rows (shared by groups of 6 rows).
About 200k rows/s on a laptop, ~65 bytes per row on disk (8× compression).

`scripts/ttl-demo.sh` then puts the demo tables in different TTL states (expired data waiting for a TTL
merge, a TTL changed without materializing it, a column TTL, a TTL that differs between shards, no TTL).

With Docker instead: [docs/demo-cluster.md](docs/demo-cluster.md) sets up a two-node replicated cluster with Keeper (`docker/cluster/`).

`make demo-stop` stops the servers; delete `.demo/` to start from scratch.
`scripts/populate.sh` also works against a real cluster (`CH_URL`, `CH_USER`, `CH_PASSWORD`, `CLUSTER`).

---

## Project layout

```
main.go, version.go          command line (run / version / help)
internal/config              YAML config, validation, secure defaults
internal/ch                  ClickHouse HTTP client: failover, auth headers, settings, query_id
internal/sqlguard            statement classifier (read / operator / write)
internal/topology            remote cluster detection and node list
internal/queries             system.processes → parent/child tree + summary
internal/metrics             background poller and Prometheus collector
internal/server              routes, role checks, kill endpoints, auth, browser protections
internal/rebalance           schema copy to new nodes, shard balance planner, part-move jobs
internal/tenant                 tenant features: alerts, reports, shared views, dashboards, audit log, fleet
web/static                   index.html, app.js, style.css (embedded)
scripts/                     demo cluster, test data, load generator, screenshots
```

## Command line

```
clickview run -c config.yaml [-listen :8080] [-debug]
clickview version
clickview help
```

## Building

```bash
make build      # bin/clickview
make test       # go vet, go test, node --check app.js
make release    # dist/clickview-<version>-<os>-<arch>.tgz for 6 platforms + SHA256SUMS
make docker     # clickview:<version>, distroless, runs: clickview run -c /etc/clickview/config.yaml
```

The version comes from `VERSION.txt`; the commit and build date are added by the Makefile.

## Security

* Listens on `127.0.0.1` by default and refuses other addresses without `auth:` (or `insecure_allow_no_auth`).
* Logins: HTTP basic auth, passwords ≥ 12 characters, constant-time compare, 10 failures per IP per 5 minutes.
* Every change needs the `X-Clickview-Request` header and a same-origin request (CSRF), and the `Host` header is checked (DNS rebinding).
* Strict CSP, no inline scripts, `X-Frame-Options: DENY`, `no-store` on the API.
* Reads run with `readonly=2`; one statement per request; console results capped (`console.max_rows`, `max_execution_time`).
* ClickHouse credentials stay on the server and go in headers, never URLs. Audit log of every non-read statement.

## License

Copyright 2026 Alain Lefebvre. Apache 2.0, see [LICENSE](LICENSE).
