# helper_scripts

Small scripts that create test data on a ClickHouse cluster so you can try
clickview's features by hand and see what they do. They only need `bash` and
`curl`.

| Script | What it is for |
|---|---|
| [`rebalance-test.sh`](rebalance-test.sh) | **Tools → Rebalance shards**: schema copy and moving parts between shards |

## rebalance-test.sh

### In one sentence

It makes a cluster deliberately "wrong" (a table that exists on one shard
only, and a table whose data all sits on one shard), so you can let clickview
fix it and then check that it did.

### What it sets up

```
                 before (after `setup`)                after clickview
            ┌───────────── ch1 ─────────────┐   ┌──── ch1 ────┐ ┌──── ch2 ────┐
 schema     │ rbtest_schema.events          │   │ events      │ │ events      │  ← copied
 copy       │   (created on ch1 only)       │   │             │ │ (same DDL)  │
            ├───────────────────────────────┤   ├─────────────┤ ├─────────────┤
 rebalance  │ rbtest.events                 │   │ rbtest.     │ │ rbtest.     │
            │ ██ ██ ██ ██ ██ ██ ██ ██ ██ ██ │   │ events      │ │ events      │
            │ ~10 parts, 100% of the rows   │   │ ██ ██ ██ ██ │ │ ██ ██ ██ ██ │
            └───────────────────────────────┘   │ ~50%        │ │ ~50%        │
              ch2: no schema db, empty table    └─────────────┘ └─────────────┘
```

- `rbtest_schema.events` is created on **ch1 only**, without `ON CLUSTER`.
  ch2 has neither the database nor the table, so the schema copy has work to do.
- `rbtest.events` is a `ReplicatedMergeTree` created `ON CLUSTER`, so it
  exists on both shards. Eight separate `INSERT`s go to **ch1 only**, with
  merges paused, so shard 01 has about ten parts and shard 02 has nothing.

Both tables use the cluster's macros:
`ReplicatedMergeTree('/clickhouse/tables/{shard}/{database}/{table}', '{replica}')`.
Each shard gets its own Keeper path, so ClickHouse never copies rows between
shards by itself: only clickview's rebalancer moves them (with
`FETCH PART` → `ATTACH PART` → `DROP PART`).

### Requirements

- A cluster with 2 shards and Keeper. The `docker/cluster` lab cluster works as is:

  ```sh
  cd docker/cluster && CLICKHOUSE_PASSWORD=changeme docker compose up -d
  ```

- clickview running with that cluster in its config (`remote_cluster: lab`).

### Walkthrough

```sh
helper_scripts/rebalance-test.sh setup     # 1. create the test tables and data
#   ... use clickview: Tools -> Rebalance shards ...
helper_scripts/rebalance-test.sh status    # 2. check the result
helper_scripts/rebalance-test.sh cleanup   # 3. drop everything
```

`setup` prints the steps to follow in clickview (`steps` prints them again):

1. **Schema copy.** On ch2 the page lists the database `rbtest_schema` and the
   table `rbtest_schema.events` as missing. Copy them. Then `status` should say
   *definitions: identical on ch1 and ch2*, and show a different Keeper path per
   shard (`/clickhouse/tables/01/…` and `/clickhouse/tables/02/…`).
2. **Rebalancing.** `rbtest.events` has all its data on shard 01. Build the
   plan, approve it by typing `rbtest.events`, and watch the job. Then `status`
   should show parts on both nodes, the same total row count as after `setup`,
   no detached parts, and merges running again.
3. **Edge cases.** Cancel a job halfway, then check `status` (same total, no
   detached leftovers) and plan again. Once balanced, a new plan should propose
   no moves.

For a slower job, which is easier to cancel halfway: `ROWS=2000000 helper_scripts/rebalance-test.sh setup`.

### What `status` shows

| Section | What to look for |
|---|---|
| Per-node summary | parts, rows, size and the share of bytes on each shard |
| parts | every active part, by partition and node |
| total rows | must equal the total saved by `setup`: more rows means a part is on both shards, fewer means one was lost |
| detached parts | parts left aside, for example by a cancelled move |
| merges | merges running now, and done in the last hour (`system.part_log`) |
| replication queue | pending fetches or merges per node |
| schema copy | whether ch2 has the database and table, a diff of the definitions, and the Keeper path on each node |

### Settings

Every setting can be changed with an environment variable:

| Variable | Default | Meaning |
|---|---|---|
| `CH1_URL` | `http://127.0.0.1:8124` | HTTP URL of the node on shard 1 (where the data is inserted) |
| `CH2_URL` | `http://127.0.0.1:8125` | HTTP URL of the node on shard 2 |
| `CH_USER` | `default` | ClickHouse user |
| `CH_PASSWORD` | `changeme` | its password (the docker-compose default) |
| `CLUSTER` | `lab` | cluster name, as in `remote_servers` |
| `ROWS` | `200000` | rows in the smallest insert (the 8 inserts use 1× to 8×) |

Example on another cluster:

```sh
CH1_URL=http://10.0.0.11:8123 CH2_URL=http://10.0.0.12:8123 \
CH_PASSWORD=secret CLUSTER=staging helper_scripts/rebalance-test.sh setup
```

Use `127.0.0.1` rather than `localhost`: on some machines `localhost` resolves
to IPv6 first and the Docker ports are only published on IPv4.

The script only touches the `rbtest` and `rbtest_schema` databases. `setup`
drops them first if they exist, and `cleanup` drops them on both nodes.
