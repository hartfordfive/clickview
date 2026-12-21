package store

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// backends returns every backend to test: file and SQLite always, and
// PostgreSQL when CLICKVIEW_TEST_POSTGRES_DSN names a database to use
// (its clickview_* tables are emptied first).
func backends(t *testing.T) map[string]Backend {
	t.Helper()
	out := map[string]Backend{}
	f, err := OpenFile(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	out["file"] = f
	s, err := OpenSQLite(filepath.Join(t.TempDir(), "sub", "clickview.db"))
	if err != nil {
		t.Fatal(err)
	}
	out["sqlite"] = s
	if dsn := os.Getenv("CLICKVIEW_TEST_POSTGRES_DSN"); dsn != "" {
		p, err := OpenPostgres(dsn)
		if err != nil {
			t.Fatal(err)
		}
		for _, tb := range []string{"clickview_records", "clickview_audit"} {
			if _, err := p.db.Exec("DELETE FROM " + tb); err != nil {
				t.Fatal(err)
			}
		}
		out["postgres"] = p
	}
	t.Cleanup(func() {
		for _, b := range out {
			b.Close()
		}
	})
	return out
}

type rec struct {
	ID string `json:"id"`
	N  int    `json:"n"`
}

func TestCollections(t *testing.T) {
	for name, be := range backends(t) {
		t.Run(name, func(t *testing.T) {
			var items []rec
			all := func() ([]json.RawMessage, error) {
				var out []json.RawMessage
				for _, r := range items {
					b, _ := json.Marshal(r)
					out = append(out, b)
				}
				return out, nil
			}
			put := func(r rec) {
				replaced := false
				for i := range items {
					if items[i].ID == r.ID {
						items[i], replaced = r, true
					}
				}
				if !replaced {
					items = append(items, r)
				}
				b, _ := json.Marshal(r)
				if err := be.Put("things", r.ID, b, all); err != nil {
					t.Fatal(err)
				}
			}
			put(rec{"b", 1})
			put(rec{"a", 2})
			put(rec{"c", 3})
			put(rec{"b", 10}) // update keeps its place
			items = items[1:]
			if err := be.Delete("things", "b", all); err != nil {
				t.Fatal(err)
			}
			docs, err := be.Load("things")
			if err != nil {
				t.Fatal(err)
			}
			var got []rec
			for _, d := range docs {
				var r rec
				json.Unmarshal(d, &r)
				got = append(got, r)
			}
			if len(got) != 2 || got[0] != (rec{"a", 2}) || got[1] != (rec{"c", 3}) {
				t.Fatalf("got %+v", got)
			}
			if docs, _ := be.Load("nothing"); len(docs) != 0 {
				t.Fatalf("unknown collection: %s", docs)
			}
		})
	}
}

func TestEvents(t *testing.T) {
	for name, be := range backends(t) {
		t.Run(name, func(t *testing.T) {
			d0 := time.Date(2026, 11, 1, 9, 0, 0, 0, time.UTC)
			for i, d := range []time.Time{d0, d0.Add(time.Hour), d0.AddDate(0, 0, 3), d0.AddDate(0, 0, 10)} {
				if err := be.AppendEvent(d, json.RawMessage(`{"n":`+string(rune('0'+i))+`}`)); err != nil {
					t.Fatal(err)
				}
			}
			read := func(from, to time.Time, limit int) string {
				out := ""
				be.Events(from, to, func(doc json.RawMessage) bool {
					var v struct{ N int }
					json.Unmarshal(doc, &v)
					out += string(rune('0' + v.N))
					return len(out) < limit
				})
				return out
			}
			if got := read(time.Time{}, time.Time{}, 99); got != "3210" {
				t.Fatalf("newest first: %s", got)
			}
			if got := read(time.Time{}, time.Time{}, 2); got != "32" {
				t.Fatalf("stop early: %s", got)
			}
			if got := read(d0.AddDate(0, 0, 1), d0.AddDate(0, 0, 5), 99); got != "2" {
				t.Fatalf("range: %s", got)
			}
			if err := be.PruneEvents(d0.AddDate(0, 0, 2)); err != nil {
				t.Fatal(err)
			}
			if got := read(time.Time{}, time.Time{}, 99); got != "32" {
				t.Fatalf("after prune: %s", got)
			}
		})
	}
}
