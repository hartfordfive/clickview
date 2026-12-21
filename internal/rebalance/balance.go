package rebalance

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"math"
	"sort"
	"strings"
	"sync"
	"time"

	"clickview/internal/ch"
)

// ShardStat is one table on one shard.
type ShardStat struct {
	Shard   int   `json:"shard"`
	Present bool  `json:"present"`
	Bytes   int64 `json:"bytes"`
	Rows    int64 `json:"rows"`
	Parts   int64 `json:"parts"`
}

// TableBalance is how one table is spread across shards.
type TableBalance struct {
	Database   string      `json:"database"`
	Table      string      `json:"table"`
	Engine     string      `json:"engine"`
	Replicated bool        `json:"replicated"`
	Shards     []ShardStat `json:"shards"`
	Bytes      int64       `json:"bytes"`
	Rows       int64       `json:"rows"`
	SpreadPct  float64     `json:"spread_pct"`
}

// Overview is the Balance list.
type Overview struct {
	Cluster  string         `json:"cluster"`
	Nodes    []*Node        `json:"nodes"`
	Shards   []int          `json:"shards"`
	Weights  map[int]int    `json:"weights"`
	Tables   []TableBalance `json:"tables"`
	Warnings []string       `json:"warnings"`
}

type sizeRow struct {
	Database string `json:"database"`
	Table    string `json:"table"`
	Bytes    int64  `json:"bytes"`
	Rows     int64  `json:"rows"`
	Parts    int64  `json:"parts"`
}

type engineRow struct {
	Database string `json:"database"`
	Name     string `json:"name"`
	Engine   string `json:"engine"`
}

func weights(cl *Cluster) map[int]int {
	w := map[int]int{}
	for _, n := range cl.Nodes {
		if n.Weight > 0 {
			w[n.Shard] = n.Weight
		} else if w[n.Shard] == 0 {
			w[n.Shard] = 1
		}
	}
	return w
}

// spread is the worst deviation of a shard from its weighted share.
func spread(bytes map[int]int64, w map[int]int) float64 {
	var total int64
	var wsum int
	for s, b := range bytes {
		total += b
		wsum += w[s]
	}
	if total == 0 || wsum == 0 {
		return 0
	}
	worst := 0.0
	for s, b := range bytes {
		t := float64(total) * float64(w[s]) / float64(wsum)
		worst = math.Max(worst, math.Abs(100*(float64(b)-t)/t))
	}
	return worst
}

// Tables lists every MergeTree table with its size on each shard (read
// from the first reachable replica of the shard).
func Tables(ctx context.Context, cl *Cluster) *Overview {
	ov := &Overview{Cluster: cl.Name, Nodes: cl.Nodes, Shards: cl.Shards(), Weights: weights(cl), Tables: []TableBalance{}, Warnings: cl.NodeErrors()}
	type res struct {
		sizes   []sizeRow
		engines []engineRow
		err     error
	}
	results := map[int]*res{}
	var mu sync.Mutex
	var wg sync.WaitGroup
	for _, shard := range ov.Shards {
		n := cl.First(shard)
		if n == nil {
			ov.Warnings = append(ov.Warnings, fmt.Sprintf("shard %d: no reachable replica, its sizes are unknown", shard))
			continue
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			r := &res{}
			r.engines, r.err = ch.Select[engineRow](ctx, n.client, Kind, `SELECT database, name, engine FROM system.tables
WHERE `+notSystem("database")+` AND engine LIKE '%MergeTree%' AND NOT is_temporary`)
			if r.err == nil {
				r.sizes, r.err = ch.Select[sizeRow](ctx, n.client, Kind, `SELECT database, table, sum(bytes_on_disk) AS bytes, sum(rows) AS rows, count() AS parts
FROM system.parts WHERE active AND `+notSystem("database")+` GROUP BY database, table`)
			}
			mu.Lock()
			results[shard] = r
			mu.Unlock()
		}()
	}
	wg.Wait()
	byKey := map[string]*TableBalance{}
	for _, shard := range ov.Shards {
		r := results[shard]
		if r == nil {
			continue
		}
		if r.err != nil {
			ov.Warnings = append(ov.Warnings, fmt.Sprintf("shard %d: %v", shard, r.err))
			continue
		}
		sizes := map[string]sizeRow{}
		for _, s := range r.sizes {
			sizes[s.Database+"\x00"+s.Table] = s
		}
		for _, e := range r.engines {
			key := e.Database + "\x00" + e.Name
			tb := byKey[key]
			if tb == nil {
				tb = &TableBalance{Database: e.Database, Table: e.Name, Engine: e.Engine, Replicated: strings.HasPrefix(e.Engine, "Replicated")}
				byKey[key] = tb
			}
			s := sizes[key]
			tb.Shards = append(tb.Shards, ShardStat{Shard: shard, Present: true, Bytes: s.Bytes, Rows: s.Rows, Parts: s.Parts})
		}
	}
	for _, tb := range byKey {
		have := map[int]bool{}
		bytes := map[int]int64{}
		for _, s := range tb.Shards {
			have[s.Shard] = true
			bytes[s.Shard] = s.Bytes
			tb.Bytes += s.Bytes
			tb.Rows += s.Rows
		}
		for _, shard := range ov.Shards {
			if !have[shard] && results[shard] != nil && results[shard].err == nil {
				tb.Shards = append(tb.Shards, ShardStat{Shard: shard})
				bytes[shard] = 0
			}
		}
		sort.Slice(tb.Shards, func(i, j int) bool { return tb.Shards[i].Shard < tb.Shards[j].Shard })
		tb.SpreadPct = spread(bytes, ov.Weights)
		ov.Tables = append(ov.Tables, *tb)
	}
	sort.Slice(ov.Tables, func(i, j int) bool {
		if ov.Tables[i].Bytes != ov.Tables[j].Bytes {
			return ov.Tables[i].Bytes > ov.Tables[j].Bytes
		}
		return ov.Tables[i].Database+"."+ov.Tables[i].Table < ov.Tables[j].Database+"."+ov.Tables[j].Table
	})
	return ov
}

// TablePlan is a proposal for one table, kept on the server so that the
// job runs exactly what the person approved.
type TablePlan struct {
	ID         string         `json:"id"`
	Cluster    string         `json:"cluster"`
	Database   string         `json:"database"`
	Table      string         `json:"table"`
	Engine     string         `json:"engine"`
	Replicated bool           `json:"replicated"`
	Proposal   Proposal       `json:"proposal"`
	Warnings   []string       `json:"warnings"`
	Blockers   []string       `json:"blockers"` // why the moves cannot run from clickview
	Paths      map[int]string `json:"zookeeper_paths"`
	Runbook    string         `json:"runbook"`
	CreatedAt  time.Time      `json:"created_at"`
	CreatedBy  string         `json:"created_by"`
}

// Runnable says whether clickview can carry the plan out.
func (p *TablePlan) Runnable() bool { return len(p.Blockers) == 0 && len(p.Proposal.Moves) > 0 }

type tableDef struct {
	Engine     string `json:"engine"`
	EngineFull string `json:"engine_full"`
}

// PlanTable reads the table's parts on every shard and proposes moves.
func PlanTable(ctx context.Context, cl *Cluster, db, table string, o Options) (*TablePlan, error) {
	tp := &TablePlan{Cluster: cl.Name, Database: db, Table: table, Paths: map[int]string{}, Warnings: []string{}, Blockers: []string{}, CreatedAt: time.Now().UTC()}
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	tp.ID = hex.EncodeToString(b)
	w := weights(cl)
	where := "database = " + ch.Quote(db) + " AND table = " + ch.Quote(table)
	var loads []ShardLoad
	for _, shard := range cl.Shards() {
		n := cl.First(shard)
		if n == nil {
			tp.Blockers = append(tp.Blockers, fmt.Sprintf("shard %d has no reachable replica", shard))
			continue
		}
		defs, err := ch.Select[tableDef](ctx, n.client, Kind, "SELECT engine, engine_full FROM system.tables WHERE database = "+ch.Quote(db)+" AND name = "+ch.Quote(table))
		if err != nil {
			return nil, fmt.Errorf("%s: %w", n.Name(), err)
		}
		if len(defs) == 0 {
			tp.Blockers = append(tp.Blockers, fmt.Sprintf("%s.%s does not exist on shard %d (%s): copy the schema to it first", db, table, shard, n.Host))
			loads = append(loads, ShardLoad{Shard: shard, Weight: w[shard]})
			continue
		}
		if tp.Engine == "" {
			tp.Engine = defs[0].Engine
			tp.Replicated = strings.HasPrefix(tp.Engine, "Replicated")
		}
		parts, err := ch.Select[Part](ctx, n.client, Kind, "SELECT name, partition_id, partition, rows, bytes_on_disk AS bytes FROM system.parts WHERE active AND "+where+" ORDER BY name")
		if err != nil {
			return nil, fmt.Errorf("%s: %w", n.Name(), err)
		}
		loads = append(loads, ShardLoad{Shard: shard, Weight: w[shard], Parts: parts})
		if strings.HasPrefix(defs[0].Engine, "Replicated") {
			zk, err := ch.Select[struct {
				Path string `json:"zookeeper_path"`
			}](ctx, n.client, Kind, "SELECT zookeeper_path FROM system.replicas WHERE "+where)
			if err != nil {
				return nil, fmt.Errorf("%s: %w", n.Name(), err)
			}
			if len(zk) > 0 {
				tp.Paths[shard] = zk[0].Path
			}
		}
		for _, r := range cl.Replicas(shard) {
			if !r.OK() {
				tp.Warnings = append(tp.Warnings, fmt.Sprintf("%s cannot be reached: merges cannot be paused there while parts move", r.Name()))
			}
		}
	}
	if tp.Engine == "" {
		return nil, fmt.Errorf("%s.%s was not found on any shard", db, table)
	}
	if !strings.Contains(tp.Engine, "MergeTree") {
		return nil, fmt.Errorf("%s.%s is a %s table: only MergeTree tables hold parts", db, table, tp.Engine)
	}
	if !tp.Replicated {
		tp.Blockers = append(tp.Blockers, "only Replicated*MergeTree tables can be moved by clickview (a part is copied with FETCH PART, which needs Keeper); the plan shows what to move, but you would copy the rows yourself")
	}
	// Two shards on one Keeper path are the same data, not two shards.
	seen := map[string]int{}
	for _, shard := range cl.Shards() {
		p := tp.Paths[shard]
		if p == "" {
			continue
		}
		if other, ok := seen[p]; ok {
			tp.Blockers = append(tp.Blockers, fmt.Sprintf("shards %d and %d use the same Keeper path %s: they replicate each other, so the table is not sharded (check the {shard} macro)", other, shard, p))
		}
		seen[p] = shard
	}
	tp.Proposal = Plan(loads, o)
	tp.Warnings = append(tp.Warnings, engineWarnings(tp.Engine)...)
	tp.Warnings = append(tp.Warnings, distributedWarnings(ctx, cl, db, table)...)
	tp.Runbook = runbook(cl, tp)
	return tp, nil
}

func engineWarnings(engine string) []string {
	for _, e := range []string{"Replacing", "Collapsing", "Aggregating", "Summing", "Graphite", "Coalescing"} {
		if strings.Contains(engine, e) {
			return []string{fmt.Sprintf("%s merges only combine rows within one shard. If rows with the same sorting key end up on two shards, they stay separate (use FINAL or GROUP BY across shards).", engine)}
		}
	}
	return nil
}

// distributedWarnings finds Distributed tables over db.table and warns
// when their sharding key decides where a row lives.
func distributedWarnings(ctx context.Context, cl *Cluster, db, table string) []string {
	var n *Node
	for _, s := range cl.Shards() {
		if n = cl.First(s); n != nil {
			break
		}
	}
	if n == nil {
		return nil
	}
	rows, err := ch.Select[struct {
		Database   string `json:"database"`
		Name       string `json:"name"`
		EngineFull string `json:"engine_full"`
	}](ctx, n.client, Kind, "SELECT database, name, engine_full FROM system.tables WHERE engine = 'Distributed'")
	if err != nil {
		return []string{"could not check the Distributed tables: " + err.Error()}
	}
	var out []string
	for _, r := range rows {
		args := SplitArgs(strings.TrimSuffix(strings.TrimPrefix(strings.TrimSpace(r.EngineFull), "Distributed("), ")"))
		if len(args) < 3 {
			continue
		}
		tdb, ttbl := unquote(args[1]), unquote(args[2])
		if tdb == "currentDatabase()" || tdb == "" {
			tdb = r.Database
		}
		if tdb != db || ttbl != table || unquote(args[0]) != cl.Name {
			continue
		}
		key := ""
		if len(args) > 3 {
			key = strings.TrimSpace(args[3])
		}
		switch {
		case key == "" || strings.Contains(strings.ToLower(key), "rand()"):
			out = append(out, fmt.Sprintf("%s.%s writes here with a random sharding key: moving parts is safe for it.", r.Database, r.Name))
		default:
			out = append(out, fmt.Sprintf("%s.%s routes rows by the sharding key %s. Moved rows will no longer be on the shard that key points to: queries with optimize_skip_unused_shards may miss them, and new rows with the same key keep going to the old shard. Only move this table if nothing relies on where a key lives.", r.Database, r.Name, key))
		}
	}
	return out
}

func unquote(s string) string {
	s = strings.TrimSpace(s)
	if len(s) >= 2 && (s[0] == '\'' && s[len(s)-1] == '\'' || s[0] == '`' && s[len(s)-1] == '`') {
		return strings.ReplaceAll(s[1:len(s)-1], `\'`, `'`)
	}
	return s
}

// SplitArgs splits a function's argument list on top-level commas.
func SplitArgs(s string) []string {
	var out []string
	depth := 0
	var quote byte
	start := 0
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case quote != 0:
			if c == '\\' {
				i++
			} else if c == quote {
				quote = 0
			}
		case c == '\'' || c == '`' || c == '"':
			quote = c
		case c == '(' || c == '[':
			depth++
		case c == ')' || c == ']':
			depth--
		case c == ',' && depth == 0:
			out = append(out, strings.TrimSpace(s[start:i]))
			start = i + 1
		}
	}
	if strings.TrimSpace(s[start:]) != "" {
		out = append(out, strings.TrimSpace(s[start:]))
	}
	return out
}

// MoveSQL returns the three statements of a move: on the destination
// replica, FETCH then ATTACH; on the source replica, DROP.
func MoveSQL(db, table, part, fromPath string) (fetch, attach, drop string) {
	t := ch.Ident(db) + "." + ch.Ident(table)
	return "ALTER TABLE " + t + " FETCH PART " + ch.Quote(part) + " FROM " + ch.Quote(fromPath),
		"ALTER TABLE " + t + " ATTACH PART " + ch.Quote(part),
		"ALTER TABLE " + t + " DROP PART " + ch.Quote(part)
}

func runbook(cl *Cluster, tp *TablePlan) string {
	var b strings.Builder
	fmt.Fprintf(&b, "-- Rebalance %s.%s on cluster %s: %d part moves, generated by clickview %s\n", tp.Database, tp.Table, cl.Name, len(tp.Proposal.Moves), tp.CreatedAt.Format(time.RFC3339))
	b.WriteString("-- Run each statement on the node named above it. Pause merges on the source shards first:\n")
	t := ch.Ident(tp.Database) + "." + ch.Ident(tp.Table)
	src := map[int]bool{}
	for _, m := range tp.Proposal.Moves {
		src[m.From] = true
	}
	for _, s := range cl.Shards() {
		if src[s] {
			for _, r := range cl.Replicas(s) {
				fmt.Fprintf(&b, "-- on %s\nSYSTEM STOP MERGES %s;\n", r.Name(), t)
			}
		}
	}
	for i, m := range tp.Proposal.Moves {
		f, a, d := MoveSQL(tp.Database, tp.Table, m.Name, tp.Paths[m.From])
		dst, from := cl.First(m.To), cl.First(m.From)
		dn, fn := fmt.Sprintf("shard %d", m.To), fmt.Sprintf("shard %d", m.From)
		if dst != nil {
			dn = dst.Name()
		}
		if from != nil {
			fn = from.Name()
		}
		fmt.Fprintf(&b, "\n-- move %d/%d: part %s (%d rows), shard %d -> shard %d\n-- on %s\n%s;\n%s;\n-- on %s\n%s;\n",
			i+1, len(tp.Proposal.Moves), m.Name, m.Rows, m.From, m.To, dn, f, a, fn, d)
	}
	b.WriteString("\n-- Then start merges again:\n")
	for _, s := range cl.Shards() {
		if src[s] {
			for _, r := range cl.Replicas(s) {
				fmt.Fprintf(&b, "-- on %s\nSYSTEM START MERGES %s;\n", r.Name(), t)
			}
		}
	}
	return b.String()
}
