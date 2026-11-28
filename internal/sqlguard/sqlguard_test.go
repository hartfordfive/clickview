package sqlguard

import "testing"

func TestClassify(t *testing.T) {
	cases := map[string]Class{
		"SELECT 1":                                Read,
		"  select * from system.parts":            Read,
		"(SELECT 1) UNION ALL (SELECT 2)":         Read,
		"WITH x AS (SELECT 1) SELECT * FROM x":    Read,
		"-- hi\nSHOW TABLES":                      Read,
		"/* a */ DESCRIBE TABLE t":                Read,
		"EXPLAIN PIPELINE SELECT 1":               Read,
		"exists table t":                          Read,
		"SELECT 1;":                               Read,
		"SELECT 1;  -- trailing comment":          Read,
		"SELECT 'DROP TABLE x; DELETE'":           Read,
		"KILL QUERY WHERE query_id = 'x'":         Operator,
		"kill mutation where mutation_id='m'":     Operator,
		"SYSTEM FLUSH LOGS":                       Operator,
		"SYSTEM DROP MARK CACHE":                  Operator,
		"SYSTEM DROP UNCOMPRESSED CACHE":          Operator,
		"SYSTEM DROP QUERY CACHE":                 Operator,
		"SYSTEM SYNC REPLICA db.t":                Operator,
		"SYSTEM RESTART REPLICA db.t":             Operator,
		"SYSTEM START MERGES db.t":                Operator,
		"CHECK TABLE db.t":                        Operator,
		"SYSTEM DROP REPLICA 'r' FROM TABLE db.t": Write,
		"SYSTEM STOP MERGES":                      Write,
		"SYSTEM SHUTDOWN":                         Write,
		"OPTIMIZE TABLE t FINAL":                  Write,
		"INSERT INTO t SELECT 1":                  Write,
		"DROP TABLE t":                            Write,
		"ALTER TABLE t DELETE WHERE 1":            Write,
		"TRUNCATE TABLE t":                        Write,
		"GRANT ALL ON *.* TO x":                   Write,
		"/* SELECT */ DROP TABLE t":               Write,
		"`SELECT` FROM t":                         Write,
		"'SELECT'":                                Write,
	}
	for sql, want := range cases {
		got, _, err := Classify(sql)
		if err != nil {
			t.Errorf("%q: unexpected error %v", sql, err)
			continue
		}
		if got != want {
			t.Errorf("%q: got %v, want %v", sql, got, want)
		}
	}
}

func TestClassifyRejects(t *testing.T) {
	for _, sql := range []string{"", "  -- only a comment", "SELECT 1; DROP TABLE t", "SELECT 1;SELECT 2"} {
		if _, _, err := Classify(sql); err == nil {
			t.Errorf("%q: want an error", sql)
		}
	}
}
