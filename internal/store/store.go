// Package store keeps what clickview saves between restarts: alert rules
// and their state, saved views, dashboards, report schedules, each user's
// preferences, and the audit log.
//
// There are three backends that share one interface, chosen by the storage: block of the
// config:
//
//   - file (default): JSON files and one JSON-lines audit file per day in a
//     directory, ./clickview-data unless set.
//   - sqlite: one SQLite database file. No server to run, and safe to back
//     up while clickview runs.
//   - postgres: a PostgreSQL database, when a managed database that is
//     already backed up and monitored is the better home.
//
// Each clickview loads the collections at startup and keeps them in
// memory, so two clickviews must not share one database.
//
// The SQL backends create their two tables (clickview_records and
// clickview_audit) on first start.
package store

import (
	"encoding/json"
	"fmt"
	"time"

	"clickview/internal/config"
)

// Backend saves collections of JSON documents and the audit log.
//
// A collection is small (tens to hundreds of records): callers load it once
// at startup, keep it in memory and write each change through.
type Backend interface {
	// Kind is file, sqlite or postgres.
	Kind() string
	// Load returns every document of the collection, oldest first.
	Load(collection string) ([]json.RawMessage, error)
	// Put adds or replaces the document with this id. all returns the whole
	// collection after the change, for backends that rewrite it at once.
	Put(collection, id string, doc json.RawMessage, all func() ([]json.RawMessage, error)) error
	// Delete removes the document with this id (all: as for Put).
	Delete(collection, id string, all func() ([]json.RawMessage, error)) error

	// AppendEvent adds one audit event (JSON) that happened at t.
	AppendEvent(t time.Time, doc json.RawMessage) error
	// Events calls fn with the audit events between from and to (zero:
	// no bound), newest first, until fn returns false.
	Events(from, to time.Time, fn func(doc json.RawMessage) bool) error
	// PruneEvents deletes audit events older than before.
	PruneEvents(before time.Time) error

	Close() error
}

// Open opens the backend that the storage: block names.
func Open(cfg config.StorageConfig) (Backend, error) {
	switch cfg.Type {
	case "", config.StorageFile:
		return OpenFile(cfg.Dir)
	case config.StorageSQLite:
		return OpenSQLite(cfg.Path)
	case config.StoragePostgres:
		return OpenPostgres(cfg.DSN)
	}
	return nil, fmt.Errorf("storage: unknown type %q (file, sqlite or postgres)", cfg.Type)
}
