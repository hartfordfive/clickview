package queries

import "testing"

func TestBuildTree(t *testing.T) {
	list := []*Query{
		{Node: "n1", QueryID: "A", InitialQueryID: "A", IsInitial: true, Elapsed: 10, Kind: "Select"},
		{Node: "n1", QueryID: "a1", InitialQueryID: "A", Elapsed: 9},
		{Node: "n3", QueryID: "a2", InitialQueryID: "A", Elapsed: 9.5},
		{Node: "n2", QueryID: "B", InitialQueryID: "B", IsInitial: true, Elapsed: 1, Kind: "Insert"},
		{Node: "n4", QueryID: "c1", InitialQueryID: "C", Elapsed: 30}, // parent on an unseen node
	}
	roots := BuildTree(list)
	if len(roots) != 3 {
		t.Fatalf("want 3 roots, got %d", len(roots))
	}
	if roots[0].QueryID != "c1" || !roots[0].ParentMissing {
		t.Fatalf("orphan should sort first and be flagged: %+v", roots[0])
	}
	a := roots[1]
	if a.QueryID != "A" || a.Descendants != 2 || a.Children[0].QueryID != "a2" || a.Children[0].Depth != 1 {
		t.Fatalf("bad tree for A: %+v", a)
	}
	s := Summarize(list, roots)
	if s.Total != 5 || s.Roots != 3 || s.LongestID != "c1" || s.ByNode["n1"] != 2 {
		t.Fatalf("bad summary %+v", s)
	}
}

func TestSource(t *testing.T) {
	if got := Source("", "parts"); got != "system.parts" {
		t.Fatal(got)
	}
	if got := Source("prod's", "parts"); got != `clusterAllReplicas('prod\'s', system.parts)` {
		t.Fatal(got)
	}
}
