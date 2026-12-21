package tenant

import (
	"context"
	"sync"
	"time"

	"clickview/internal/ch"
)

// FleetRow is one cluster on the Fleet page.
type FleetRow struct {
	Cluster          string   `json:"cluster"`
	Description      string   `json:"description,omitempty"`
	OK               bool     `json:"ok"`
	Error            string   `json:"error,omitempty"`
	Version          string   `json:"version,omitempty"`
	Nodes            int      `json:"nodes"`
	NodesDown        int      `json:"nodes_down"`
	UptimeSec        float64  `json:"uptime_seconds"`
	DiskUsedPct      *float64 `json:"disk_used_pct,omitempty"` // fullest disk of any node
	Running          int      `json:"running_queries"`
	MaxPartsInPart   int      `json:"max_parts_per_partition"`
	ReplicasReadOnly int      `json:"replicas_readonly"`
	MaxReplicaDelay  float64  `json:"max_replica_delay_seconds"`
	ReplQueue        int      `json:"replication_queue"`
	Errors1h         *int     `json:"errors_1h,omitempty"` // failed queries in the last hour (query_log)
	TookMs           int64    `json:"took_ms"`
}

// Fleet reads a short health summary of one cluster. remote is the
// remote_servers cluster that reaches every node ("" = this node only),
// nodes how many nodes it should have.
func Fleet(ctx context.Context, c *ch.Client, remote string, nodes int) FleetRow {
	t0 := time.Now()
	row := FleetRow{Cluster: c.Name(), Description: c.Config().Description, Nodes: max(nodes, 1)}
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	sys := func(t string) string {
		if remote == "" {
			return "system." + t
		}
		return "clusterAllReplicas(" + ch.Quote(remote) + ", system." + t + ")"
	}
	one := func(sql string) []any {
		_, rows, err := queryCompact(ctx, c, "fleet", sql, 1)
		if err != nil || len(rows) == 0 {
			return nil
		}
		return rows[0]
	}
	num := func(v []any, i int) float64 {
		if i < len(v) {
			f, _ := toFloat(v[i])
			return f
		}
		return 0
	}

	// The first query tells whether the cluster answers at all.
	_, rows, err := queryCompact(ctx, c, "fleet", "SELECT version(), uptime(), count() FROM "+sys("one"), 1)
	if err != nil {
		row.Error = err.Error()
		row.TookMs = time.Since(t0).Milliseconds()
		return row
	}
	row.OK = true
	if len(rows) > 0 {
		row.Version, _ = rows[0][0].(string)
		row.UptimeSec = num(rows[0], 1)
		if up := int(num(rows[0], 2)); remote != "" {
			row.NodesDown = max(row.Nodes-up, 0)
		}
	}

	var wg sync.WaitGroup
	var mu sync.Mutex
	run := func(f func()) {
		wg.Add(1)
		go func() { defer wg.Done(); f() }()
	}
	run(func() {
		if v := one("SELECT max(1 - free_space / total_space) * 100 FROM " + sys("disks") + " WHERE total_space > 0"); v != nil {
			d := num(v, 0)
			mu.Lock()
			row.DiskUsedPct = &d
			mu.Unlock()
		}
	})
	run(func() {
		v := one("SELECT count() FROM " + sys("processes") + " WHERE is_initial_query")
		mu.Lock()
		row.Running = int(num(v, 0))
		mu.Unlock()
	})
	run(func() {
		v := one("SELECT max(c) FROM (SELECT count() AS c FROM " + sys("parts") + " WHERE active GROUP BY hostName(), database, table, partition_id)")
		mu.Lock()
		row.MaxPartsInPart = int(num(v, 0))
		mu.Unlock()
	})
	run(func() {
		v := one("SELECT countIf(is_readonly), max(absolute_delay), sum(queue_size) FROM " + sys("replicas"))
		mu.Lock()
		row.ReplicasReadOnly, row.MaxReplicaDelay, row.ReplQueue = int(num(v, 0)), num(v, 1), int(num(v, 2))
		mu.Unlock()
	})
	run(func() {
		v := one("SELECT count() FROM " + sys("query_log") + " WHERE event_time > now() - INTERVAL 1 HOUR AND type IN ('ExceptionBeforeStart', 'ExceptionWhileProcessing') AND is_initial_query")
		if v != nil {
			n := int(num(v, 0))
			mu.Lock()
			row.Errors1h = &n
			mu.Unlock()
		}
	})
	wg.Wait()
	row.TookMs = time.Since(t0).Milliseconds()
	return row
}
