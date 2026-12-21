package tenant

import (
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"time"

	"clickview/internal/store"
)

// Event is one line of the audit log.
type Event struct {
	Time    time.Time `json:"time"`
	User    string    `json:"user"`
	Role    string    `json:"role,omitempty"`
	Remote  string    `json:"remote,omitempty"`
	Cluster string    `json:"cluster,omitempty"`
	// Action says what was done, as <area>.<verb>: sql.write, sql.read,
	// query.kill, mutation.kill, login.failed, alert.create, view.delete…
	Action string `json:"action"`
	// Target is what it was done to: the first words of a statement, a
	// query id, the name of an alert…
	Target string `json:"target,omitempty"`
	// Outcome is ok, refused or error.
	Outcome string `json:"outcome"`
	Message string `json:"message,omitempty"`
}

// Audit writes events to the storage backend and deletes those older
// than the retention, once a day.
type Audit struct {
	be        store.Backend
	retention int
	mu        sync.Mutex
	pruned    string // UTC day of the last prune
}

func OpenAudit(be store.Backend, retentionDays int) (*Audit, error) {
	if be == nil {
		return nil, fmt.Errorf("audit log: no storage")
	}
	return &Audit{be: be, retention: retentionDays}, nil
}

// Record appends one event. Errors are returned for the caller to log;
// a full disk must not stop the request that is being audited.
func (a *Audit) Record(e Event) error {
	if e.Time.IsZero() {
		e.Time = time.Now()
	}
	e.Time = e.Time.UTC()
	line, err := json.Marshal(e)
	if err != nil {
		return err
	}
	if err := a.be.AppendEvent(e.Time, line); err != nil {
		return err
	}
	a.mu.Lock()
	day := e.Time.Format("2006-01-02")
	prune := day != a.pruned
	a.pruned = day
	a.mu.Unlock()
	if prune {
		return a.be.PruneEvents(e.Time.AddDate(0, 0, -a.retention).Truncate(24 * time.Hour))
	}
	return nil
}

// Filter narrows a search of the log. Empty fields match everything.
type Filter struct {
	From, To time.Time
	User     string
	Cluster  string
	Action   string // prefix: "sql" matches sql.write and sql.read
	Outcome  string
	Text     string // anywhere in target or message, case-insensitive
	Limit    int    // default 500, at most 10000
}

func (f Filter) match(e *Event) bool {
	switch {
	case !f.From.IsZero() && e.Time.Before(f.From),
		!f.To.IsZero() && e.Time.After(f.To),
		f.User != "" && !strings.EqualFold(e.User, f.User),
		f.Cluster != "" && e.Cluster != f.Cluster,
		f.Action != "" && !strings.HasPrefix(e.Action, f.Action),
		f.Outcome != "" && e.Outcome != f.Outcome:
		return false
	}
	if f.Text != "" {
		t := strings.ToLower(f.Text)
		return strings.Contains(strings.ToLower(e.Target), t) || strings.Contains(strings.ToLower(e.Message), t)
	}
	return true
}

// Search returns matching events, newest first.
func (a *Audit) Search(f Filter) ([]Event, error) {
	if f.Limit <= 0 {
		f.Limit = 500
	}
	f.Limit = min(f.Limit, 10000)
	out := []Event{}
	err := a.be.Events(f.From, f.To, func(doc json.RawMessage) bool {
		var e Event
		if json.Unmarshal(doc, &e) != nil || !f.match(&e) {
			return true
		}
		out = append(out, e)
		return len(out) < f.Limit
	})
	return out, err
}
