# Rebalance shards

**In short:** after you add nodes to a ClickHouse cluster, the **Rebalance shards**
page (Tools → Rebalance shards) copies your table schemas to the new nodes,
shows how each table's data is spread over the shards, proposes which parts to
move so every shard holds its share, and, once you approve, moves them.

ClickHouse itself never moves existing data to a new shard: new rows follow the
Distributed table's weights, old rows stay where they are. This page does that
part for you.

```mermaid
flowchart LR
  A["Add nodes<br/>(remote_servers, macros)"] --> B["1 · Copy schemas<br/>CREATE … IF NOT EXISTS<br/>on each node that lacks them"]
  B --> C["2 · Plan<br/>parts per shard,<br/>biggest that fit first"]
  C --> D["3 · Approve & move<br/>FETCH PART → ATTACH PART<br/>on the new shard,<br/>DROP PART on the old one"]
```

## Before you start

1. Add the new nodes to `<remote_servers>` on **every** node (ClickHouse reloads
   it without a restart), each with its own `{shard}` and `{replica}` macros.
2. clickview must reach every node's HTTP port **directly**, because each step
   runs on a given node. For each node it tries, in order:
   1. the node's entry in `node_urls` (by `host_name`, or `host_name:port`
      with the native port from `system.clusters`);
   2. any of the cluster's own `urls` that turns out to be that node (clickview
      asks each url which shard and replica it is). So a config that lists
      every node, like `urls: [http://127.0.0.1:8124, http://127.0.0.1:8125]`,
      needs nothing more;
   3. `node_url` with `{host}` replaced. Default: the scheme and port of the
      first `url` with the node's `host_name`, e.g. `http://ch2:8124`.

   Set `node_urls` or `node_url` when that is not enough (a load balancer in
   `urls`, Docker port mappings, several nodes on one host):

   ```yaml
   clusters:
     - name: lab
       urls: [http://localhost:8124]
       username: clickview_admin
       node_urls:                  # by host_name, or host_name:port
         ch1: http://localhost:8124
         ch2: http://localhost:8125
     - name: prod
       urls: [https://ch-lb.example.com:8443]
       node_url: "https://{host}.ch.internal:8443"   # {host} = host_name
   ```

   When a node cannot be reached, the page says which URL it tried and where
   that URL came from, and shows the `node_urls` lines to add.

   Before it runs anything on a node, clickview checks that the node it
   reached reports itself (`is_local`) as that shard and replica in
   `system.clusters`. A wrong URL is refused, never used.
3. Copying schemas and moving parts are **admin** actions, refused on a
   `read_only` cluster. The ClickHouse account needs, on every node:

   ```sql
   GRANT ON CLUSTER prod
     SELECT, CREATE DATABASE, CREATE TABLE, CREATE VIEW, CREATE DICTIONARY,
     ALTER FETCH PARTITION, INSERT, ALTER DELETE, SYSTEM MERGES
   ON *.* TO clickview_admin;
   ```

## 1 · Copy table schemas

clickview reads `system.databases` and `system.tables` on every node and lists
what some nodes have and others don't. Each missing object is copied from a
node that has it (one of the same shard when there is one), as
`CREATE … IF NOT EXISTS`, so nothing that exists is ever changed. Statements
run node by node in this order: databases, tables, dictionaries, Distributed
tables, views, materialized views.

Example: table `app.events_local` exists on shard 1 only. On `ch3` (shard 2)
clickview runs:

```sql
CREATE TABLE IF NOT EXISTS app.events_local (`ts` DateTime, …)
ENGINE = ReplicatedMergeTree('/clickhouse/tables/{shard}/app/events_local', '{replica}')
PARTITION BY toYYYYMM(ts) ORDER BY (kind, ts)
```

`{shard}` and `{replica}` stay macros, so ch3 gets its own Keeper path for
shard 2. When a table's path uses `{uuid}` (the default path of
`ReplicatedMergeTree()` without arguments), clickview keeps the table's UUID
(`CREATE TABLE … UUID '…'`) so all replicas agree on the path. Tables of a
`Replicated` database are skipped: that engine copies them itself. A node that
lacks a macro the statement uses is flagged.

## 2 · Plan

For each MergeTree table the page shows its size on each shard (from one
replica per shard) and how far the worst shard is from its share. The share
follows the shard weights of `<remote_servers>`.

**Plan…** reads every active part of the table on every shard and proposes
moves. The planner repeatedly takes the shard most over its share and the one
most under it, and moves the largest part that does not overshoot, until every
shard is within the tolerance (10% by default). You can change the tolerance,
cap the number of moves, and skip parts over a size.

Example: two shards of 96 MB and a new empty one. Target: 64 MB each. The
plan moves parts of about 32 MB from each old shard to the new one.

Parts are never split. A table made of a few huge parts may not balance
exactly; the plan says so. The plan also warns about:

- a **Distributed table with a sharding key** other than `rand()` over this
  table: after the move, rows no longer live on the shard their key points to
  (`optimize_skip_unused_shards` queries may miss them);
- **Replacing / Collapsing / Aggregating / Summing** engines: their merges only
  combine rows within one shard;
- non-replicated tables: the plan and its SQL are shown, but clickview cannot
  move them (FETCH PART needs Keeper).

**Show SQL runbook** gives the same steps as SQL to run by hand.

## 3 · Approve and move

**Approve & start relocation** asks you to type the table name, then a
background job moves the parts one by one:

| Step | Runs on | Statement |
|---|---|---|
| 0 | every replica of the source shards | `SYSTEM STOP MERGES db.t` (so a part is not merged away mid-move) |
| check | a source replica | is the part still active? if not, it is skipped |
| ① | a replica of the new shard | `ALTER TABLE db.t FETCH PART 'p' FROM '<source shard keeper path>'` |
| ② | same replica | `ALTER TABLE db.t ATTACH PART 'p'` (replicated to its shard-mates) |
| ③ | a source replica | `ALTER TABLE db.t DROP PART 'p'` (replicated to its shard-mates) |
| end | every replica of the source shards | `SYSTEM START MERGES db.t`, also after an error or a cancel |

Data goes replica to replica over the interserver port, not through clickview.
Between ② and ③ the part's rows are on both shards for a moment, so a query
through a Distributed table may count them twice. Materialized views are not
triggered by ATTACH, so their targets are not double-counted.

The page follows the job live (progress, each move's state, a log). **Cancel**
stops after the part being moved. If a step fails, the job stops and says what
state that part is in, for example:

- FETCH failed: nothing changed.
- ATTACH failed: the copy is in the new replica's `detached` folder (see Parts →
  Detached parts); the source still has the part.
- DROP failed: the rows are on both shards; the message gives the `DROP PART`
  to run.

Every step is written to the audit log (`rebalance.*` actions). A plan is kept
on the server for an hour, and the job runs exactly the moves you approved.
Only one job runs per cluster at a time; jobs are not resumed after clickview
restarts (make a new plan: parts already moved are no longer on the old shard).

## API

| Method | Path | What |
|---|---|---|
| GET | `/api/clusters/{c}/rebalance/schema` | missing databases and tables per node, with statements |
| POST | `/api/clusters/{c}/rebalance/schema/apply` | `{"ids": [...]}` run those statements (admin) |
| GET | `/api/clusters/{c}/rebalance/tables` | size of every MergeTree table per shard |
| POST | `/api/clusters/{c}/rebalance/plan` | `{"database","table","options":{"tolerance_pct","max_moves","max_part_bytes"}}` |
| GET | `/api/clusters/{c}/rebalance/job` | the latest job and its progress |
| POST | `/api/clusters/{c}/rebalance/job` | `{"plan_id"}` start moving (admin) |
| POST | `/api/clusters/{c}/rebalance/job/cancel` | stop after the current part (admin) |
