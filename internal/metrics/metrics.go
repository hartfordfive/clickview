// Package metrics exposes Prometheus metrics about the ClickHouse clusters
// in the config and about clickview itself.
//
// Cluster metrics come from a background poller: every metrics.interval each
// cluster is queried once and the results are kept as a snapshot. A scrape of
// /metrics only reads snapshots, so Prometheus scrapes never fan out into
// ClickHouse queries.
//
// ClickHouse already serves system.metrics, system.events and
// system.asynchronous_metrics on its own Prometheus endpoint (<prometheus>
// in config.xml, port 9363). clickview only adds what needs a query to work
// out: the age of the oldest query, mutations stuck for an hour, the worst
// parts-per-partition, failing replication entries and unreachable nodes.
package metrics

import (
	"context"
	"fmt"
	"log/slog"
	"strconv"
	"sync"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/collectors"

	"clickview/internal/ch"
	"clickview/internal/config"
	"clickview/internal/queries"
	"clickview/internal/topology"
)

const ns = "clickview"

// Self metrics, updated live.
var (
	CHRequestDuration = prometheus.NewHistogramVec(prometheus.HistogramOpts{
		Namespace: ns, Name: "clickhouse_request_duration_seconds",
		Help:    "Latency of HTTP calls from clickview to ClickHouse (code=0 means connection error).",
		Buckets: []float64{.005, .01, .025, .05, .1, .25, .5, 1, 2.5, 5, 10, 30, 120},
	}, []string{"cluster", "kind", "code"})

	HTTPRequests = prometheus.NewCounterVec(prometheus.CounterOpts{
		Namespace: ns, Name: "http_requests_total",
		Help: "Requests served by the clickview web server.",
	}, []string{"route", "code"})

	Kills = prometheus.NewCounterVec(prometheus.CounterOpts{
		Namespace: ns, Name: "kills_total",
		Help: "KILL QUERY / KILL MUTATION requests issued from the UI, by target and result.",
	}, []string{"cluster", "target", "result"})

	pollDuration = prometheus.NewGaugeVec(prometheus.GaugeOpts{
		Namespace: ns, Name: "poll_duration_seconds",
		Help: "Duration of the last metrics poll of a cluster.",
	}, []string{"cluster"})

	pollErrors = prometheus.NewCounterVec(prometheus.CounterOpts{
		Namespace: ns, Name: "poll_errors_total",
		Help: "Errors while polling a cluster, by section.",
	}, []string{"cluster", "section"})

	lastPoll = prometheus.NewGaugeVec(prometheus.GaugeOpts{
		Namespace: ns, Name: "poll_last_success_timestamp_seconds",
		Help: "Unix time of the last poll in which the cluster answered.",
	}, []string{"cluster"})
)

// Observe is a ch.Observer feeding CHRequestDuration.
func Observe(cluster, kind string, status int, d time.Duration) {
	CHRequestDuration.WithLabelValues(cluster, kind, strconv.Itoa(status)).Observe(d.Seconds())
}

func d(name, help string, labels ...string) *prometheus.Desc {
	return prometheus.NewDesc(ns+"_"+name, help, append([]string{"cluster"}, labels...), nil)
}

var (
	descPollUp      = d("poll_up", "1 if the cluster answered clickview's last poll.")
	descNodes       = d("nodes", "Nodes in the remote cluster (system.clusters).")
	descNodesDown   = d("nodes_unreachable", "Nodes listed in system.clusters that did not answer clusterAllReplicas().")
	descQRunning    = d("queries_running", "Running queries per node (system.processes, initial and sub-queries).", "node")
	descQMaxAge     = d("queries_max_elapsed_seconds", "Elapsed time of the longest running query, by query kind.", "kind")
	descQLong       = d("queries_long_running", "Queries running longer than metrics.long_query_threshold, by query kind.", "kind")
	descQMemory     = d("queries_memory_bytes", "Memory used by running queries per node.", "node")
	descMergesRun   = d("merges_running", "Running merges and part mutations per node.", "node")
	descMergeMaxAge = d("merges_max_elapsed_seconds", "Elapsed time of the longest running merge per node.", "node")
	descMutPending  = d("mutations_unfinished", "Mutations (ALTER UPDATE/DELETE) not done yet.")
	descMutStuck    = d("mutations_stuck", "Unfinished mutations older than metrics.stuck_mutation_after.")
	descMutFailing  = d("mutations_failing", "Unfinished mutations whose last attempt failed (latest_fail_reason set).")
	descPartsMax    = d("parts_max_per_partition", "Largest number of active parts in one partition, per node (inserts slow down at parts_to_delay_insert).", "node")
	descPartsLimit  = d("parts_to_delay_insert", "The parts_to_delay_insert MergeTree setting, for alert thresholds.")
	descReplFailing = d("replication_queue_failing", "Replication queue entries whose last attempt raised an exception, per node.", "node")
	descReplMaxQ    = d("replication_queue_max_age_seconds", "Age of the oldest replication queue entry, per node.", "node")
)

type sample struct {
	desc   *prometheus.Desc
	vt     prometheus.ValueType
	v      float64
	labels []string
}

// Poller polls clusters and implements prometheus.Collector.
type Poller struct {
	clients   []*ch.Client
	topo      *topology.Resolver
	interval  time.Duration
	longQuery time.Duration
	stuckMut  time.Duration

	mu    sync.RWMutex
	snaps map[string][]sample
}

func NewPoller(clients []*ch.Client, topo *topology.Resolver, cfg config.MetricsConfig) *Poller {
	return &Poller{clients: clients, topo: topo, interval: cfg.Interval.Duration, longQuery: cfg.LongQueryThreshold.Duration,
		stuckMut: cfg.StuckMutationAfter.Duration, snaps: map[string][]sample{}}
}

// Registry builds the registry served on /metrics.
func (p *Poller) Registry() *prometheus.Registry {
	r := prometheus.NewRegistry()
	r.MustRegister(collectors.NewGoCollector(), collectors.NewProcessCollector(collectors.ProcessCollectorOpts{}),
		CHRequestDuration, HTTPRequests, Kills, pollDuration, pollErrors, lastPoll)
	if p != nil {
		r.MustRegister(p)
	}
	return r
}

func (p *Poller) Describe(chan<- *prometheus.Desc) {} // unchecked collector

func (p *Poller) Collect(ch chan<- prometheus.Metric) {
	p.mu.RLock()
	defer p.mu.RUnlock()
	for cluster, ss := range p.snaps {
		for _, s := range ss {
			m, err := prometheus.NewConstMetric(s.desc, s.vt, s.v, append([]string{cluster}, s.labels...)...)
			if err == nil {
				ch <- m
			}
		}
	}
}

// Run polls until ctx is cancelled.
func (p *Poller) Run(ctx context.Context) {
	tick := time.NewTicker(p.interval)
	defer tick.Stop()
	for {
		var wg sync.WaitGroup
		for _, c := range p.clients {
			wg.Add(1)
			go func(c *ch.Client) { defer wg.Done(); p.pollOne(ctx, c) }(c)
		}
		wg.Wait()
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
	}
}

func (p *Poller) pollOne(ctx context.Context, c *ch.Client) {
	ctx, cancel := context.WithTimeout(ctx, p.interval)
	defer cancel()
	t0 := time.Now()
	var out []sample
	gauge := func(desc *prometheus.Desc, v float64, labels ...string) {
		out = append(out, sample{desc, prometheus.GaugeValue, v, labels})
	}
	fail := func(section string, err error) {
		pollErrors.WithLabelValues(c.Name(), section).Inc()
		slog.Debug("poll failed", "cluster", c.Name(), "section", section, "err", err)
	}
	defer func() {
		p.store(c.Name(), out)
		pollDuration.WithLabelValues(c.Name()).Set(time.Since(t0).Seconds())
	}()

	topo, err := p.topo.Get(ctx, c)
	if err != nil {
		fail("topology", err)
		gauge(descPollUp, 0)
		return
	}
	gauge(descPollUp, 1)
	lastPoll.WithLabelValues(c.Name()).SetToCurrentTime()
	rc := topo.Cluster
	src := func(t string) string { return queries.Source(rc, t) }

	// --- which nodes answer ---
	type nodeRow struct {
		Node string `json:"node"`
	}
	if rows, err := ch.Select[nodeRow](ctx, c, "poll", "SELECT displayName() AS node FROM "+src("one")); err != nil {
		fail("nodes", err)
	} else {
		expected := max(len(topo.Nodes), 1)
		gauge(descNodes, float64(expected))
		gauge(descNodesDown, float64(max(0, expected-len(rows))))
	}

	// --- running queries ---
	if list, err := queries.List(ctx, c, rc); err != nil {
		fail("queries", err)
	} else {
		maxAge, long := map[string]float64{}, map[string]float64{}
		running, mem := map[string]float64{}, map[string]float64{}
		for _, q := range list {
			k := queries.Kind(q)
			maxAge[k] = max(maxAge[k], q.Elapsed)
			if _, ok := long[k]; !ok {
				long[k] = 0
			}
			if time.Duration(q.Elapsed*float64(time.Second)) > p.longQuery {
				long[k]++
			}
			running[q.Node]++
			mem[q.Node] += float64(q.Memory)
		}
		for k, v := range maxAge {
			gauge(descQMaxAge, v, k)
			gauge(descQLong, long[k], k)
		}
		for n, v := range running {
			gauge(descQRunning, v, n)
			gauge(descQMemory, mem[n], n)
		}
	}

	// --- merges ---
	type mergeRow struct {
		Node    string  `json:"node"`
		Count   int64   `json:"c"`
		Elapsed float64 `json:"e"`
	}
	if rows, err := ch.Select[mergeRow](ctx, c, "poll", "SELECT displayName() AS node, count() AS c, max(elapsed) AS e FROM "+src("merges")+" GROUP BY node"); err != nil {
		fail("merges", err)
	} else {
		for _, r := range rows {
			gauge(descMergesRun, float64(r.Count), r.Node)
			gauge(descMergeMaxAge, r.Elapsed, r.Node)
		}
	}

	// --- mutations (per table, so read on one replica per shard is enough,
	// but non-replicated tables only show on their own node: read all) ---
	type mutRow struct {
		Pending int64 `json:"pending"`
		Stuck   int64 `json:"stuck"`
		Failing int64 `json:"failing"`
	}
	mq := fmt.Sprintf(`SELECT count() AS pending, countIf(create_time < now() - %d) AS stuck, countIf(latest_fail_reason != '') AS failing
FROM (SELECT database, table, mutation_id, min(create_time) AS create_time, anyIf(latest_fail_reason, latest_fail_reason != '') AS latest_fail_reason
  FROM %s WHERE NOT is_done GROUP BY database, table, mutation_id)`, int(p.stuckMut.Seconds()), src("mutations"))
	if rows, err := ch.Select[mutRow](ctx, c, "poll", mq); err != nil || len(rows) == 0 {
		fail("mutations", err)
	} else {
		gauge(descMutPending, float64(rows[0].Pending))
		gauge(descMutStuck, float64(rows[0].Stuck))
		gauge(descMutFailing, float64(rows[0].Failing))
	}

	// --- parts per partition ---
	type partRow struct {
		Node string `json:"node"`
		Max  int64  `json:"m"`
	}
	pq := "SELECT node, max(c) AS m FROM (SELECT displayName() AS node, database, table, partition_id, count() AS c FROM " + src("parts") +
		" WHERE active GROUP BY node, database, table, partition_id) GROUP BY node"
	if rows, err := ch.Select[partRow](ctx, c, "poll", pq); err != nil {
		fail("parts", err)
	} else {
		for _, r := range rows {
			gauge(descPartsMax, float64(r.Max), r.Node)
		}
	}
	type limitRow struct {
		V string `json:"value"`
	}
	if rows, err := ch.Select[limitRow](ctx, c, "poll", "SELECT value FROM system.merge_tree_settings WHERE name = 'parts_to_delay_insert'"); err == nil && len(rows) == 1 {
		if v, err := strconv.ParseFloat(rows[0].V, 64); err == nil {
			gauge(descPartsLimit, v)
		}
	}

	// --- replication queue ---
	type replRow struct {
		Node    string  `json:"node"`
		Failing int64   `json:"failing"`
		MaxAge  float64 `json:"max_age"`
	}
	rq := "SELECT displayName() AS node, countIf(last_exception != '') AS failing, if(count() = 0, 0, dateDiff('second', min(create_time), now())) AS max_age FROM " +
		src("replication_queue") + " GROUP BY node"
	if rows, err := ch.Select[replRow](ctx, c, "poll", rq); err != nil {
		fail("replication", err)
	} else {
		for _, r := range rows {
			gauge(descReplFailing, float64(r.Failing), r.Node)
			gauge(descReplMaxQ, r.MaxAge, r.Node)
		}
	}
}

func (p *Poller) store(cluster string, s []sample) {
	p.mu.Lock()
	p.snaps[cluster] = s
	p.mu.Unlock()
}
