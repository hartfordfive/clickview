#!/usr/bin/env bash
# Creates a few realistic tables on a ClickHouse cluster and fills them with
# generated data, so every clickview page has something to show. bash + curl only.
#
#   scripts/populate.sh                          # the local demo cluster (make demo-cluster)
#   CH_URL=https://ch1:8443 CH_USER=admin CH_PASSWORD=... CLUSTER=prod scripts/populate.sh -n 5000000
#
# Everything goes into the database "clickview_demo" (override with DB=...).
# Re-running it is safe: tables are created IF NOT EXISTS and more rows are added.
set -euo pipefail

CH_URL=${CH_URL:-http://127.0.0.1:18121}
CH_USER=${CH_USER:-default}
CH_PASSWORD=${CH_PASSWORD:-}
CLUSTER=${CLUSTER:-demo}
DB=${DB:-clickview_demo}
ROWS=1000000

while getopts "n:" o; do
  case $o in
    n) ROWS=$OPTARG ;;
    *) echo "usage: $0 [-n rows]"; exit 2 ;;
  esac
done

sql() {
  local out
  if ! out=$(curl -sS --fail-with-body -u "$CH_USER:$CH_PASSWORD" "$CH_URL/?distributed_ddl_task_timeout=60" --data-binary "$1"); then
    echo "query failed: ${1:0:120}..." >&2
    echo "$out" >&2
    exit 1
  fi
  [ -n "$out" ] && echo "$out"
  return 0
}

echo "creating database $DB on cluster $CLUSTER"
sql "CREATE DATABASE IF NOT EXISTS $DB ON CLUSTER '$CLUSTER'" >/dev/null

echo "creating tables"
sql "CREATE TABLE IF NOT EXISTS $DB.events_local ON CLUSTER '$CLUSTER' (
  event_time DateTime CODEC(Delta, ZSTD),
  event_date Date DEFAULT toDate(event_time),
  user_id UInt64,
  session_id UUID,
  event_type LowCardinality(String),
  country LowCardinality(String),
  url String CODEC(ZSTD(3)),
  duration_ms UInt32,
  revenue Decimal(12, 2),
  properties Map(String, String)
) ENGINE = ReplicatedMergeTree('/clickhouse/tables/{shard}/$DB/events_local', '{replica}')
PARTITION BY toYYYYMM(event_date)
ORDER BY (event_type, country, event_time)
TTL event_date + INTERVAL 2 YEAR
-- wide parts even when small, so per-column sizes show on the Columns page
SETTINGS min_bytes_for_wide_part = 0" >/dev/null

sql "CREATE TABLE IF NOT EXISTS $DB.events ON CLUSTER '$CLUSTER' AS $DB.events_local
ENGINE = Distributed('$CLUSTER', $DB, events_local, cityHash64(user_id))" >/dev/null

sql "CREATE TABLE IF NOT EXISTS $DB.http_logs_local ON CLUSTER '$CLUSTER' (
  ts DateTime64(3),
  host LowCardinality(String),
  method LowCardinality(String),
  path String,
  status UInt16,
  bytes UInt64,
  latency_ms Float32,
  user_agent String
) ENGINE = ReplicatedMergeTree('/clickhouse/tables/{shard}/$DB/http_logs_local', '{replica}')
PARTITION BY toDate(ts)
ORDER BY (host, ts)
SETTINGS min_bytes_for_wide_part = 0" >/dev/null

sql "CREATE TABLE IF NOT EXISTS $DB.http_logs ON CLUSTER '$CLUSTER' AS $DB.http_logs_local
ENGINE = Distributed('$CLUSTER', $DB, http_logs_local, rand())" >/dev/null

sql "CREATE TABLE IF NOT EXISTS $DB.users ON CLUSTER '$CLUSTER' (
  user_id UInt64,
  email String,
  plan Enum8('free' = 1, 'pro' = 2, 'enterprise' = 3),
  signup_date Date,
  version UInt32
) ENGINE = ReplicatedReplacingMergeTree('/clickhouse/tables/{shard}/$DB/users', '{replica}', version)
ORDER BY user_id
SETTINGS min_bytes_for_wide_part = 0" >/dev/null

sql "CREATE TABLE IF NOT EXISTS $DB.daily_revenue_local ON CLUSTER '$CLUSTER' (
  day Date,
  country LowCardinality(String),
  revenue AggregateFunction(sum, Decimal(12, 2)),
  buyers AggregateFunction(uniq, UInt64)
) ENGINE = ReplicatedAggregatingMergeTree('/clickhouse/tables/{shard}/$DB/daily_revenue_local', '{replica}')
ORDER BY (day, country)" >/dev/null

sql "CREATE MATERIALIZED VIEW IF NOT EXISTS $DB.daily_revenue_mv ON CLUSTER '$CLUSTER' TO $DB.daily_revenue_local AS
SELECT event_date AS day, country, sumState(revenue) AS revenue, uniqState(user_id) AS buyers
FROM $DB.events_local WHERE event_type = 'purchase' GROUP BY day, country" >/dev/null

# A plain (non replicated) table, as many clusters have a few by mistake.
sql "CREATE TABLE IF NOT EXISTS $DB.scratch_import (id UInt32, payload String) ENGINE = MergeTree ORDER BY id" >/dev/null

echo "inserting $ROWS events (in batches, to create several parts per partition)"
batches=8
per=$((ROWS / batches))
for b in $(seq 1 $batches); do
  sql "INSERT INTO $DB.events (event_time, user_id, session_id, event_type, country, url, duration_ms, revenue, properties)
SELECT
  now() - toIntervalSecond(rand() % (86400 * 120)),
  rand64() % 200000,
  generateUUIDv4(),
  arrayElement(['page_view','page_view','page_view','click','click','signup','purchase','search'], (rand() % 8) + 1),
  arrayElement(['CA','US','FR','DE','GB','JP','BR','IN','AU','MX'], (rand() % 10) + 1),
  concat('https://shop.example.com/', arrayElement(['', 'cart', 'product/', 'search?q=', 'checkout'], (rand() % 5) + 1), toString(rand() % 5000)),
  rand() % 30000,
  if(rand() % 8 = 0, toDecimal64((rand() % 50000) / 100, 2), 0),
  map('ab_test', arrayElement(['a','b'], (rand() % 2) + 1), 'device', arrayElement(['mobile','desktop','tablet'], (rand() % 3) + 1))
FROM numbers($per)" >/dev/null
  printf "."
done
echo

echo "inserting http logs"
for b in 1 2 3 4 5 6; do
  sql "INSERT INTO $DB.http_logs
SELECT
  now64(3) - toIntervalMillisecond(rand() % (86400000 * 7)),
  concat('web-', toString(rand() % 6 + 1)),
  arrayElement(['GET','GET','GET','POST','PUT','DELETE'], rand() % 6 + 1),
  concat('/api/v1/', arrayElement(['orders','users','cart','search','items'], rand() % 5 + 1), '/', toString(rand() % 1000)),
  arrayElement([200,200,200,200,201,204,301,404,500,503], rand() % 10 + 1),
  rand() % 100000,
  (rand() % 100000) / 100,
  arrayElement(['Mozilla/5.0', 'curl/8.4', 'Go-http-client/1.1', 'python-requests/2.31'], rand() % 4 + 1)
FROM numbers($((ROWS / 4)))" >/dev/null
  printf "."
done
echo

echo "inserting users"
sql "INSERT INTO $DB.users SELECT number, concat('user', toString(number), '@example.com'),
  arrayElement(['free','free','free','pro','enterprise'], number % 5 + 1), today() - (number % 900), 1
FROM numbers(200000)" >/dev/null
sql "INSERT INTO $DB.scratch_import SELECT number, randomPrintableASCII(64) FROM numbers(50000)" >/dev/null

echo "done. Row counts:"
sql "SELECT table, formatReadableQuantity(sum(rows)) AS rows, formatReadableSize(sum(bytes_on_disk)) AS on_disk
FROM clusterAllReplicas('$CLUSTER', system.parts) WHERE active AND database = '$DB' GROUP BY table ORDER BY table FORMAT PrettyCompact"
