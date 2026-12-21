// Package rebalance helps grow a cluster: it copies table schemas to nodes
// that lack them (new shards or replicas), measures how a table's data is
// spread across shards, proposes which parts to move to even it out, and
// moves them (ReplicatedMergeTree tables) once a person approves the plan.
//
// Everything here talks to single nodes directly, because a part move is
// three statements that must run on given nodes:
//
//	destination replica:  ALTER TABLE t FETCH PART 'p' FROM '<source shard zookeeper path>'
//	destination replica:  ALTER TABLE t ATTACH PART 'p'     (replicated to its shard)
//	source replica:       ALTER TABLE t DROP PART 'p'       (replicated to its shard)
//
// Nodes come from system.clusters (the remote cluster clickview uses), and
// their HTTP URL from the cluster's node_url / node_urls config. Before
// anything runs on a node, clickview checks that the node it reached is the
// one it meant: the node itself must report that shard and replica as
// is_local in system.clusters.
package rebalance

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"sort"
	"sync"
	"time"

	"clickview/internal/ch"
	"clickview/internal/topology"
)

// Kind is the metrics label and query_id prefix of everything this package sends.
const Kind = "rebalance"

// moveTimeout bounds one statement on a node (a FETCH of a big part).
const moveTimeout = 2 * time.Hour

// Node is one replica of the remote cluster, reached directly.
type Node struct {
	Shard   int    `json:"shard"`
	Replica int    `json:"replica"`
	Host    string `json:"host"`
	Port    int    `json:"port"`
	Weight  int    `json:"weight"`
	URL     string `json:"url"`
	// Source says where URL came from: node_urls, urls or node_url.
	Source  string `json:"source"`
	Version string `json:"version,omitempty"`
	// Error says why the node cannot be used (unreachable, wrong node...).
	Error  string     `json:"error,omitempty"`
	client *ch.Client `json:"-"`
}

func (n *Node) OK() bool { return n.Error == "" && n.client != nil }

// Name is how the UI names a node: "shard 2 · ch3".
func (n *Node) Name() string { return fmt.Sprintf("shard %d · %s", n.Shard, n.Host) }

// Cluster is the set of nodes of one remote cluster.
type Cluster struct {
	Name  string  `json:"cluster"`
	Nodes []*Node `json:"nodes"`
}

// Shards lists the shard numbers in order.
func (c *Cluster) Shards() []int {
	seen := map[int]bool{}
	var out []int
	for _, n := range c.Nodes {
		if !seen[n.Shard] {
			seen[n.Shard] = true
			out = append(out, n.Shard)
		}
	}
	sort.Ints(out)
	return out
}

// Replicas returns the nodes of one shard.
func (c *Cluster) Replicas(shard int) []*Node {
	var out []*Node
	for _, n := range c.Nodes {
		if n.Shard == shard {
			out = append(out, n)
		}
	}
	return out
}

// First returns the first usable replica of a shard, or nil.
func (c *Cluster) First(shard int) *Node {
	for _, n := range c.Replicas(shard) {
		if n.OK() {
			return n
		}
	}
	return nil
}

// Connect builds a client for every node of the remote cluster and checks
// that each URL reaches the node it should. A node's URL is, in order:
//
//  1. its node_urls entry in the config;
//  2. one of the cluster's own urls, when that url turns out to be this
//     node (each url is asked which shard and replica it is), so a config
//     that lists every node, e.g. urls: [http://127.0.0.1:8124,
//     http://127.0.0.1:8125], needs nothing more;
//  3. node_url with {host} replaced (default: the scheme and port of the
//     first url with the host_name from system.clusters).
func Connect(ctx context.Context, c *ch.Client, topo topology.Info) (*Cluster, error) {
	if topo.Cluster == "" || len(topo.Nodes) < 2 {
		return nil, fmt.Errorf("rebalancing needs a multi-node cluster in <remote_servers>: clickview sees a single node (set remote_cluster in the config if it picked the wrong one)")
	}
	cfg := c.Config()
	known := discover(ctx, c, topo.Cluster)
	cl := &Cluster{Name: topo.Cluster}
	var wg sync.WaitGroup
	for _, tn := range topo.Nodes {
		n := &Node{Shard: tn.Shard, Replica: tn.Replica, Host: tn.Host, Port: tn.Port, Weight: tn.Weight}
		if u, ok := cfg.NodeURLFor(tn.Host, tn.Port); ok {
			n.URL, n.Source = u, "node_urls"
		} else if u, ok := known[[2]int{tn.Shard, tn.Replica}]; ok {
			n.URL, n.Source = u, "urls"
		} else {
			n.URL, n.Source = cfg.URLForNode(tn.Host, tn.Port), "node_url"
		}
		cl.Nodes = append(cl.Nodes, n)
		wg.Add(1)
		go func() {
			defer wg.Done()
			n.client, n.Version, n.Error = check(ctx, c, topo.Cluster, n)
		}()
	}
	wg.Wait()
	sort.Slice(cl.Nodes, func(i, j int) bool {
		a, b := cl.Nodes[i], cl.Nodes[j]
		if a.Shard != b.Shard {
			return a.Shard < b.Shard
		}
		return a.Replica < b.Replica
	})
	return cl, nil
}

// discover asks each of the cluster's configured urls which node it is.
func discover(ctx context.Context, c *ch.Client, cluster string) map[[2]int]string {
	out := map[[2]int]string{}
	var mu sync.Mutex
	var wg sync.WaitGroup
	for _, u := range c.Config().URLs {
		wg.Add(1)
		go func() {
			defer wg.Done()
			nc, err := c.ForNode(u, 0)
			if err != nil {
				return
			}
			id, err := whoIs(ctx, nc, cluster)
			if err != nil || len(id) != 1 {
				return
			}
			mu.Lock()
			if _, dup := out[[2]int{id[0].Shard, id[0].Replica}]; !dup {
				out[[2]int{id[0].Shard, id[0].Replica}] = u
			}
			mu.Unlock()
		}()
	}
	wg.Wait()
	return out
}

type identity struct {
	Shard   int    `json:"shard_num"`
	Replica int    `json:"replica_num"`
	Version string `json:"v"`
}

func whoIs(ctx context.Context, nc *ch.Client, cluster string) ([]identity, error) {
	cctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	return ch.Select[identity](cctx, nc, Kind, `SELECT shard_num, replica_num, version() AS v FROM system.clusters WHERE cluster = `+ch.Quote(cluster)+` AND is_local`)
}

func check(ctx context.Context, c *ch.Client, cluster string, n *Node) (*ch.Client, string, string) {
	nc, err := c.ForNode(n.URL, moveTimeout)
	if err != nil {
		return nil, "", err.Error()
	}
	rows, err := whoIs(ctx, nc, cluster)
	if err != nil {
		return nil, "", fmt.Sprintf("cannot reach it at %s (from %s): %s", n.URL, n.Source, shortErr(err))
	}
	for _, r := range rows {
		if r.Shard == n.Shard && r.Replica == n.Replica {
			return nc, r.Version, ""
		}
	}
	return nil, "", fmt.Sprintf("%s (from %s) answered, but it is not shard %d replica %d of %s", n.URL, n.Source, n.Shard, n.Replica, cluster)
}

// shortErr drops the request URL (with its query string) from transport
// errors: "dial tcp: lookup ch1: no such host" says enough.
func shortErr(err error) string {
	var ue *url.Error
	if errors.As(err, &ue) {
		return ue.Err.Error()
	}
	return err.Error()
}

// NodeErrors lists the nodes that cannot be used.
func (c *Cluster) NodeErrors() []string {
	out := []string{}
	for _, n := range c.Nodes {
		if !n.OK() {
			out = append(out, n.Name()+": "+n.Error)
		}
	}
	return out
}
