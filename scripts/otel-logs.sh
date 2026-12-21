#!/usr/bin/env bash
# Creates an OpenTelemetry logs table (the `otel_logs` schema of the OTel
# Collector ClickHouse exporter) and fills it with realistic test data,
# generated inside ClickHouse with INSERT … SELECT FROM numbers(), so even
# hundreds of millions of rows need no client-side data. bash + curl only.
#
#   scripts/otel-logs.sh                         # 1M rows into otel.otel_logs on localhost:8123
#   scripts/otel-logs.sh -n 50000000 -d 14       # 50M rows spread over the last 14 days
#   scripts/otel-logs.sh -u http://127.0.0.1:8124 -c lab -n 10m
#                                                # on a cluster (here the docker/cluster lab):
#                                                # ReplicatedMergeTree on every node + a
#                                                # Distributed table to insert through
#   scripts/otel-logs.sh -r -n 0                 # only (re)create the table, no data
#
# Options (environment variables in brackets):
#   -u URL        HTTP interface                       [CH_URL]       http://localhost:8123
#   -U USER       user                                 [CH_USER]      default
#   -p PASSWORD   password                             [CH_PASSWORD]  changeme
#   -D DATABASE   database                             [DB]           otel
#   -t TABLE      table                                [TABLE]        otel_logs
#   -n ROWS       rows to insert (k/m/b suffixes ok)   [ROWS]         1m
#   -b BATCH      rows per INSERT (one or more parts)  [BATCH]        1m
#   -d DAYS       spread timestamps over the last N days [DAYS]       7
#   -T TTL_DAYS   table TTL in days                    [TTL_DAYS]     30
#   -c CLUSTER    remote_servers cluster: create ON CLUSTER, Replicated engine,
#                 and a Distributed table <TABLE>_dist used for inserts [CLUSTER]
#   -r            drop and recreate the table(s) first
#   -h            this help
#
# Re-running without -r appends more rows.
set -euo pipefail

CH_URL=${CH_URL:-http://localhost:8123}
CH_USER=${CH_USER:-default}
CH_PASSWORD=${CH_PASSWORD-changeme}
DB=${DB:-otel}
TABLE=${TABLE:-otel_logs}
ROWS=${ROWS:-1m}
BATCH=${BATCH:-1m}
DAYS=${DAYS:-7}
TTL_DAYS=${TTL_DAYS:-30}
CLUSTER=${CLUSTER:-}
RECREATE=0

usage() { sed -n '2,/^set -euo/p' "$0" | sed '$d; s/^# \{0,1\}//'; exit "${1:-0}"; }
while getopts "u:U:p:D:t:n:b:d:T:c:rh" o; do
  case $o in
    u) CH_URL=$OPTARG ;; U) CH_USER=$OPTARG ;; p) CH_PASSWORD=$OPTARG ;;
    D) DB=$OPTARG ;; t) TABLE=$OPTARG ;; n) ROWS=$OPTARG ;; b) BATCH=$OPTARG ;;
    d) DAYS=$OPTARG ;; T) TTL_DAYS=$OPTARG ;; c) CLUSTER=$OPTARG ;; r) RECREATE=1 ;;
    h) usage 0 ;; *) usage 2 ;;
  esac
done

# 10k, 5m, 2b -> plain integers
num() {
  local v
  v=$(echo "$1" | tr '[:upper:]' '[:lower:]')
  case $v in
    *k) echo $(( ${v%k} * 1000 )) ;;
    *m) echo $(( ${v%m} * 1000000 )) ;;
    *b) echo $(( ${v%b} * 1000000000 )) ;;
    *) echo $(( v )) ;;
  esac
}
ROWS=$(num "$ROWS"); BATCH=$(num "$BATCH")
[ "$BATCH" -gt 0 ] || { echo "batch must be > 0"; exit 2; }
for n in "$DB" "$TABLE" "$CLUSTER"; do
  [[ -z $n || $n =~ ^[A-Za-z0-9_]+$ ]] || { echo "names may only use letters, digits and _: $n"; exit 2; }
done

sql() {
  local out
  if ! out=$(curl -sS --fail-with-body -H "X-ClickHouse-User: $CH_USER" -H "X-ClickHouse-Key: $CH_PASSWORD" \
      "$CH_URL/?distributed_ddl_task_timeout=120&max_execution_time=0&distributed_foreground_insert=1" --data-binary "$1"); then
    echo "query failed: ${1:0:160}…" >&2
    echo "${out:0:600}" >&2
    exit 1
  fi
  [ -z "$out" ] || echo "$out"
}

ON=""; ENGINE="MergeTree"; TARGET="$DB.$TABLE"
if [ -n "$CLUSTER" ]; then
  ON="ON CLUSTER '$CLUSTER'"
  ENGINE="ReplicatedMergeTree('/clickhouse/tables/{shard}/$DB/$TABLE', '{replica}')"
  TARGET="$DB.${TABLE}_dist"
fi

echo "ClickHouse $(sql "SELECT version()") at $CH_URL"
sql "CREATE DATABASE IF NOT EXISTS $DB $ON" >/dev/null
if [ "$RECREATE" = 1 ]; then
  echo "dropping $DB.$TABLE${CLUSTER:+ and $TARGET}"
  [ -n "$CLUSTER" ] && sql "DROP TABLE IF EXISTS $TARGET $ON SYNC" >/dev/null
  sql "DROP TABLE IF EXISTS $DB.$TABLE $ON SYNC" >/dev/null
fi

echo "creating $DB.$TABLE (OpenTelemetry logs schema)"
# Same columns and skip indexes as the OTel Collector ClickHouse exporter's
# otel_logs table, with tighter compression (about 30% smaller on disk):
#   - Body and the attribute maps, the bulk of the data: ZSTD(9) instead of ZSTD(1)
#   - TimestampTime: Delta + ZSTD (sorted, so it shrinks ~5x; it had no codec)
#   - small integers: T64 + ZSTD
#   - ScopeName: LowCardinality (a few dozen distinct loggers)
# TraceId and SpanId are random hex and stay at ZSTD(1): higher levels don't help.
# The column types the exporter writes are unchanged, so it can still insert here.
sql "CREATE TABLE IF NOT EXISTS $DB.$TABLE $ON
(
    Timestamp DateTime64(9) CODEC(Delta(8), ZSTD(1)),
    TimestampTime DateTime DEFAULT toDateTime(Timestamp) CODEC(Delta(4), ZSTD(1)),
    TraceId String CODEC(ZSTD(1)),
    SpanId String CODEC(ZSTD(1)),
    TraceFlags UInt8 CODEC(T64, ZSTD(1)),
    SeverityText LowCardinality(String) CODEC(ZSTD(1)),
    SeverityNumber UInt8 CODEC(T64, ZSTD(1)),
    ServiceName LowCardinality(String) CODEC(ZSTD(1)),
    Body String CODEC(ZSTD(9)),
    ResourceSchemaUrl LowCardinality(String) CODEC(ZSTD(1)),
    ResourceAttributes Map(LowCardinality(String), String) CODEC(ZSTD(9)),
    ScopeSchemaUrl LowCardinality(String) CODEC(ZSTD(1)),
    ScopeName LowCardinality(String) CODEC(ZSTD(1)),
    ScopeVersion LowCardinality(String) CODEC(ZSTD(1)),
    ScopeAttributes Map(LowCardinality(String), String) CODEC(ZSTD(1)),
    LogAttributes Map(LowCardinality(String), String) CODEC(ZSTD(9)),
    INDEX idx_trace_id TraceId TYPE bloom_filter(0.001) GRANULARITY 1,
    INDEX idx_res_attr_key mapKeys(ResourceAttributes) TYPE bloom_filter(0.01) GRANULARITY 1,
    INDEX idx_res_attr_value mapValues(ResourceAttributes) TYPE bloom_filter(0.01) GRANULARITY 1,
    INDEX idx_scope_attr_key mapKeys(ScopeAttributes) TYPE bloom_filter(0.01) GRANULARITY 1,
    INDEX idx_scope_attr_value mapValues(ScopeAttributes) TYPE bloom_filter(0.01) GRANULARITY 1,
    INDEX idx_log_attr_key mapKeys(LogAttributes) TYPE bloom_filter(0.01) GRANULARITY 1,
    INDEX idx_log_attr_value mapValues(LogAttributes) TYPE bloom_filter(0.01) GRANULARITY 1,
    INDEX idx_body Body TYPE tokenbf_v1(32768, 3, 0) GRANULARITY 8
)
ENGINE = $ENGINE
PARTITION BY toDate(TimestampTime)
PRIMARY KEY (ServiceName, TimestampTime)
ORDER BY (ServiceName, TimestampTime, Timestamp)
TTL TimestampTime + toIntervalDay($TTL_DAYS)
SETTINGS index_granularity = 8192, ttl_only_drop_parts = 1" >/dev/null

if [ -n "$CLUSTER" ]; then
  # Rows of one trace stay on one shard; rows without a trace (~30%) are spread
  # at random, so they don't all land on the shard that cityHash64('') picks.
  echo "creating $TARGET (Distributed over cluster $CLUSTER, sharded by TraceId)"
  sql "CREATE TABLE IF NOT EXISTS $TARGET $ON AS $DB.$TABLE
ENGINE = Distributed('$CLUSTER', '$DB', '$TABLE', if(TraceId = '', rand(), cityHash64(TraceId)))" >/dev/null
fi

[ "$ROWS" -gt 0 ] || { echo "no rows requested, done"; exit 0; }
if [ "$DAYS" -ge "$TTL_DAYS" ]; then
  echo "warning: -d $DAYS reaches past the TTL ($TTL_DAYS days); old rows will be dropped by TTL merges" >&2
fi

# One row of fake telemetry from a small microservice shop. `number` drives
# everything, so each batch is different and the service mix is stable:
#   service  -> its pod, version, scope (logger) and typical messages
#   ~92% INFO/DEBUG, ~6% WARN, ~2% ERROR/FATAL; 70% of rows carry a trace.
GEN="
WITH
  ['frontend','checkout','cart','payment','shipping','recommendation','ad','email','currency','product-catalog','quote','fraud-detection'] AS services,
  ['go','node','java','python','dotnet','ruby'] AS langs,
  ['us-east-1a','us-east-1b','us-east-1c'] AS zones,
  ['GET','GET','GET','POST','POST','PUT','DELETE'] AS methods,
  ['/api/cart','/api/checkout','/api/products','/api/products/{id}','/api/recommendations','/api/currency','/api/shipping/quote','/healthz'] AS routes,
  [200,200,200,200,200,200,201,204,301,400,401,404,404,409,429,500,502,503] AS statuses,
  ['card_declined','timeout calling upstream','connection reset by peer','invalid currency code','deadline exceeded','out of stock','NullPointerException in OrderService.place','redis: connection pool timeout'] AS errors,
  number AS n,
  (cityHash64(n) % 12) + 1 AS si,
  services[si] AS svc,
  cityHash64(n, 'sev') % 1000 AS sev_roll,
  multiIf(sev_roll < 2, 21, sev_roll < 20, 17, sev_roll < 80, 13, sev_roll < 450, 5, 9) AS sev_num,
  multiIf(sev_num = 21, 'FATAL', sev_num = 17, 'ERROR', sev_num = 13, 'WARN', sev_num = 5, 'DEBUG', 'INFO') AS sev_text,
  methods[(cityHash64(n, 'm') % 7) + 1] AS method,
  routes[(cityHash64(n, 'r') % 8) + 1] AS route,
  if(sev_num >= 17, [500, 502, 503][(cityHash64(n, 's') % 3) + 1], statuses[(cityHash64(n, 's') % 18) + 1]) AS status,
  round(exp(randNormal(3.5, 1.1)), 2) AS dur_ms,
  cityHash64(n, 'trace') % 10 < 7 AS traced,
  lower(concat(hex(cityHash64(intDiv(n, 6), 'a')), hex(cityHash64(intDiv(n, 6), 'b')))) AS trace_id,
  lower(hex(cityHash64(n, 'span'))) AS span_id,
  concat(svc, '-', substring(lower(hex(cityHash64(svc, 'rs'))), 1, 10), '-', substring(lower(hex(cityHash64(svc, n % 4))), 1, 5)) AS pod,
  concat('1.', toString(cityHash64(svc) % 20), '.', toString(intDiv(n, 250000) % 10)) AS svc_version,
  errors[(cityHash64(n, 'e') % 8) + 1] AS err,
  concat('user-', toString(cityHash64(n, 'u') % 50000)) AS user_id
SELECT
  now64(9) - toIntervalNanosecond(cityHash64(n, 't') % ($DAYS * 86400 * 1000000000)) AS Timestamp,
  if(traced, trace_id, '') AS TraceId,
  if(traced, span_id, '') AS SpanId,
  toUInt8(traced) AS TraceFlags,
  sev_text AS SeverityText,
  sev_num AS SeverityNumber,
  svc AS ServiceName,
  multiIf(
    sev_num >= 17, concat('failed to process ', method, ' ', route, ': ', err, ' (user=', user_id, ')'),
    sev_num = 13, multiIf(dur_ms > 200, concat('slow request ', method, ' ', route, ' took ', toString(dur_ms), 'ms'),
                          concat('retrying ', route, ' after ', toString(status), ' (attempt ', toString((n % 3) + 2), ')')),
    sev_num = 5, concat('cache ', if(n % 3 = 0, 'miss', 'hit'), ' for key ', route, ':', toString(cityHash64(n, 'k') % 1000)),
    concat(method, ' ', route, ' ', toString(status), ' ', toString(dur_ms), 'ms')) AS Body,
  'https://opentelemetry.io/schemas/1.26.0' AS ResourceSchemaUrl,
  map('service.name', svc,
      'service.version', svc_version,
      'service.namespace', 'shop',
      'deployment.environment', if(n % 50 = 0, 'staging', 'production'),
      'telemetry.sdk.language', langs[(cityHash64(svc) % 6) + 1],
      'telemetry.sdk.name', 'opentelemetry',
      'k8s.namespace.name', 'shop',
      'k8s.pod.name', pod,
      'k8s.node.name', concat('ip-10-0-', toString(cityHash64(pod) % 8), '-', toString(cityHash64(pod, 'n') % 250), '.ec2.internal'),
      'cloud.provider', 'aws',
      'cloud.region', 'us-east-1',
      'cloud.availability_zone', zones[(cityHash64(pod) % 3) + 1],
      'host.name', pod) AS ResourceAttributes,
  '' AS ScopeSchemaUrl,
  concat('io.opentelemetry.', svc, if(sev_num >= 13, '.handler', '.http')) AS ScopeName,
  '1.38.0' AS ScopeVersion,
  map() AS ScopeAttributes,
  mapFilter((k, v) -> v != '', map(
      'http.request.method', method,
      'url.path', route,
      'http.response.status_code', toString(status),
      'http.server.request.duration_ms', toString(dur_ms),
      'user.id', if(n % 4 = 0, user_id, ''),
      'error.type', if(sev_num >= 17, err, ''),
      'thread.name', concat('worker-', toString(n % 16)),
      'log.iostream', 'stdout')) AS LogAttributes
FROM numbers"

echo "inserting $(printf "%'d" "$ROWS") rows into $TARGET, spread over the last $DAYS days, $(printf "%'d" "$BATCH") per INSERT"
# Start numbering after what is already there so appended rows differ.
start=$(sql "SELECT count() FROM $TARGET")
done_rows=0
t0=$(date +%s)
while [ "$done_rows" -lt "$ROWS" ]; do
  n=$(( ROWS - done_rows < BATCH ? ROWS - done_rows : BATCH ))
  sql "INSERT INTO $TARGET (Timestamp, TraceId, SpanId, TraceFlags, SeverityText, SeverityNumber, ServiceName, Body,
       ResourceSchemaUrl, ResourceAttributes, ScopeSchemaUrl, ScopeName, ScopeVersion, ScopeAttributes, LogAttributes)
       $GEN($((start + done_rows)), $n)" >/dev/null
  done_rows=$(( done_rows + n ))
  el=$(( $(date +%s) - t0 ))
  printf "\r  %'d / %'d rows  (%ds)" "$done_rows" "$ROWS" "$el"
done
echo

[ -n "$CLUSTER" ] && sql "SYSTEM FLUSH DISTRIBUTED $TARGET $ON" >/dev/null
echo "done. On disk:"
sql "SELECT formatReadableQuantity(sum(rows)) AS rows, formatReadableSize(sum(bytes_on_disk)) AS on_disk,
  formatReadableSize(sum(data_uncompressed_bytes)) AS raw, round(sum(data_uncompressed_bytes) / sum(data_compressed_bytes), 1) AS ratio,
  count() AS parts, uniqExact(partition) AS partitions
FROM ${CLUSTER:+clusterAllReplicas('$CLUSTER', system.parts)}${CLUSTER:-system.parts} WHERE active AND database = '$DB' AND table = '$TABLE' FORMAT PrettyCompactMonoBlock"
echo "Severity mix:"
sql "SELECT SeverityText, count() AS rows, round(100 * rows / sum(rows) OVER (), 1) AS pct FROM $TARGET GROUP BY SeverityText ORDER BY rows DESC FORMAT PrettyCompactMonoBlock"
