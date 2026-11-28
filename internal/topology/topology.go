// Package topology works out which <remote_servers> cluster clickview uses to
// reach every node (clusterAllReplicas) and lists that cluster's nodes.
package topology

import (
	"context"
	"sort"
	"strings"
	"sync"
	"time"

	"clickview/internal/ch"
)

// Node is one replica of the remote cluster, from system.clusters.
type Node struct {
	Shard     int    `json:"shard_num"`
	Replica   int    `json:"replica_num"`
	Host      string `json:"host_name"`
	Address   string `json:"host_address"`
	Port      int    `json:"port"`
	IsLocal   bool   `json:"is_local"`
	Errors    int64  `json:"errors_count"`
	Slowdowns int64  `json:"slowdowns_count"`
	Estimated int64  `json:"estimated_recovery_time"`
	Weight    int    `json:"weight"`
}

// Info is what the UI and the poller need.
type Info struct {
	// Cluster is the remote cluster name, or "" for "this node only".
	Cluster string `json:"cluster"`
	// Detected is true when Cluster was chosen automatically.
	Detected bool `json:"detected"`
	// Candidates are every cluster in system.clusters, with host counts.
	Candidates []Candidate `json:"candidates"`
	Nodes      []Node      `json:"nodes"`
	Shards     int         `json:"shards"`
}

type Candidate struct {
	Name    string `json:"name"`
	Hosts   int    `json:"hosts"`
	Shards  int    `json:"shards"`
	IsLocal bool   `json:"is_local"`
}

type cached struct {
	at   time.Time
	info Info
}

// Resolver caches the answer per clickview cluster for a minute.
type Resolver struct {
	mu    sync.Mutex
	cache map[string]cached
}

func NewResolver() *Resolver { return &Resolver{cache: map[string]cached{}} }

type row struct {
	Cluster string `json:"cluster"`
	Node
	IsLocalU uint8 `json:"is_local"`
}

// Get returns the topology of c, from cache when fresh.
func (r *Resolver) Get(ctx context.Context, c *ch.Client) (Info, error) {
	r.mu.Lock()
	hit, ok := r.cache[c.Name()]
	r.mu.Unlock()
	if ok && time.Since(hit.at) < time.Minute {
		return hit.info, nil
	}
	info, err := resolve(ctx, c)
	if err != nil {
		if ok { // keep serving the last known answer
			return hit.info, nil
		}
		return Info{}, err
	}
	r.mu.Lock()
	r.cache[c.Name()] = cached{time.Now(), info}
	r.mu.Unlock()
	return info, nil
}

func resolve(ctx context.Context, c *ch.Client) (Info, error) {
	rows, err := ch.Select[row](ctx, c, "ui", `SELECT cluster, shard_num, replica_num, host_name, host_address, port,
  is_local, errors_count, slowdowns_count, estimated_recovery_time, shard_weight AS weight
FROM system.clusters ORDER BY cluster, shard_num, replica_num`)
	if err != nil {
		return Info{}, err
	}
	byCluster := map[string][]Node{}
	for _, rw := range rows {
		n := rw.Node
		n.IsLocal = rw.IsLocalU == 1
		byCluster[rw.Cluster] = append(byCluster[rw.Cluster], n)
	}
	var info Info
	for name, nodes := range byCluster {
		cand := Candidate{Name: name, Hosts: len(nodes)}
		shards := map[int]bool{}
		for _, n := range nodes {
			shards[n.Shard] = true
			cand.IsLocal = cand.IsLocal || n.IsLocal
		}
		cand.Shards = len(shards)
		info.Candidates = append(info.Candidates, cand)
	}
	sort.Slice(info.Candidates, func(i, j int) bool { return info.Candidates[i].Name < info.Candidates[j].Name })

	want := c.Config().RemoteCluster
	switch {
	case want == "-":
		want = ""
	case want == "":
		want = pick(info.Candidates)
		info.Detected = true
	}
	info.Cluster = want
	info.Nodes = byCluster[want]
	shards := map[int]bool{}
	for _, n := range info.Nodes {
		shards[n.Shard] = true
	}
	info.Shards = len(shards)
	return info, nil
}

// pick chooses the cluster that contains this node and has the most hosts.
// ClickHouse ships sample clusters (test_shard_localhost, parallel_replicas...)
// that are skipped when a real one exists.
func pick(cands []Candidate) string {
	best := ""
	bestHosts := 0
	for _, c := range cands {
		if !c.IsLocal || sample(c.Name) {
			continue
		}
		// A one-host cluster is just this node: query it directly, which
		// also avoids needing inter-server credentials.
		if c.Hosts > 1 && c.Hosts > bestHosts {
			best, bestHosts = c.Name, c.Hosts
		}
	}
	return best
}

func sample(name string) bool {
	return strings.HasPrefix(name, "test_") || strings.Contains(name, "parallel_replicas") || name == "test_cluster_two_shards"
}
