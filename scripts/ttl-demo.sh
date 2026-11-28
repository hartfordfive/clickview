#!/usr/bin/env bash
# Sets up TTL situations on the demo cluster so the TTL page has something to
# show. Run after `make demo-cluster`. Each table ends up in a different state:
#
#   otel.otel_logs                 30-day DELETE, ttl_only_drop_parts = 1, data over 45 days
#                                  -> today's partition is partly expired but kept until the
#                                     whole part expires; empty parts left by insert-time TTL
#   clickview_demo.events_local      TTL shortened to 90 days WITHOUT materializing it
#                                  -> part TTL info is stale: only an exact scan shows the
#                                     rows that are already past the new TTL
#                                  + a column TTL: url is cleared after 30 days
#   clickview_demo.http_logs_local   RECOMPRESS after 2 days + DELETE after 5 days, changed on
#                                  shard 1 only (no ON CLUSTER) -> TTL differs between nodes
#   clickview_demo.users             no TTL at all
#
#   CH_URL=http://127.0.0.1:18121 CLUSTER=demo scripts/ttl-demo.sh
set -euo pipefail

CH_URL=${CH_URL:-http://127.0.0.1:18121}
CH_USER=${CH_USER:-default}
CH_PASSWORD=${CH_PASSWORD:-}
CLUSTER=${CLUSTER:-demo}
cd "$(dirname "$0")/.."

sql() {
  local out
  if ! out=$(curl -sS --fail-with-body -H "X-ClickHouse-User: $CH_USER" -H "X-ClickHouse-Key: $CH_PASSWORD" \
      "$CH_URL/?distributed_ddl_task_timeout=120&alter_sync=2" --data-binary "$1"); then
    echo "query failed: ${1:0:160}…" >&2; echo "${out:0:600}" >&2; exit 1
  fi
}

echo "1/3 otel.otel_logs: 30-day TTL, 45 days of data"
CH_URL=$CH_URL CH_PASSWORD=$CH_PASSWORD scripts/otel-logs.sh -c "$CLUSTER" -n 2m -b 500k -d 45 -T 30 -r >/dev/null

echo "2/3 clickview_demo.events_local: shorten TTL to 90 days without materializing, add a column TTL"
sql "ALTER TABLE clickview_demo.events_local ON CLUSTER '$CLUSTER' MODIFY TTL event_date + INTERVAL 90 DAY
     SETTINGS materialize_ttl_after_modify = 0"
sql "ALTER TABLE clickview_demo.events_local ON CLUSTER '$CLUSTER' MODIFY COLUMN url String CODEC(ZSTD(3)) TTL event_date + INTERVAL 30 DAY
     SETTINGS materialize_ttl_after_modify = 0"

echo "3/3 clickview_demo.http_logs_local: recompress + delete TTL on shard 1 only"
sql "ALTER TABLE clickview_demo.http_logs_local MODIFY TTL toDateTime(ts) + INTERVAL 2 DAY RECOMPRESS CODEC(ZSTD(9)),
     toDateTime(ts) + INTERVAL 5 DAY DELETE"

echo "done: open the TTL page in clickview"
