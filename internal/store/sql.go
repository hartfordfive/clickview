package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	_ "github.com/jackc/pgx/v5/stdlib" // driver "pgx"
	_ "modernc.org/sqlite"             // driver "sqlite", pure Go (no cgo)
)

// SQL keeps everything in two tables of a SQLite or PostgreSQL database:
//
//	clickview_records (collection, id, seq, doc, updated)  one row per record
//	clickview_audit   (id, ts, doc)                         one row per event
//
// doc is the record or event as JSON text; ts is microseconds since 1970 (UTC).
type SQL struct {
	db   *sql.DB
	kind string
}

const opTimeout = 15 * time.Second

// OpenSQLite opens (and creates) the database file at path.
func OpenSQLite(path string) (*SQL, error) {
	if path == "" {
		return nil, fmt.Errorf("storage: sqlite needs a path")
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, fmt.Errorf("storage: %w", err)
	}
	// WAL lets readers work while a write happens; busy_timeout waits for
	// a lock instead of failing at once.
	dsn := "file:" + path + "?_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)&_pragma=synchronous(NORMAL)"
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("storage: sqlite: %w", err)
	}
	db.SetMaxOpenConns(1) // SQLite has one writer; one connection avoids "database is locked"
	s := &SQL{db: db, kind: "sqlite"}
	if err := s.migrate(`
CREATE TABLE IF NOT EXISTS clickview_records (
	collection TEXT NOT NULL,
	id         TEXT NOT NULL,
	seq        INTEGER NOT NULL,
	doc        TEXT NOT NULL,
	updated    INTEGER NOT NULL,
	PRIMARY KEY (collection, id)
);
CREATE TABLE IF NOT EXISTS clickview_audit (
	id  INTEGER PRIMARY KEY AUTOINCREMENT,
	ts  INTEGER NOT NULL,
	doc TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS clickview_audit_ts ON clickview_audit (ts);`); err != nil {
		db.Close()
		return nil, err
	}
	os.Chmod(path, 0o600)
	return s, nil
}

// OpenPostgres connects with a libpq URL or key=value DSN, e.g.
// postgres://clickview:secret@db:5432/clickview?sslmode=require
func OpenPostgres(dsn string) (*SQL, error) {
	if dsn == "" {
		return nil, fmt.Errorf("storage: postgres needs a dsn")
	}
	db, err := sql.Open("pgx", dsn)
	if err != nil {
		return nil, fmt.Errorf("storage: postgres: %w", err)
	}
	db.SetMaxOpenConns(8)
	db.SetConnMaxIdleTime(5 * time.Minute)
	s := &SQL{db: db, kind: "postgres"}
	if err := s.migrate(`
CREATE TABLE IF NOT EXISTS clickview_records (
	collection TEXT NOT NULL,
	id         TEXT NOT NULL,
	seq        BIGINT NOT NULL,
	doc        TEXT NOT NULL,
	updated    BIGINT NOT NULL,
	PRIMARY KEY (collection, id)
);
CREATE TABLE IF NOT EXISTS clickview_audit (
	id  BIGSERIAL PRIMARY KEY,
	ts  BIGINT NOT NULL,
	doc TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS clickview_audit_ts ON clickview_audit (ts);`); err != nil {
		db.Close()
		return nil, err
	}
	return s, nil
}

func (s *SQL) migrate(ddl string) error {
	ctx, cancel := context.WithTimeout(context.Background(), opTimeout)
	defer cancel()
	if err := s.db.PingContext(ctx); err != nil {
		return fmt.Errorf("storage: %s: %w", s.kind, err)
	}
	for _, stmt := range strings.Split(ddl, ";") {
		if strings.TrimSpace(stmt) == "" {
			continue
		}
		if _, err := s.db.ExecContext(ctx, stmt); err != nil {
			return fmt.Errorf("storage: %s: create tables: %w", s.kind, err)
		}
	}
	return nil
}

// q turns ? placeholders into $1, $2… for PostgreSQL.
func (s *SQL) q(query string) string {
	if s.kind != "postgres" {
		return query
	}
	var b strings.Builder
	n := 0
	for _, r := range query {
		if r == '?' {
			n++
			b.WriteString("$" + strconv.Itoa(n))
			continue
		}
		b.WriteRune(r)
	}
	return b.String()
}

func (s *SQL) Kind() string { return s.kind }

func (s *SQL) Load(collection string) ([]json.RawMessage, error) {
	ctx, cancel := context.WithTimeout(context.Background(), opTimeout)
	defer cancel()
	rows, err := s.db.QueryContext(ctx, s.q(`SELECT doc FROM clickview_records WHERE collection = ? ORDER BY seq, id`), collection)
	if err != nil {
		return nil, fmt.Errorf("storage: load %s: %w", collection, err)
	}
	defer rows.Close()
	var out []json.RawMessage
	for rows.Next() {
		var doc string
		if err := rows.Scan(&doc); err != nil {
			return nil, err
		}
		out = append(out, json.RawMessage(doc))
	}
	return out, rows.Err()
}

func (s *SQL) Put(collection, id string, doc json.RawMessage, _ func() ([]json.RawMessage, error)) error {
	ctx, cancel := context.WithTimeout(context.Background(), opTimeout)
	defer cancel()
	now := time.Now()
	// seq keeps the insertion order and does not change on update.
	_, err := s.db.ExecContext(ctx, s.q(`INSERT INTO clickview_records (collection, id, seq, doc, updated) VALUES (?, ?, ?, ?, ?)
ON CONFLICT (collection, id) DO UPDATE SET doc = excluded.doc, updated = excluded.updated`),
		collection, id, now.UnixNano(), string(doc), now.UnixMicro())
	if err != nil {
		return fmt.Errorf("storage: save %s/%s: %w", collection, id, err)
	}
	return nil
}

func (s *SQL) Delete(collection, id string, _ func() ([]json.RawMessage, error)) error {
	ctx, cancel := context.WithTimeout(context.Background(), opTimeout)
	defer cancel()
	if _, err := s.db.ExecContext(ctx, s.q(`DELETE FROM clickview_records WHERE collection = ? AND id = ?`), collection, id); err != nil {
		return fmt.Errorf("storage: delete %s/%s: %w", collection, id, err)
	}
	return nil
}

func (s *SQL) AppendEvent(t time.Time, doc json.RawMessage) error {
	ctx, cancel := context.WithTimeout(context.Background(), opTimeout)
	defer cancel()
	_, err := s.db.ExecContext(ctx, s.q(`INSERT INTO clickview_audit (ts, doc) VALUES (?, ?)`), t.UnixMicro(), string(doc))
	return err
}

func (s *SQL) Events(from, to time.Time, fn func(json.RawMessage) bool) error {
	where, args := []string{}, []any{}
	if !from.IsZero() {
		where, args = append(where, "ts >= ?"), append(args, from.UnixMicro())
	}
	if !to.IsZero() {
		where, args = append(where, "ts <= ?"), append(args, to.UnixMicro())
	}
	q := `SELECT doc FROM clickview_audit`
	if len(where) > 0 {
		q += " WHERE " + strings.Join(where, " AND ")
	}
	q += " ORDER BY ts DESC, id DESC"
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	rows, err := s.db.QueryContext(ctx, s.q(q), args...)
	if err != nil {
		return fmt.Errorf("storage: audit: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var doc string
		if err := rows.Scan(&doc); err != nil {
			return err
		}
		if !fn(json.RawMessage(doc)) {
			return nil
		}
	}
	return rows.Err()
}

func (s *SQL) PruneEvents(before time.Time) error {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	_, err := s.db.ExecContext(ctx, s.q(`DELETE FROM clickview_audit WHERE ts < ?`), before.UnixMicro())
	return err
}

func (s *SQL) Close() error { return s.db.Close() }
