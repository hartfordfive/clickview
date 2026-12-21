package rebalance

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"sync"

	"clickview/internal/ch"
)

// systemDBs are never copied.
var systemDBs = []string{"system", "INFORMATION_SCHEMA", "information_schema", "_temporary_and_external_tables"}

func notSystem(col string) string {
	q := make([]string, len(systemDBs))
	for i, d := range systemDBs {
		q[i] = ch.Quote(d)
	}
	return col + " NOT IN (" + strings.Join(q, ", ") + ")"
}

// Missing is one database or table that a node lacks, with the statement
// that creates it there.
type Missing struct {
	ID        string   `json:"id"`
	Shard     int      `json:"shard"`
	Replica   int      `json:"replica"`
	Host      string   `json:"host"`
	Kind      string   `json:"kind"` // database, table, dictionary, view, materialized view
	Database  string   `json:"database"`
	Name      string   `json:"name,omitempty"`
	Engine    string   `json:"engine"`
	Source    string   `json:"source"` // host the definition is copied from
	Statement string   `json:"statement"`
	Warnings  []string `json:"warnings,omitempty"`
	order     int
}

// SchemaReport compares the schema of every node.
type SchemaReport struct {
	Cluster string    `json:"cluster"`
	Nodes   []*Node   `json:"nodes"`
	Objects int       `json:"objects"` // databases + tables seen on any node
	Missing []Missing `json:"missing"`
	// Differ lists tables whose definition is not the same everywhere
	// (informational: clickview never alters existing tables).
	Differ   []string `json:"differ"`
	Warnings []string `json:"warnings"`
}

type dbRow struct {
	Name   string `json:"name"`
	Engine string `json:"engine"`
}

type tableRow struct {
	Database string `json:"database"`
	Name     string `json:"name"`
	Engine   string `json:"engine"`
	UUID     string `json:"uuid"`
	Create   string `json:"create_table_query"`
}

type nodeSchema struct {
	dbs    map[string]dbRow
	tables map[string]tableRow // "db\x00name"
	macros map[string]bool
	err    error
}

func loadSchema(ctx context.Context, n *Node) nodeSchema {
	s := nodeSchema{dbs: map[string]dbRow{}, tables: map[string]tableRow{}, macros: map[string]bool{}}
	dbs, err := ch.Select[dbRow](ctx, n.client, Kind, `SELECT name, engine FROM system.databases WHERE `+notSystem("name"))
	if err != nil {
		s.err = err
		return s
	}
	for _, d := range dbs {
		s.dbs[d.Name] = d
	}
	tables, err := ch.Select[tableRow](ctx, n.client, Kind, `SELECT database, name, engine, toString(uuid) AS uuid, create_table_query
FROM system.tables WHERE `+notSystem("database")+` AND NOT is_temporary AND name NOT LIKE '.inner%'`)
	if err != nil {
		s.err = err
		return s
	}
	for _, t := range tables {
		s.tables[t.Database+"\x00"+t.Name] = t
	}
	macros, _ := ch.Select[struct {
		Macro string `json:"macro"`
	}](ctx, n.client, Kind, `SELECT macro FROM system.macros`)
	for _, m := range macros {
		s.macros[m.Macro] = true
	}
	return s
}

// CheckSchema finds the databases and tables that exist on some nodes but
// not on others.
func CheckSchema(ctx context.Context, cl *Cluster) (*SchemaReport, error) {
	rep := &SchemaReport{Cluster: cl.Name, Nodes: cl.Nodes, Missing: []Missing{}, Differ: []string{}, Warnings: cl.NodeErrors()}
	schemas := make([]nodeSchema, len(cl.Nodes))
	var wg sync.WaitGroup
	for i, n := range cl.Nodes {
		if !n.OK() {
			continue
		}
		wg.Add(1)
		go func() { defer wg.Done(); schemas[i] = loadSchema(ctx, n) }()
	}
	wg.Wait()
	var usable []int
	for i, n := range cl.Nodes {
		if !n.OK() {
			continue
		}
		if schemas[i].err != nil {
			rep.Warnings = append(rep.Warnings, n.Name()+": "+schemas[i].err.Error())
			continue
		}
		usable = append(usable, i)
	}
	if len(usable) == 0 {
		return rep, fmt.Errorf("no node could be read: %s", strings.Join(rep.Warnings, "; "))
	}

	// Every database and table, and which usable node has it.
	dbHave := map[string][]int{}
	tblHave := map[string][]int{}
	for _, i := range usable {
		for name := range schemas[i].dbs {
			dbHave[name] = append(dbHave[name], i)
		}
		for key := range schemas[i].tables {
			tblHave[key] = append(tblHave[key], i)
		}
	}
	rep.Objects = len(dbHave) + len(tblHave)

	// pick the node to copy from: one of the same shard when there is
	// one (a new replica must match its shard-mates), else the first.
	pick := func(have []int, target *Node) int {
		for _, i := range have {
			if cl.Nodes[i].Shard == target.Shard {
				return i
			}
		}
		return have[0]
	}

	dbCreate := map[string]string{} // source host + db -> statement
	for _, ti := range usable {
		target := cl.Nodes[ti]
		ts := schemas[ti]
		for name, have := range dbHave {
			if _, ok := ts.dbs[name]; ok {
				continue
			}
			si := pick(have, target)
			src := cl.Nodes[si]
			key := src.Host + "\x00" + name
			stmt, ok := dbCreate[key]
			if !ok {
				var err error
				stmt, err = showCreateDatabase(ctx, src, name)
				if err != nil {
					rep.Warnings = append(rep.Warnings, fmt.Sprintf("database %s: cannot read its definition on %s: %v", name, src.Name(), err))
					continue
				}
				dbCreate[key] = stmt
			}
			m := Missing{Shard: target.Shard, Replica: target.Replica, Host: target.Host, Kind: "database", Database: name,
				Engine: schemas[si].dbs[name].Engine, Source: src.Host, Statement: stmt}
			if m.Engine == "Replicated" {
				m.Warnings = append(m.Warnings, "Replicated database: ClickHouse creates its tables on the new node by itself.")
			}
			rep.Missing = append(rep.Missing, m)
		}
		for key, have := range tblHave {
			if _, ok := ts.tables[key]; ok {
				continue
			}
			si := pick(have, target)
			src := cl.Nodes[si]
			t := schemas[si].tables[key]
			if schemas[si].dbs[t.Database].Engine == "Replicated" {
				continue // the Replicated database engine copies its own tables
			}
			stmt, err := IfNotExists(t.Create, t.UUID)
			if err != nil {
				rep.Warnings = append(rep.Warnings, fmt.Sprintf("%s.%s: %v", t.Database, t.Name, err))
				continue
			}
			m := Missing{Shard: target.Shard, Replica: target.Replica, Host: target.Host, Kind: kindOf(t.Engine), Database: t.Database, Name: t.Name,
				Engine: t.Engine, Source: src.Host, Statement: stmt, order: orderOf(t.Engine)}
			for _, mac := range macrosIn(stmt) {
				if !ts.macros[mac] {
					m.Warnings = append(m.Warnings, fmt.Sprintf("uses the {%s} macro, which %s does not define in <macros>", mac, target.Host))
				}
			}
			if t.Engine == "MaterializedView" && !reTo.MatchString(stmt) && strings.Contains(stmt, "Replicated") {
				m.Warnings = append(m.Warnings, "materialized view without TO: its replicated inner table gets a new id on this node; prefer a view with TO <table>")
			}
			rep.Missing = append(rep.Missing, m)
		}
	}
	// Definitions that differ between nodes holding the same table.
	for key, have := range tblHave {
		seen := map[string]bool{}
		for _, i := range have {
			seen[normalise(schemas[i].tables[key].Create)] = true
		}
		if len(seen) > 1 {
			rep.Differ = append(rep.Differ, strings.Replace(key, "\x00", ".", 1))
		}
	}
	sort.Strings(rep.Differ)
	sort.Slice(rep.Missing, func(i, j int) bool {
		a, b := rep.Missing[i], rep.Missing[j]
		if a.Shard != b.Shard || a.Replica != b.Replica {
			return a.Shard < b.Shard || a.Shard == b.Shard && a.Replica < b.Replica
		}
		if a.order != b.order {
			return a.order < b.order
		}
		if a.Database != b.Database {
			return a.Database < b.Database
		}
		return a.Name < b.Name
	})
	for i := range rep.Missing {
		rep.Missing[i].ID = missingID(rep.Missing[i])
	}
	return rep, nil
}

func missingID(m Missing) string {
	h := sha256.Sum256([]byte(fmt.Sprintf("%d\x00%d\x00%s\x00%s\x00%s", m.Shard, m.Replica, m.Database, m.Name, m.Statement)))
	return hex.EncodeToString(h[:8])
}

func showCreateDatabase(ctx context.Context, n *Node, db string) (string, error) {
	rows, err := ch.Select[struct {
		Stmt string `json:"statement"`
	}](ctx, n.client, Kind, "SHOW CREATE DATABASE "+ch.Ident(db))
	if err != nil {
		return "", err
	}
	if len(rows) == 0 {
		return "", fmt.Errorf("empty answer")
	}
	return IfNotExists(rows[0].Stmt, "")
}

// kindOf names what an engine creates.
func kindOf(engine string) string {
	switch engine {
	case "View":
		return "view"
	case "MaterializedView":
		return "materialized view"
	case "Dictionary":
		return "dictionary"
	}
	return "table"
}

// orderOf sorts statements so that what a statement needs exists first:
// databases, storage tables, dictionaries (may read tables), Distributed
// tables (point at local ones), views, then materialized views (TO tables).
func orderOf(engine string) int {
	switch {
	case engine == "Dictionary":
		return 2
	case engine == "Distributed" || engine == "Merge" || engine == "Buffer":
		return 3
	case engine == "View" || engine == "LiveView" || engine == "WindowView":
		return 4
	case engine == "MaterializedView":
		return 5
	}
	return 1
}

var (
	reCreate = regexp.MustCompile(`(?is)^\s*CREATE\s+(OR\s+REPLACE\s+)?(TABLE|VIEW|MATERIALIZED\s+VIEW|LIVE\s+VIEW|WINDOW\s+VIEW|DICTIONARY|DATABASE)\s+(IF\s+NOT\s+EXISTS\s+)?`)
	reMacro  = regexp.MustCompile(`\{([A-Za-z_][A-Za-z0-9_]*)\}`)
	reTo     = regexp.MustCompile(`(?is)^\s*CREATE\s+MATERIALIZED\s+VIEW\s+\S+\s+(UUID\s+'[^']*'\s+)?TO\s`)
	reSpaces = regexp.MustCompile(`\s+`)
)

// builtinMacros are expanded by ClickHouse itself, not from <macros>.
var builtinMacros = map[string]bool{"database": true, "table": true, "uuid": true}

func macrosIn(stmt string) []string {
	var out []string
	seen := map[string]bool{}
	for _, m := range reMacro.FindAllStringSubmatch(stmt, -1) {
		if !builtinMacros[m[1]] && !seen[m[1]] {
			seen[m[1]] = true
			out = append(out, m[1])
		}
	}
	return out
}

func normalise(s string) string { return reSpaces.ReplaceAllString(strings.TrimSpace(s), " ") }

// IfNotExists turns "CREATE TABLE db.t (…)" into "CREATE TABLE IF NOT
// EXISTS db.t (…)". When the definition uses the {uuid} macro (as in
// ReplicatedMergeTree('/clickhouse/tables/{uuid}/{shard}', '{replica}')),
// the table's UUID is kept too, so that the new node's table uses the same
// Keeper path as its shard-mates.
func IfNotExists(create, uuid string) (string, error) {
	m := reCreate.FindStringSubmatchIndex(create)
	if m == nil {
		return "", fmt.Errorf("not a CREATE statement: %.60q", create)
	}
	kind := reSpaces.ReplaceAllString(strings.ToUpper(create[m[4]:m[5]]), " ")
	rest := create[m[1]:]
	name, after, err := splitName(rest)
	if err != nil {
		return "", err
	}
	out := "CREATE " + kind + " IF NOT EXISTS " + name
	if uuid != "" && uuid != "00000000-0000-0000-0000-000000000000" && strings.Contains(create, "{uuid}") &&
		kind != "DATABASE" && !strings.HasPrefix(strings.ToUpper(strings.TrimSpace(after)), "UUID ") {
		out += " UUID " + ch.Quote(uuid)
	}
	return out + after, nil
}

// splitName reads a possibly qualified, possibly back-quoted name at the
// start of s: "db.t (", "`my db`.`t` (".
func splitName(s string) (name, rest string, err error) {
	i := 0
	part := func() error {
		if i < len(s) && (s[i] == '`' || s[i] == '"') {
			q := s[i]
			i++
			for i < len(s) {
				if s[i] == '\\' {
					i += 2
					continue
				}
				if s[i] == q {
					i++
					return nil
				}
				i++
			}
			return fmt.Errorf("unterminated quoted name")
		}
		start := i
		for i < len(s) && (s[i] == '_' || s[i] >= '0' && s[i] <= '9' || s[i] >= 'a' && s[i] <= 'z' || s[i] >= 'A' && s[i] <= 'Z' || s[i] >= 0x80) {
			i++
		}
		if i == start {
			return fmt.Errorf("no name after CREATE")
		}
		return nil
	}
	if err := part(); err != nil {
		return "", "", err
	}
	if i < len(s) && s[i] == '.' {
		i++
		if err := part(); err != nil {
			return "", "", err
		}
	}
	return s[:i], s[i:], nil
}

// ApplyResult is the outcome of one statement.
type ApplyResult struct {
	ID    string `json:"id"`
	OK    bool   `json:"ok"`
	Error string `json:"error,omitempty"`
}

// ApplySchema runs the chosen statements of a fresh report, node by node
// and in order (databases, then tables, …). It stops at a node's first
// error, since later statements may depend on it, and moves on to the
// next node.
func ApplySchema(ctx context.Context, cl *Cluster, rep *SchemaReport, ids map[string]bool) []ApplyResult {
	byHost := map[string]*Node{}
	for _, n := range cl.Nodes {
		byHost[fmt.Sprintf("%d/%d", n.Shard, n.Replica)] = n
	}
	var out []ApplyResult
	failed := map[string]bool{}
	for _, m := range rep.Missing {
		if !ids[m.ID] {
			continue
		}
		key := fmt.Sprintf("%d/%d", m.Shard, m.Replica)
		n := byHost[key]
		switch {
		case failed[key]:
			out = append(out, ApplyResult{ID: m.ID, Error: "skipped: an earlier statement failed on this node"})
			continue
		case n == nil || !n.OK():
			out = append(out, ApplyResult{ID: m.ID, Error: "node not reachable"})
			continue
		}
		if _, err := ch.Exec[map[string]any](ctx, n.client, Kind, m.Statement); err != nil {
			failed[key] = true
			out = append(out, ApplyResult{ID: m.ID, Error: err.Error()})
			continue
		}
		out = append(out, ApplyResult{ID: m.ID, OK: true})
	}
	return out
}
