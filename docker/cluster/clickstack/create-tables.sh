#!/bin/sh
# Creates the ClickStack schema before the collectors start (they depend on
# this job), so every table is cluster-wide and idempotent:
#
#   - OTel tables (schema/otel-tables.sql): ReplicatedMergeTree on every node.
#     Each node's collector writes only to its own node's tables.
#   - *_dist: read-only Distributed tables over them, queried by HyperDX. No
#     sharding key, so an INSERT into one fails instead of re-routing rows.
#   - metrics_ts: Prometheus TimeSeries table on ${CLICKHOUSE_HOST} only. All
#     remote writes go there: PromQL can't read a sharded TimeSeries table.
set -eu
db="${CLICKSTACK_DATABASE:-clickstack}"
cluster="${CLICKSTACK_CLUSTER:-lab}"
host="${CLICKHOUSE_HOST:-ch1}"
q() {
  clickhouse-client --host "$host" --password "$CLICKHOUSE_PASSWORD" \
    --allow_experimental_time_series_table=1 --multiquery "$@" >/dev/null
}

until clickhouse-client --host "$host" --password "$CLICKHOUSE_PASSWORD" --query "SELECT 1" >/dev/null 2>&1; do
  echo "waiting for $host"; sleep 2
done

q --query "CREATE DATABASE IF NOT EXISTS $db ON CLUSTER $cluster"

sed -e "s/__DB__/$db/g" -e "s/__CLUSTER__/$cluster/g" "$(dirname "$0")/schema/otel-tables.sql" | q
echo "created $db OTel tables (ReplicatedMergeTree, ON CLUSTER $cluster)"

for t in otel_logs otel_traces hyperdx_sessions otel_metrics_gauge otel_metrics_sum \
         otel_metrics_histogram otel_metrics_summary otel_metrics_exponential_histogram; do
  q --query "CREATE TABLE IF NOT EXISTS $db.${t}_dist ON CLUSTER $cluster
             AS $db.$t ENGINE = Distributed($cluster, $db, $t)"
done
echo "created $db.*_dist"

q --query "CREATE TABLE IF NOT EXISTS $db.metrics_ts ENGINE = TimeSeries"
echo "created $db.metrics_ts on $host"
