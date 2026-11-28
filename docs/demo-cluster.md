# A two-node ClickHouse cluster with Docker

This sets up a small but real ClickHouse cluster on your Mac with Docker Compose:
two ClickHouse servers that **replicate each other** (one shard, two replicas)
and one **ClickHouse Keeper** that coordinates them. Then you point clickview at it.

Everything is in [`docker/cluster/`](../docker/cluster) in this repo. Data is kept on
your Mac under `/Users/alain/apps/clickhouse/cluster`, so it survives `docker compose down`.

```
                         your Mac
 ┌──────────────────────────────────────────────────────────────────────────┐
 │                                                                          │
 │   clickview  ──HTTP──▶ localhost:8124 ─┐        ┌─ localhost:8125 ◀──HTTP  │
 │   (127.0.0.1:8080)                   │        │                          │
 │  ┌─ Docker network "ch-lab_default" ─┼────────┼───────────────────────┐  │
 │  │                                   ▼        ▼                       │  │
 │  │   cluster "lab" · shard 01    ┌────────┐ ┌────────┐               │  │
 │  │                               │  ch1   │ │  ch2   │               │  │
 │  │                               │replica1│◀▶replica2│  parts copied │  │
 │  │                               │ :9000  │ │ :9000  │  over :9009   │  │
 │  │                               └───┬────┘ └───┬────┘               │  │
 │  │                                   │ replication log, ON CLUSTER DDL│  │
 │  │                                   ▼          ▼                    │  │
 │  │                               ┌─────────────────┐                 │  │
 │  │                               │ keeper  :9181   │                 │  │
 │  │                               └─────────────────┘                 │  │
 │  └───────────────────────────────────────────────────────────────────┘  │
 │   /Users/alain/apps/clickhouse/cluster/{ch1,ch2,keeper}  (data on disk)  │
 └──────────────────────────────────────────────────────────────────────────┘
```

| Container | Role | Ports on your Mac |
|---|---|---|
| `ch-lab-1` (`ch1`) | ClickHouse, shard 01 replica 1 | HTTP `8124`, native `9001` |
| `ch-lab-2` (`ch2`) | ClickHouse, shard 01 replica 2 | HTTP `8125`, native `9002` |
| `ch-lab-keeper` (`keeper`) | ClickHouse Keeper (replaces ZooKeeper) | none (internal `9181`) |

The ports avoid `8123`/`9000`, which your existing single-node `clickhouse` container uses, so both can run at once.

---

## 1. Create the data folders

```bash
mkdir -p /Users/alain/apps/clickhouse/cluster/{ch1,ch2}/{data,logs} /Users/alain/apps/clickhouse/cluster/keeper
```

## 2. Look at the four config files

They are already in `docker/cluster/`. What each one does:

```
docker/cluster/
├── docker-compose.yml        3 containers, ports, volumes, the "default" user's password
├── config/
│   ├── cluster.xml           shared: the "lab" cluster, where Keeper is, ON CLUSTER DDL, Prometheus
│   ├── node-ch1.xml          ch1 only: display name, interserver host, macros {shard}=01 {replica}=ch1
│   └── node-ch2.xml          ch2 only: same, with {replica}=ch2
└── keeper/
    └── keeper_config.xml     a single Keeper node
```

The heart of it is `config/cluster.xml`:

```xml
<remote_servers>
    <lab>
        <secret>change-this-shared-secret</secret>      <!-- queries between nodes run as the calling user -->
        <shard>
            <internal_replication>true</internal_replication>
            <replica><host>ch1</host><port>9000</port></replica>
            <replica><host>ch2</host><port>9000</port></replica>
        </shard>
    </lab>
</remote_servers>
<zookeeper>
    <node><host>keeper</host><port>9181</port></node>
</zookeeper>
```

and the macros in `config/node-ch1.xml` (ch2 has `<replica>ch2</replica>`):

```xml
<macros>
    <cluster>lab</cluster>
    <shard>01</shard>
    <replica>ch1</replica>
</macros>
```

A replicated table uses them, so the same `CREATE TABLE` works on both nodes:
`ReplicatedMergeTree('/clickhouse/tables/{shard}/{database}/{table}', '{replica}')`
becomes `/clickhouse/tables/01/lab/events` and replica `ch1` on ch1, and replica `ch2` on ch2.

> Change `change-this-shared-secret` (in `cluster.xml`) and the password (below) for anything beyond a laptop.

## 3. Start it

```bash
cd ~/code/github.com/hartfordfive/clickview/docker/cluster
```
```bash
CLICKHOUSE_PASSWORD=changeme docker compose up -d
```

Wait until both servers say `healthy` (about 10 seconds):

```bash
docker compose ps
```

```
NAME            STATUS
ch-lab-1        Up 12 seconds (healthy)
ch-lab-2        Up 12 seconds (healthy)
ch-lab-keeper   Up 13 seconds
```

## 4. Check that it is a cluster

Both nodes see the `lab` cluster:

```bash
curl -s -u default:changeme http://localhost:8124 --data-binary "SELECT cluster, shard_num, replica_num, host_name, is_local FROM system.clusters WHERE cluster = 'lab'"
```

```
lab   1   1   ch1   1
lab   1   2   ch2   0
```

One query reaches both nodes:

```bash
curl -s -u default:changeme http://localhost:8124 --data-binary "SELECT displayName(), version() FROM clusterAllReplicas('lab', system.one)"
```

```
ch1   26.11.4.11
ch2   26.11.4.11
```

## 5. Create a replicated table and watch it replicate

Create it on both nodes at once with `ON CLUSTER` (this goes through Keeper):

```bash
curl -s -u default:changeme http://localhost:8124 --data-binary "CREATE DATABASE IF NOT EXISTS lab ON CLUSTER 'lab'"
```
```bash
curl -s -u default:changeme http://localhost:8124 --data-binary "CREATE TABLE IF NOT EXISTS lab.events ON CLUSTER 'lab' (ts DateTime, msg String) ENGINE = ReplicatedMergeTree('/clickhouse/tables/{shard}/{database}/{table}', '{replica}') ORDER BY ts TTL ts + INTERVAL 30 DAY"
```

Insert into **ch1** only:

```bash
curl -s -u default:changeme http://localhost:8124 --data-binary "INSERT INTO lab.events SELECT now() - number, concat('hello ', toString(number)) FROM numbers(1000)"
```

and read from **ch2**: the rows are there.

```bash
curl -s -u default:changeme http://localhost:8125 --data-binary "SELECT count() FROM lab.events"
```

```
1000
```

What happened:

```
INSERT ──▶ ch1 writes part all_0_0_0 ──▶ logs "new part" in Keeper ──▶ ch2 sees it
                                                                     └─▶ fetches the part from ch1 over :9009
```

For more realistic data, load OpenTelemetry logs (a replicated table plus a Distributed one):

```bash
cd ~/code/github.com/hartfordfive/clickview
```
```bash
scripts/otel-logs.sh -u http://localhost:8124 -c lab -n 5m
```

## 6. Point clickview at it

Create `config.yaml` in the clickview folder (or add the `lab` entry to the one you have):

```yaml
listen: "127.0.0.1:8080"
clusters:
  - name: lab
    description: Docker lab (1 shard × 2 replicas)
    # Both nodes: clickview uses one and moves to the other if it stops answering.
    urls: [http://localhost:8124, http://localhost:8125]
    username: default
    password: ${CH_PASSWORD}
    remote_cluster: lab        # optional: it is detected automatically
```

```bash
make build && CH_PASSWORD=changeme ./bin/clickview run -c config.yaml
```

Open http://127.0.0.1:8080. The pill next to the health badge shows `lab · 1 shard · 2 nodes`,
the Overview shows the two replicas, and Nodes, Parts, Replication and TTL show both servers.

To have your single-node container in the same clickview, add it as a second entry:

```yaml
  - name: docker
    urls: [http://localhost:8123]
    username: default
    password: changeme
    remote_cluster: "-"
```

## 7. Things to try

| Try this | Then look at |
|---|---|
| `docker stop ch-lab-2` | Overview turns red ("1 of 2 nodes unreachable"); clickview keeps working through ch1. `docker start ch-lab-2` and watch it catch up on Replication. |
| `docker stop ch-lab-keeper` | Replication: tables go **read-only** (inserts fail without Keeper). Start it again and they recover. |
| `ALTER TABLE lab.events MODIFY TTL ts + INTERVAL 7 DAY` (no `ON CLUSTER`) | The replicated ALTER reaches both replicas anyway: replication carries it. On a 2-shard cluster it would not, and the TTL page would show "TTL differs between nodes". |
| A slow query: `SELECT count() FROM clusterAllReplicas('lab', lab.events) WHERE sleepEachRow(0.01) = 0 SETTINGS max_block_size = 100` | Running queries: the query on one node and its sub-query on the other, with a Kill button. |

## 8. Stop, restart, start over

```bash
docker compose stop          # stop, keep containers and data
```
```bash
docker compose up -d         # start again
```
```bash
docker compose down          # remove the containers; data stays in /Users/alain/apps/clickhouse/cluster
```

To start from scratch, run `docker compose down`, then delete `/Users/alain/apps/clickhouse/cluster`
yourself. That deletes every table in the lab cluster.

## Going further

* **Two shards** (data split across nodes, not copied): put each `<replica>` in its own `<shard>`
  in `cluster.xml`, give ch2 `<shard>02</shard>`, and insert through a `Distributed` table.
  Four containers give 2 shards × 2 replicas, like `make demo` (which runs without Docker).
* **Production Keeper** runs 3 nodes, so it survives losing one.
* **Another version**: `CH_VERSION=26.12.1.1 docker compose up -d` (the default is `26.11.4.11`).
* **Data elsewhere**: `CH_DATA=/some/path docker compose up -d`.
