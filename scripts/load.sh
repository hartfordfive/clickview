#!/usr/bin/env bash
# Keeps some activity on the demo cluster so the Running queries, Merges and
# Query log pages have something to show: slow distributed SELECTs from an
# "analyst" user, slow INSERTs from an "etl" user, the odd failing query, and
# one mutation that fails on purpose. Stop with Ctrl-C.
#
#   CH_URL=http://127.0.0.1:18121 CLUSTER=demo scripts/load.sh
set -uo pipefail

CH_URL=${CH_URL:-http://127.0.0.1:18121}
CLUSTER=${CLUSTER:-demo}
DB=${DB:-clickview_demo}
ADMIN=${CH_USER:-default}:${CH_PASSWORD:-}

q() { curl -sS -u "$1" "$CH_URL/?$2" --data-binary "$3" >/dev/null 2>&1; }

# Two demo users with their own grants (idempotent).
q "$ADMIN" "" "CREATE USER IF NOT EXISTS analyst ON CLUSTER '$CLUSTER' IDENTIFIED BY 'analyst-demo-pw' HOST LOCAL"
q "$ADMIN" "" "GRANT ON CLUSTER '$CLUSTER' SELECT, REMOTE ON *.* TO analyst"
q "$ADMIN" "" "CREATE USER IF NOT EXISTS etl ON CLUSTER '$CLUSTER' IDENTIFIED BY 'etl-demo-pw-123' HOST LOCAL"
q "$ADMIN" "" "GRANT ON CLUSTER '$CLUSTER' SELECT, INSERT, REMOTE ON *.* TO etl"

# A mutation that can never succeed, so the Merges page shows a failing one.
pending=$(curl -sS -u "$ADMIN" "$CH_URL/" --data-binary "SELECT count() FROM system.mutations WHERE database = '$DB' AND table = 'scratch_import' AND NOT is_done" 2>/dev/null || echo 0)
[ "$pending" = 0 ] && q "$ADMIN" "" "ALTER TABLE $DB.scratch_import UPDATE payload = toString(throwIf(id >= 0, 'demo: this mutation fails on purpose')) WHERE id % 2 = 0"

SLOW="max_execution_time=150&function_sleep_max_microseconds_per_block=3000000"
trap 'kill $(jobs -p) 2>/dev/null; exit 0' INT TERM
echo "generating load on $CH_URL (Ctrl-C to stop)"
i=0
while true; do
  i=$((i + 1))
  # Slow distributed scans: a parent query on one node, sub-queries on each shard.
  q analyst:analyst-demo-pw "$SLOW&max_threads=1" "SELECT country, count(), avg(duration_ms) FROM $DB.events WHERE sleepEachRow(0.00005) = 0 GROUP BY country" &
  if [ $((i % 2)) = 0 ]; then
    q analyst:analyst-demo-pw "$SLOW&max_threads=1" "SELECT host, quantile(0.99)(latency_ms) FROM $DB.http_logs WHERE sleepEachRow(0.0002) = 0 AND status >= 500 GROUP BY host" &
  fi
  # A slow INSERT ... SELECT (creates new parts, then merges).
  if [ $((i % 3)) = 0 ]; then
    q etl:etl-demo-pw-123 "$SLOW&max_block_size=1000" "INSERT INTO $DB.events (event_time, user_id, session_id, event_type, country, url, duration_ms, revenue)
      SELECT now() - toIntervalSecond(number % 86400), rand64() % 200000, generateUUIDv4(), 'page_view', 'CA', '/', number % 1000, 0
      FROM numbers(20000) WHERE sleepEachRow(0.0005) = 0" &
  fi
  # Quick queries and a few errors for the Query log.
  q analyst:analyst-demo-pw "" "SELECT event_type, uniq(user_id) FROM $DB.events WHERE event_date >= today() - 7 GROUP BY event_type"
  q analyst:analyst-demo-pw "" "SELECT count() FROM $DB.users WHERE plan = 'pro'"
  q "$ADMIN" "" "SELECT day, country, sumMerge(revenue) FROM $DB.daily_revenue_local GROUP BY day, country ORDER BY day DESC LIMIT 10"
  [ $((i % 4)) = 0 ] && q analyst:analyst-demo-pw "" "SELECT no_such_column FROM $DB.events"
  [ $((i % 5)) = 0 ] && q etl:etl-demo-pw-123 "" "INSERT INTO $DB.users VALUES (1, 'x', 'gold', today(), 1)"
  sleep 12
done
