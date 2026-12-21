#!/usr/bin/env bash
# Test data for clickview's Tools -> Rebalance shards page (schema copy and
# part rebalancing). Made for the docker/cluster "lab" cluster (2 shards x 1
# replica + Keeper), but any 2-shard cluster works: set the variables below.
#
#   helper_scripts/rebalance-test.sh setup     create the test tables and data
#   helper_scripts/rebalance-test.sh status    per-node parts, rows, merges, schema check
#   helper_scripts/rebalance-test.sh steps     print the UI steps again
#   helper_scripts/rebalance-test.sh cleanup   drop everything setup created
#
# See helper_scripts/README.md for a walkthrough.
#
# What setup creates:
#   rbtest_schema.events  on ch1 only (no ON CLUSTER): ch2 lacks the database
#                         and the table, so schema copy has something to do.
#   rbtest.events         ReplicatedMergeTree ON CLUSTER lab, 8 separate
#                         INSERTs on ch1 only, into 4 monthly partitions, with
#                         merges paused: about 10 parts, all on shard 01, none
#                         on shard 02. (A big INSERT is cut into several parts.)
#
# Settings (environment):
#   CH1_URL      default http://127.0.0.1:8124
#   CH2_URL      default http://127.0.0.1:8125
#   CH_USER      default "default"
#   CH_PASSWORD  default "changeme" (the docker-compose default)
#   CLUSTER      default "lab"
#   ROWS         rows in the smallest insert, default 200000 (the others are 2x..8x)
set -euo pipefail

CH1_URL=${CH1_URL:-http://127.0.0.1:8124}
CH2_URL=${CH2_URL:-http://127.0.0.1:8125}
CH_USER=${CH_USER:-default}
CH_PASSWORD=${CH_PASSWORD:-changeme}
CLUSTER=${CLUSTER:-lab}
ROWS=${ROWS:-200000}

SCHEMA_DB=rbtest_schema
DB=rbtest
TABLE=events
BASELINE_FILE=${TMPDIR:-/tmp}/clickview-rebalance-test.baseline
ZK_PATH="/clickhouse/tables/{shard}/{database}/{table}"

if [ -t 1 ]; then B=$'\033[1m'; G=$'\033[32m'; R=$'\033[31m'; Y=$'\033[33m'; C=$'\033[36m'; N=$'\033[0m'
else B=; G=; R=; Y=; C=; N=; fi

# sql URL QUERY [FORMAT]: run a query, exit with ClickHouse's message on failure.
sql() {
  local url=$1 q=$2 out
  if ! out=$(curl -sS --fail-with-body --max-time 300 \
      -H "X-ClickHouse-User: $CH_USER" -H "X-ClickHouse-Key: $CH_PASSWORD" \
      "$url/?distributed_ddl_task_timeout=120&alter_sync=2" --data-binary "$q"); then
    echo "${R}query failed on $url:${N} ${q:0:200}" >&2
    echo "${out:0:800}" >&2
    exit 1
  fi
  printf '%s' "$out"
}
# One value, or an empty string.
val() { sql "$1" "$2 FORMAT TSVRaw" | head -n1; }
# A table for humans, or "none" when the query returns no rows.
show() {
  local out
  out=$(sql "$1" "$2 FORMAT PrettyCompactMonoBlock")
  if [ -n "$out" ]; then echo "$out"; else echo "   none"; fi
}

node_name() { [ "$1" = "$CH1_URL" ] && echo ch1 || echo ch2; }

check_cluster() {
  local u
  for u in "$CH1_URL" "$CH2_URL"; do
    if ! curl -sS --max-time 5 -o /dev/null -H "X-ClickHouse-User: $CH_USER" -H "X-ClickHouse-Key: $CH_PASSWORD" \
        "$u/?query=SELECT+1"; then
      echo "${R}cannot reach $u.${N} Start the cluster: (cd docker/cluster && docker compose up -d)" >&2
      exit 1
    fi
  done
  local n
  n=$(val "$CH1_URL" "SELECT count() FROM system.clusters WHERE cluster = '$CLUSTER'")
  if [ "${n:-0}" = 0 ]; then
    echo "${R}cluster '$CLUSTER' is not defined on ch1${N}" >&2; exit 1
  fi
}

total_rows() {
  val "$CH1_URL" "SELECT sum(rows) FROM clusterAllReplicas('$CLUSTER', system.parts)
                  WHERE database = '$DB' AND table = '$TABLE' AND active"
}

steps() {
  cat <<EOF

${B}Now in clickview:${N} open ${B}Tools -> Rebalance shards${N} on the ${B}$CLUSTER${N} cluster.

${C}1. Schema copy${N}
   - ch2 (shard 02) should list ${B}database $SCHEMA_DB${N} and ${B}table $SCHEMA_DB.$TABLE${N} as missing.
   - Copy them (database first, then the table).
   - Check: ${B}$0 status${N} -> "schema copy" says the definitions match.

${C}2. Rebalancing${N}
   - ${B}$DB.$TABLE${N} should show all its data on shard 01 and none on shard 02.
   - Build the plan, approve it by typing ${B}$DB.$TABLE${N}, and watch the job.
   - Check: ${B}$0 status${N} -> parts on both nodes, the total equal to the
     setup total, nothing left detached, and merges allowed again.

${C}3. Edge cases${N}
   - Cancel a job halfway (run ${B}setup${N} again with ${B}ROWS=2000000${N} for a slower job),
     then ${B}status${N}: total unchanged (no part copied twice or lost). Plan again.
   - Once balanced, build the plan again: it should propose no moves.

When done: ${B}$0 cleanup${N}
EOF
}

setup() {
  check_cluster
  if [ "$(val "$CH1_URL" "SELECT count() FROM system.databases WHERE name IN ('$DB','$SCHEMA_DB')")" != 0 ]; then
    echo "${Y}test databases already exist: running cleanup first${N}"
    cleanup quiet
  fi

  echo "${B}macros:${N}"
  show "$CH1_URL" "SELECT hostName() AS host, macro, substitution FROM clusterAllReplicas('$CLUSTER', system.macros) ORDER BY host, macro"

  echo
  echo "${B}1/2 schema copy:${N} $SCHEMA_DB.$TABLE on ch1 only"
  sql "$CH1_URL" "CREATE DATABASE $SCHEMA_DB" >/dev/null
  sql "$CH1_URL" "CREATE TABLE $SCHEMA_DB.$TABLE
    (
        ts      DateTime CODEC(Delta, ZSTD(1)),
        user_id UInt64,
        action  LowCardinality(String),
        value   Float64 DEFAULT 0
    )
    ENGINE = ReplicatedMergeTree('$ZK_PATH', '{replica}')
    PARTITION BY toYYYYMM(ts)
    ORDER BY (action, user_id, ts)
    TTL ts + INTERVAL 1 YEAR
    COMMENT 'clickview rebalance test: created on ch1 only'" >/dev/null
  sql "$CH1_URL" "INSERT INTO $SCHEMA_DB.$TABLE (ts, user_id, action)
    SELECT now() - number, number % 1000, ['view','click','buy'][number % 3 + 1] FROM numbers(1000)" >/dev/null
  echo "   created on ch1; ch2 has neither the database nor the table"

  echo
  echo "${B}2/2 rebalancing:${N} $DB.$TABLE ON CLUSTER $CLUSTER, data on ch1 only"
  sql "$CH1_URL" "CREATE DATABASE $DB ON CLUSTER '$CLUSTER'" >/dev/null
  sql "$CH1_URL" "CREATE TABLE $DB.$TABLE ON CLUSTER '$CLUSTER'
    (
        ts      DateTime,
        user_id UInt64,
        url     String,
        bytes   UInt32
    )
    ENGINE = ReplicatedMergeTree('$ZK_PATH', '{replica}')
    PARTITION BY toYYYYMM(ts)
    ORDER BY (user_id, ts)" >/dev/null

  # Pause merges on ch1 while inserting, so each INSERT stays its own part;
  # the job restarts merges when it finishes, which is part of the test.
  sql "$CH1_URL" "SYSTEM STOP MERGES $DB.$TABLE" >/dev/null
  local i month rows
  for i in 1 2 3 4 5 6 7 8; do
    month=$(( (i - 1) / 2 + 1 ))   # 2 inserts per month, months 1..4 ago
    rows=$(( ROWS * i ))
    sql "$CH1_URL" "INSERT INTO $DB.$TABLE
      SELECT toDateTime(toStartOfMonth(now() - INTERVAL $month MONTH)) + (number % 2000000) AS ts,
             cityHash64(number, $i) % 50000 AS user_id,
             concat('https://example.com/p/', toString(number % 997)) AS url,
             rand() % 100000 AS bytes
      FROM numbers($rows)" >/dev/null
    printf '   insert %d: %8d rows into %s\n' "$i" "$rows" \
      "$(val "$CH1_URL" "SELECT toYYYYMM(toStartOfMonth(now() - INTERVAL $month MONTH))")"
  done

  local total
  total=$(total_rows)
  echo "$total" >"$BASELINE_FILE"
  echo "   total: ${B}$total${N} rows (saved to $BASELINE_FILE for status)"
  echo "   merges of $DB.$TABLE on ch1: ${Y}stopped${N} (the rebalance job starts them again)"

  echo
  status
  steps
}

status() {
  check_cluster
  local u

  echo "${B}== rebalancing: $DB.$TABLE ==${N}"
  if [ "$(val "$CH1_URL" "SELECT count() FROM system.tables WHERE database = '$DB' AND name = '$TABLE'")" = 0 ]; then
    echo "   not created (run setup)"
  else
    show "$CH1_URL" "SELECT hostName() AS node, getMacro('shard') AS shard,
        count() AS parts, uniqExact(partition) AS partitions,
        sum(rows) AS rows, formatReadableSize(sum(bytes_on_disk)) AS size,
        round(100 * sum(bytes_on_disk) / sum(sum(bytes_on_disk)) OVER (), 1) AS pct_bytes
      FROM clusterAllReplicas('$CLUSTER', system.parts)
      WHERE database = '$DB' AND table = '$TABLE' AND active
      GROUP BY node, shard ORDER BY shard"
    echo "${B}parts${N}"
    show "$CH1_URL" "SELECT hostName() AS node, partition, name AS part, rows, formatReadableSize(bytes_on_disk) AS size
      FROM clusterAllReplicas('$CLUSTER', system.parts)
      WHERE database = '$DB' AND table = '$TABLE' AND active
      ORDER BY partition, node, name"

    local total base
    total=$(total_rows); total=${total:-0}
    base=$(cat "$BASELINE_FILE" 2>/dev/null || true)
    if [ -z "$base" ]; then
      echo "total rows: $total"
    elif [ "$total" = "$base" ]; then
      echo "total rows: ${B}$total${N} ${G}OK, same as after setup${N}"
    else
      echo "total rows: ${B}$total${N} ${R}DIFFERENT from after setup ($base)${N}"
      echo "   more rows: a part is on both shards; fewer: a part was lost (look at detached parts)"
    fi

    echo "${B}detached parts${N} (a cancelled job may leave some)"
    show "$CH1_URL" "SELECT hostName() AS node, name, reason
      FROM clusterAllReplicas('$CLUSTER', system.detached_parts)
      WHERE database = '$DB' AND table = '$TABLE' ORDER BY node, name"

    echo "${B}merges${N} (running now, and done in the last hour)"
    show "$CH1_URL" "SELECT hostName() AS node, count() AS running, groupArray(result_part_name) AS parts
      FROM clusterAllReplicas('$CLUSTER', system.merges)
      WHERE database = '$DB' AND table = '$TABLE' GROUP BY node ORDER BY node"
    show "$CH1_URL" "SELECT hostName() AS node, count() AS merged_parts, max(event_time) AS last_merge
      FROM clusterAllReplicas('$CLUSTER', system.part_log)
      WHERE database = '$DB' AND table = '$TABLE' AND event_type = 'MergeParts'
        AND event_time > now() - INTERVAL 1 HOUR
      GROUP BY node ORDER BY node" 2>/dev/null || echo "   (system.part_log is not enabled)"
    echo "   (no rows is normal when there are few small parts: ClickHouse merges when it sees fit)"
    echo "   Merges stopped by setup are started again by the job. To start them by hand:"
    echo "   curl -u $CH_USER:... '$CH1_URL' --data-binary 'SYSTEM START MERGES $DB.$TABLE'"

    echo "${B}replication queue${N}"
    show "$CH1_URL" "SELECT hostName() AS node, queue_size, inserts_in_queue, merges_in_queue, absolute_delay
      FROM clusterAllReplicas('$CLUSTER', system.replicas)
      WHERE database = '$DB' AND table = '$TABLE' ORDER BY node"
  fi

  echo
  echo "${B}== schema copy: $SCHEMA_DB.$TABLE ==${N}"
  local c1 c2
  for u in "$CH1_URL" "$CH2_URL"; do
    local d t
    d=$(val "$u" "SELECT count() FROM system.databases WHERE name = '$SCHEMA_DB'")
    t=$(val "$u" "SELECT count() FROM system.tables WHERE database = '$SCHEMA_DB' AND name = '$TABLE'")
    printf '   %s: database %s, table %s\n' "$(node_name "$u")" \
      "$([ "$d" = 1 ] && echo "${G}yes${N}" || echo "${R}missing${N}")" \
      "$([ "$t" = 1 ] && echo "${G}yes${N}" || echo "${R}missing${N}")"
  done
  c1=$(sql "$CH1_URL" "SELECT create_table_query FROM system.tables WHERE database = '$SCHEMA_DB' AND name = '$TABLE' FORMAT TSVRaw")
  c2=$(sql "$CH2_URL" "SELECT create_table_query FROM system.tables WHERE database = '$SCHEMA_DB' AND name = '$TABLE' FORMAT TSVRaw")
  if [ -n "$c1" ] && [ -n "$c2" ]; then
    if [ "$c1" = "$c2" ]; then
      echo "   definitions: ${G}identical on ch1 and ch2${N}"
    else
      echo "   definitions: ${R}different${N}"
      diff <(echo "$c1" | tr ',' '\n') <(echo "$c2" | tr ',' '\n') | sed 's/^/     /' || true
    fi
    echo "   engine on ch2: $(val "$CH2_URL" "SELECT engine_full FROM system.tables WHERE database = '$SCHEMA_DB' AND name = '$TABLE'")"
    echo "   Keeper path on each node (the {shard} macro must give a different path):"
    show "$CH1_URL" "SELECT hostName() AS node, zookeeper_path, replica_name, is_readonly
      FROM clusterAllReplicas('$CLUSTER', system.replicas)
      WHERE database = '$SCHEMA_DB' AND table = '$TABLE' ORDER BY node"
  fi
}

cleanup() {
  check_cluster
  local u db
  for db in "$DB" "$SCHEMA_DB"; do
    # Per node rather than ON CLUSTER: rbtest_schema exists on ch1 only until
    # it is copied. SYNC also removes the tables' Keeper metadata.
    for u in "$CH1_URL" "$CH2_URL"; do
      sql "$u" "DROP DATABASE IF EXISTS $db SYNC" >/dev/null
    done
  done
  rm -f "$BASELINE_FILE"
  [ "${1:-}" = quiet ] || echo "${G}dropped $DB and $SCHEMA_DB on ch1 and ch2${N}"
}

case "${1:-}" in
  setup)   setup ;;
  status)  status ;;
  steps)   steps ;;
  cleanup) cleanup ;;
  *) sed -n '2,27p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
