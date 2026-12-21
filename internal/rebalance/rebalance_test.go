package rebalance

import (
	"fmt"
	"reflect"
	"strings"
	"testing"
)

func parts(prefix string, sizes ...int64) []Part {
	var out []Part
	for i, s := range sizes {
		out = append(out, Part{Name: fmt.Sprintf("%s_%d_%d_0", prefix, i, i), PartitionID: "all", Rows: s * 10, Bytes: s})
	}
	return out
}

func TestPlanNewEmptyShard(t *testing.T) {
	// Two full shards and a new, empty one.
	loads := []ShardLoad{
		{Shard: 1, Parts: parts("a", 100, 100, 100, 100, 100, 100)},
		{Shard: 2, Parts: parts("b", 100, 100, 100, 100, 100, 100)},
		{Shard: 3},
	}
	p := Plan(loads, Options{})
	if p.Balanced {
		t.Fatal("should not be balanced")
	}
	if len(p.Moves) != 4 {
		t.Fatalf("want 4 moves, got %d: %+v", len(p.Moves), p.Moves)
	}
	for _, s := range p.Shards {
		if s.AfterBytes != 400 {
			t.Errorf("shard %d: after %d, want 400", s.Shard, s.AfterBytes)
		}
		if s.Target != 400 {
			t.Errorf("shard %d: target %d, want 400", s.Shard, s.Target)
		}
	}
	for _, m := range p.Moves {
		if m.To != 3 {
			t.Errorf("move %+v should go to shard 3", m)
		}
	}
	if p.AfterPct != 0 || p.SpreadPct != 100 {
		t.Errorf("spread %v -> %v", p.SpreadPct, p.AfterPct)
	}
}

func TestPlanAlreadyBalanced(t *testing.T) {
	p := Plan([]ShardLoad{{Shard: 1, Parts: parts("a", 100, 95)}, {Shard: 2, Parts: parts("b", 100, 100)}}, Options{})
	if !p.Balanced || len(p.Moves) != 0 {
		t.Fatalf("want balanced with no moves, got %+v", p)
	}
}

func TestPlanWeights(t *testing.T) {
	// Shard 2 has weight 3: it should hold three quarters.
	p := Plan([]ShardLoad{{Shard: 1, Weight: 1, Parts: parts("a", 10, 10, 10, 10, 10, 10, 10, 10)}, {Shard: 2, Weight: 3}}, Options{})
	got := map[int]int64{}
	for _, s := range p.Shards {
		got[s.Shard] = s.AfterBytes
	}
	if got[1] != 20 || got[2] != 60 {
		t.Fatalf("after: %v", got)
	}
}

func TestPlanBigPartsStop(t *testing.T) {
	// One huge part cannot be split: moving it would overshoot.
	p := Plan([]ShardLoad{{Shard: 1, Parts: parts("a", 1000)}, {Shard: 2}}, Options{})
	if len(p.Moves) != 0 || p.StopReason == "" {
		t.Fatalf("want no moves and a reason, got %+v", p)
	}
	// MaxPartBytes keeps parts out of the plan.
	p = Plan([]ShardLoad{{Shard: 1, Parts: parts("a", 50, 50, 500)}, {Shard: 2}}, Options{MaxPartBytes: 100})
	for _, m := range p.Moves {
		if m.Bytes > 100 {
			t.Fatalf("moved a part over the limit: %+v", m)
		}
	}
}

func TestPlanMaxMoves(t *testing.T) {
	p := Plan([]ShardLoad{{Shard: 1, Parts: parts("a", 1, 1, 1, 1, 1, 1, 1, 1, 1, 1)}, {Shard: 2}}, Options{MaxMoves: 2})
	if len(p.Moves) != 2 || p.StopReason == "" {
		t.Fatalf("want 2 moves and a stop reason, got %d %q", len(p.Moves), p.StopReason)
	}
}

func TestPlanEachPartOnce(t *testing.T) {
	loads := []ShardLoad{
		{Shard: 1, Parts: parts("a", 300, 120, 80, 60, 40, 20, 10)},
		{Shard: 2, Parts: parts("b", 30, 20)},
		{Shard: 3, Parts: parts("c", 200, 100)},
		{Shard: 4},
	}
	p := Plan(loads, Options{TolerancePct: 5})
	seen := map[string]bool{}
	for _, m := range p.Moves {
		if seen[m.Name] {
			t.Fatalf("part %s moved twice", m.Name)
		}
		seen[m.Name] = true
		if m.From == m.To {
			t.Fatalf("move to itself: %+v", m)
		}
	}
	if p.AfterPct >= p.SpreadPct {
		t.Fatalf("plan did not improve: %v -> %v", p.SpreadPct, p.AfterPct)
	}
	var before, after int64
	for _, s := range p.Shards {
		before += s.Bytes
		after += s.AfterBytes
	}
	if before != after {
		t.Fatalf("bytes not conserved: %d -> %d", before, after)
	}
}

func TestIfNotExists(t *testing.T) {
	cases := []struct{ in, uuid, want string }{
		{"CREATE TABLE db.t (`a` UInt8) ENGINE = MergeTree ORDER BY a", "", "CREATE TABLE IF NOT EXISTS db.t (`a` UInt8) ENGINE = MergeTree ORDER BY a"},
		{"CREATE TABLE `my db`.`t-1` (a UInt8) ENGINE = Memory", "", "CREATE TABLE IF NOT EXISTS `my db`.`t-1` (a UInt8) ENGINE = Memory"},
		{"CREATE MATERIALIZED VIEW db.mv TO db.t (`a` UInt8) AS SELECT 1 AS a", "", "CREATE MATERIALIZED VIEW IF NOT EXISTS db.mv TO db.t (`a` UInt8) AS SELECT 1 AS a"},
		{"CREATE DATABASE db\nENGINE = Atomic", "", "CREATE DATABASE IF NOT EXISTS db\nENGINE = Atomic"},
		{"CREATE DICTIONARY db.d (`k` UInt64) PRIMARY KEY k SOURCE(NULL()) LAYOUT(FLAT()) LIFETIME(0)", "", "CREATE DICTIONARY IF NOT EXISTS db.d (`k` UInt64) PRIMARY KEY k SOURCE(NULL()) LAYOUT(FLAT()) LIFETIME(0)"},
		// {uuid} in the Keeper path: keep the UUID so the path matches.
		{"CREATE TABLE db.t (`a` UInt8) ENGINE = ReplicatedMergeTree('/clickhouse/tables/{uuid}/{shard}', '{replica}') ORDER BY a", "6f1e9a4c-0000-4000-8000-000000000001",
			"CREATE TABLE IF NOT EXISTS db.t UUID '6f1e9a4c-0000-4000-8000-000000000001' (`a` UInt8) ENGINE = ReplicatedMergeTree('/clickhouse/tables/{uuid}/{shard}', '{replica}') ORDER BY a"},
		// No {uuid}: no UUID clause.
		{"CREATE TABLE db.t (`a` UInt8) ENGINE = ReplicatedMergeTree('/clickhouse/tables/{shard}/db/t', '{replica}') ORDER BY a", "6f1e9a4c-0000-4000-8000-000000000001",
			"CREATE TABLE IF NOT EXISTS db.t (`a` UInt8) ENGINE = ReplicatedMergeTree('/clickhouse/tables/{shard}/db/t', '{replica}') ORDER BY a"},
		{"CREATE TABLE IF NOT EXISTS db.t (a UInt8) ENGINE = Memory", "", "CREATE TABLE IF NOT EXISTS db.t (a UInt8) ENGINE = Memory"},
	}
	for _, c := range cases {
		got, err := IfNotExists(c.in, c.uuid)
		if err != nil || got != c.want {
			t.Errorf("IfNotExists(%q)\n got %q, %v\nwant %q", c.in, got, err, c.want)
		}
	}
	if _, err := IfNotExists("ALTER TABLE x", ""); err == nil {
		t.Error("want an error for a non-CREATE statement")
	}
}

func TestMacros(t *testing.T) {
	got := macrosIn("ReplicatedMergeTree('/ch/{cluster}/{shard}/{database}/{table}/{uuid}', '{replica}')")
	if !reflect.DeepEqual(got, []string{"cluster", "shard", "replica"}) {
		t.Fatal(got)
	}
}

func TestSplitArgs(t *testing.T) {
	got := SplitArgs("'lab', 'default', 'events_local', cityHash64(user_id, 'a,b'), 'policy'")
	want := []string{"'lab'", "'default'", "'events_local'", "cityHash64(user_id, 'a,b')", "'policy'"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("%q", got)
	}
}

func TestMoveSQL(t *testing.T) {
	f, a, d := MoveSQL("db", "t", "all_1_1_0", "/clickhouse/tables/01/db/t")
	want := []string{
		"ALTER TABLE `db`.`t` FETCH PART 'all_1_1_0' FROM '/clickhouse/tables/01/db/t'",
		"ALTER TABLE `db`.`t` ATTACH PART 'all_1_1_0'",
		"ALTER TABLE `db`.`t` DROP PART 'all_1_1_0'",
	}
	if got := []string{f, a, d}; !reflect.DeepEqual(got, want) {
		t.Fatalf("%q", got)
	}
}

func TestOrder(t *testing.T) {
	engines := []string{"MaterializedView", "Distributed", "ReplicatedMergeTree", "View", "Dictionary"}
	var got []string
	for o := 0; o <= 5; o++ {
		for _, e := range engines {
			if orderOf(e) == o {
				got = append(got, e)
			}
		}
	}
	if strings.Join(got, ",") != "ReplicatedMergeTree,Dictionary,Distributed,View,MaterializedView" {
		t.Fatal(got)
	}
}
