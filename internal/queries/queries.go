// Package queries reads the running queries of every node (system.processes
// through clusterAllReplicas) and links the per-shard sub-queries of a
// distributed query to the query that started them, giving a parent ->
// child tree for the top-like view.
//
//	SELECT count() FROM events            (node 1, initial query, id A)
//	├── SELECT count() FROM events_local  (node 1, initial_query_id A)
//	└── SELECT count() FROM events_local  (node 3, initial_query_id A)
package queries

import (
	"context"
	"fmt"
	"sort"
	"strings"

	"clickview/internal/ch"
)

// Query is one row of system.processes, normalised.
type Query struct {
	Node           string            `json:"node"`
	QueryID        string            `json:"query_id"`
	InitialQueryID string            `json:"initial_query_id"`
	IsInitial      bool              `json:"is_initial_query"`
	User           string            `json:"user"`
	InitialUser    string            `json:"initial_user"`
	Address        string            `json:"address"`
	Elapsed        float64           `json:"elapsed"`
	ReadRows       int64             `json:"read_rows"`
	ReadBytes      int64             `json:"read_bytes"`
	TotalRows      int64             `json:"total_rows_approx"`
	WrittenRows    int64             `json:"written_rows"`
	WrittenBytes   int64             `json:"written_bytes"`
	Memory         int64             `json:"memory_usage"`
	PeakMemory     int64             `json:"peak_memory_usage"`
	Threads        int               `json:"threads"`
	Kind           string            `json:"query_kind"`
	Database       string            `json:"current_database"`
	SQL            string            `json:"query"`
	Client         string            `json:"client_name"`
	UserAgent      string            `json:"http_user_agent"`
	Cancelled      bool              `json:"is_cancelled"`
	Settings       map[string]string `json:"settings,omitempty"`

	// Filled in by BuildTree.
	Depth         int      `json:"depth"`
	Descendants   int      `json:"descendants"`
	ParentMissing bool     `json:"parent_missing,omitempty"`
	Children      []*Query `json:"children,omitempty"`
}

// rawQuery mirrors the JSON columns of the SELECT below.
type rawQuery struct {
	Node           string            `json:"node"`
	QueryID        string            `json:"query_id"`
	InitialQueryID string            `json:"initial_query_id"`
	IsInitial      uint8             `json:"is_initial_query"`
	User           string            `json:"user"`
	InitialUser    string            `json:"initial_user"`
	Address        string            `json:"address"`
	Elapsed        float64           `json:"elapsed"`
	ReadRows       int64             `json:"read_rows"`
	ReadBytes      int64             `json:"read_bytes"`
	TotalRows      int64             `json:"total_rows_approx"`
	WrittenRows    int64             `json:"written_rows"`
	WrittenBytes   int64             `json:"written_bytes"`
	Memory         int64             `json:"memory_usage"`
	PeakMemory     int64             `json:"peak_memory_usage"`
	Threads        int               `json:"threads"`
	Kind           string            `json:"query_kind"`
	Database       string            `json:"current_database"`
	SQL            string            `json:"query"`
	Client         string            `json:"client_name"`
	UserAgent      string            `json:"http_user_agent"`
	Cancelled      uint8             `json:"is_cancelled"`
	Settings       map[string]string `json:"settings"`
}

// Source returns "clusterAllReplicas('c', system.<table>)" or
// "system.<table>" when there is no remote cluster.
func Source(remoteCluster, table string) string {
	if remoteCluster == "" {
		return "system." + table
	}
	return fmt.Sprintf("clusterAllReplicas(%s, system.%s)", ch.Quote(remoteCluster), table)
}

// SQL is the statement used to list running queries. clickview's own
// internal queries (query_id "clickview-ui-…", "clickview-poll-…") are left
// out; the console's are kept so they can be watched and killed.
func SQL(remoteCluster string) string {
	return `SELECT displayName() AS node, query_id, initial_query_id, is_initial_query, user, initial_user,
  toString(address) AS address, elapsed, read_rows, read_bytes, total_rows_approx, written_rows, written_bytes,
  memory_usage, peak_memory_usage, length(thread_ids) AS threads, query_kind, current_database,
  substring(query, 1, 20000) AS query, client_name, http_user_agent, is_cancelled, Settings AS settings
FROM ` + Source(remoteCluster, "processes") + `
WHERE NOT (startsWith(initial_query_id, 'clickview-ui-') OR startsWith(initial_query_id, 'clickview-poll-'))`
}

// List fetches the running queries.
func List(ctx context.Context, c *ch.Client, remoteCluster string) ([]*Query, error) {
	rows, err := ch.Select[rawQuery](ctx, c, "ui", SQL(remoteCluster))
	if err != nil {
		return nil, err
	}
	out := make([]*Query, 0, len(rows))
	for _, r := range rows {
		out = append(out, &Query{
			Node: r.Node, QueryID: r.QueryID, InitialQueryID: r.InitialQueryID, IsInitial: r.IsInitial == 1,
			User: r.User, InitialUser: r.InitialUser, Address: strings.TrimPrefix(r.Address, "::ffff:"),
			Elapsed: r.Elapsed, ReadRows: r.ReadRows, ReadBytes: r.ReadBytes, TotalRows: r.TotalRows,
			WrittenRows: r.WrittenRows, WrittenBytes: r.WrittenBytes, Memory: r.Memory, PeakMemory: r.PeakMemory,
			Threads: r.Threads, Kind: r.Kind, Database: r.Database, SQL: r.SQL, Client: r.Client,
			UserAgent: r.UserAgent, Cancelled: r.Cancelled == 1, Settings: r.Settings,
		})
	}
	return out, nil
}

// BuildTree links each sub-query (is_initial_query = 0) to the query that
// started it (initial_query_id) and returns the roots. A sub-query whose
// initial query is not in the list (started on a node we cannot see, or
// already finished) becomes a root flagged ParentMissing. Siblings are
// sorted longest-running first.
func BuildTree(list []*Query) []*Query {
	byID := map[string]*Query{}
	for _, q := range list {
		q.Children = nil
		if q.IsInitial {
			byID[q.QueryID] = q
		}
	}
	var roots []*Query
	for _, q := range list {
		if q.IsInitial || q.InitialQueryID == "" || q.InitialQueryID == q.QueryID {
			roots = append(roots, q)
			continue
		}
		if p, ok := byID[q.InitialQueryID]; ok && p != q {
			p.Children = append(p.Children, q)
			continue
		}
		q.ParentMissing = true
		roots = append(roots, q)
	}
	var walk func(qs []*Query, depth int) int
	walk = func(qs []*Query, depth int) int {
		sortQueries(qs)
		total := 0
		for _, q := range qs {
			q.Depth = depth
			q.Descendants = walk(q.Children, depth+1)
			total += 1 + q.Descendants
		}
		return total
	}
	walk(roots, 0)
	return roots
}

func sortQueries(qs []*Query) {
	sort.SliceStable(qs, func(i, j int) bool {
		if qs[i].Elapsed != qs[j].Elapsed {
			return qs[i].Elapsed > qs[j].Elapsed
		}
		if qs[i].Node != qs[j].Node {
			return qs[i].Node < qs[j].Node
		}
		return qs[i].QueryID < qs[j].QueryID
	})
}

// Summary holds the header numbers of the top-like view.
type Summary struct {
	Total          int            `json:"total"`
	Roots          int            `json:"roots"`
	Cancelled      int            `json:"cancelled"`
	MemoryBytes    int64          `json:"memory_bytes"`
	ReadRows       int64          `json:"read_rows"`
	ByNode         map[string]int `json:"by_node"`
	ByUser         map[string]int `json:"by_user"`
	ByKind         []KindStat     `json:"by_kind"`
	LongestSeconds float64        `json:"longest_seconds"`
	LongestID      string         `json:"longest_id,omitempty"`
}

type KindStat struct {
	Kind       string  `json:"kind"`
	Count      int     `json:"count"`
	MaxSeconds float64 `json:"max_seconds"`
	Memory     int64   `json:"memory_bytes"`
}

// Kind returns the query kind, falling back to the first keyword of the
// SQL when ClickHouse leaves query_kind empty.
func Kind(q *Query) string {
	if q.Kind != "" {
		return q.Kind
	}
	f := strings.Fields(strings.TrimLeft(q.SQL, "( \n\t"))
	if len(f) == 0 {
		return "Unknown"
	}
	w := strings.ToUpper(f[0])
	return strings.ToUpper(w[:1]) + strings.ToLower(w[1:])
}

func Summarize(list, roots []*Query) Summary {
	s := Summary{Total: len(list), Roots: len(roots), ByNode: map[string]int{}, ByUser: map[string]int{}}
	kinds := map[string]*KindStat{}
	for _, q := range list {
		if q.Cancelled {
			s.Cancelled++
		}
		s.MemoryBytes += q.Memory
		s.ReadRows += q.ReadRows
		s.ByNode[q.Node]++
		u := q.InitialUser
		if u == "" {
			u = q.User
		}
		if q.IsInitial {
			s.ByUser[u]++
		}
		k := Kind(q)
		ks := kinds[k]
		if ks == nil {
			ks = &KindStat{Kind: k}
			kinds[k] = ks
		}
		ks.Count++
		ks.Memory += q.Memory
		ks.MaxSeconds = max(ks.MaxSeconds, q.Elapsed)
		if q.Elapsed > s.LongestSeconds {
			s.LongestSeconds, s.LongestID = q.Elapsed, q.QueryID
		}
	}
	s.ByKind = []KindStat{}
	for _, k := range kinds {
		s.ByKind = append(s.ByKind, *k)
	}
	sort.Slice(s.ByKind, func(i, j int) bool {
		if s.ByKind[i].Count != s.ByKind[j].Count {
			return s.ByKind[i].Count > s.ByKind[j].Count
		}
		return s.ByKind[i].Kind < s.ByKind[j].Kind
	})
	return s
}
