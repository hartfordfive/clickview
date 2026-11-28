#!/usr/bin/env bash
# Starts a local 4-node ClickHouse cluster (2 shards x 2 replicas) with an
# embedded ClickHouse Keeper on node 1, using only the `clickhouse` binary.
# No Docker needed. Data lives in ./.demo (delete it to start over).
#
#   scripts/demo-cluster.sh start    # start the 4 servers (default)
#   scripts/demo-cluster.sh stop     # stop them
#   scripts/demo-cluster.sh status
#
# Node i listens on HTTP 1812i, native TCP 1900i, interserver 1901i,
# Prometheus 1936i. The cluster is named "demo" in remote_servers.
set -euo pipefail

CH=${CLICKHOUSE:-clickhouse}
ROOT=${DEMO_DIR:-$(cd "$(dirname "$0")/.." && pwd)/.demo}
CMD=${1:-start}

node_dir() { echo "$ROOT/node$1"; }

write_config() {
  local i=$1 shard=$2 replica=$3 d
  d=$(node_dir "$i")
  mkdir -p "$d"/{data,tmp,user_files,logs,format_schemas,backups}
  cat >"$d/config.xml" <<EOF
<clickhouse>
  <logger><level>warning</level><log>$d/logs/server.log</log><errorlog>$d/logs/error.log</errorlog><size>50M</size><count>2</count></logger>
  <display_name>ch-demo-$i</display_name>
  <listen_host>127.0.0.1</listen_host>
  <http_port>1812$i</http_port>
  <tcp_port>1900$i</tcp_port>
  <interserver_http_port>1901$i</interserver_http_port>
  <interserver_http_host>127.0.0.1</interserver_http_host>
  <prometheus><endpoint>/metrics</endpoint><port>1936$i</port><metrics>true</metrics><events>true</events><asynchronous_metrics>true</asynchronous_metrics></prometheus>
  <path>$d/data/</path>
  <tmp_path>$d/tmp/</tmp_path>
  <user_files_path>$d/user_files/</user_files_path>
  <format_schema_path>$d/format_schemas/</format_schema_path>
  <mark_cache_size>268435456</mark_cache_size>
  <max_server_memory_usage_to_ram_ratio>0.2</max_server_memory_usage_to_ram_ratio>
  <users_config>users.xml</users_config>
  <access_control_path>$d/data/access/</access_control_path>
  <default_database>default</default_database>
  <query_log><database>system</database><table>query_log</table><flush_interval_milliseconds>2000</flush_interval_milliseconds></query_log>
  <part_log><database>system</database><table>part_log</table><flush_interval_milliseconds>2000</flush_interval_milliseconds></part_log>
  <storage_configuration><disks><backups><type>local</type><path>$d/backups/</path></backups></disks></storage_configuration>
  <backups><allowed_disk>backups</allowed_disk><allowed_path>$d/backups/</allowed_path></backups>
  <macros><cluster>demo</cluster><shard>0$shard</shard><replica>ch-demo-$i</replica></macros>
  <remote_servers>
    <demo>
      <shard><internal_replication>true</internal_replication>
        <replica><host>127.0.0.1</host><port>19001</port></replica>
        <replica><host>127.0.0.1</host><port>19002</port></replica>
      </shard>
      <shard><internal_replication>true</internal_replication>
        <replica><host>127.0.0.1</host><port>19003</port></replica>
        <replica><host>127.0.0.1</host><port>19004</port></replica>
      </shard>
    </demo>
  </remote_servers>
  <zookeeper><node><host>127.0.0.1</host><port>19181</port></node></zookeeper>
  <distributed_ddl><path>/clickhouse/task_queue/ddl</path></distributed_ddl>
EOF
  if [ "$i" = 1 ]; then
    cat >>"$d/config.xml" <<EOF
  <keeper_server>
    <tcp_port>19181</tcp_port>
    <server_id>1</server_id>
    <log_storage_path>$d/data/coordination/log</log_storage_path>
    <snapshot_storage_path>$d/data/coordination/snapshots</snapshot_storage_path>
    <coordination_settings><operation_timeout_ms>10000</operation_timeout_ms><session_timeout_ms>30000</session_timeout_ms><raft_logs_level>warning</raft_logs_level></coordination_settings>
    <raft_configuration><server><id>1</id><hostname>127.0.0.1</hostname><port>19234</port></server></raft_configuration>
  </keeper_server>
EOF
  fi
  echo "</clickhouse>" >>"$d/config.xml"

  # Users: "default" (no password, local demo only) and two clickview accounts
  # showing the recommended grants (see SETUP.md).
  cat >"$d/users.xml" <<'EOF'
<clickhouse>
  <profiles>
    <default><max_memory_usage>2000000000</max_memory_usage></default>
    <readonly><readonly>2</readonly></readonly>
  </profiles>
  <users>
    <default>
      <password></password>
      <networks><ip>127.0.0.1</ip><ip>::1</ip></networks>
      <profile>default</profile><quota>default</quota>
      <access_management>1</access_management>
      <named_collection_control>1</named_collection_control>
    </default>
    <clickview_viewer>
      <password>viewer-password-demo</password>
      <networks><ip>127.0.0.1</ip><ip>::1</ip></networks>
      <profile>readonly</profile><quota>default</quota>
      <grants><query>GRANT SELECT, SHOW, REMOTE ON *.*</query></grants>
    </clickview_viewer>
  </users>
  <quotas><default><interval><duration>3600</duration><queries>0</queries><errors>0</errors><result_rows>0</result_rows><read_rows>0</read_rows><execution_time>0</execution_time></interval></default></quotas>
</clickhouse>
EOF
}

pidfile() { echo "$(node_dir "$1")/server.pid"; }

running() { [ -f "$(pidfile "$1")" ] && kill -0 "$(cat "$(pidfile "$1")")" 2>/dev/null; }

start() {
  command -v "$CH" >/dev/null || { echo "clickhouse binary not found (brew install clickhouse, or set CLICKHOUSE=/path)"; exit 1; }
  local layout=("1 1" "1 2" "2 1" "2 2") i
  for i in 1 2 3 4; do
    # shellcheck disable=SC2086
    write_config "$i" ${layout[$((i - 1))]}
    if running "$i"; then echo "node$i already running"; continue; fi
    (cd "$(node_dir "$i")" && nohup "$CH" server --config-file=config.xml --pid-file=server.pid </dev/null >logs/stdout.log 2>&1 &)
    echo "started node$i  http://127.0.0.1:1812$i"
  done
  echo -n "waiting for the servers"
  for i in 1 2 3 4; do
    for _ in $(seq 1 60); do
      curl -fsS "http://127.0.0.1:1812$i/ping" >/dev/null 2>&1 && break
      echo -n "."; sleep 0.5
    done
  done
  echo " ok"
}

stop() {
  local i
  for i in 4 3 2 1; do
    if running "$i"; then kill "$(cat "$(pidfile "$i")")" && echo "stopped node$i"; fi
  done
}

status() {
  local i
  for i in 1 2 3 4; do
    if running "$i"; then echo "node$i up   http://127.0.0.1:1812$i"; else echo "node$i down"; fi
  done
}

case "$CMD" in
  start) start ;;
  stop) stop ;;
  status) status ;;
  *) echo "usage: $0 start|stop|status"; exit 2 ;;
esac
