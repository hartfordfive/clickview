package pro

import (
	"bufio"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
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

// Audit writes events to <dir>/audit/audit-YYYY-MM-DD.jsonl (UTC days)
// and deletes days older than the retention.
type Audit struct {
	dir       string
	retention int
	mu        sync.Mutex
	day       string
	f         *os.File
}

func OpenAudit(dataDir string, retentionDays int) (*Audit, error) {
	dir := filepath.Join(dataDir, "audit")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	return &Audit{dir: dir, retention: retentionDays}, nil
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
	a.mu.Lock()
	defer a.mu.Unlock()
	day := e.Time.Format("2006-01-02")
	if a.f == nil || day != a.day {
		if a.f != nil {
			a.f.Close()
		}
		f, err := os.OpenFile(filepath.Join(a.dir, "audit-"+day+".jsonl"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
		if err != nil {
			a.f = nil
			return err
		}
		a.f, a.day = f, day
		a.prune(e.Time)
	}
	_, err = a.f.Write(append(line, '\n'))
	return err
}

// prune deletes day files past the retention (called once a day).
func (a *Audit) prune(now time.Time) {
	cut := now.AddDate(0, 0, -a.retention).Format("2006-01-02")
	for _, d := range a.days() {
		if d < cut {
			os.Remove(filepath.Join(a.dir, "audit-"+d+".jsonl"))
		}
	}
}

// days lists the days that have a file, newest first.
func (a *Audit) days() []string {
	m, _ := filepath.Glob(filepath.Join(a.dir, "audit-*.jsonl"))
	var out []string
	for _, p := range m {
		out = append(out, strings.TrimSuffix(strings.TrimPrefix(filepath.Base(p), "audit-"), ".jsonl"))
	}
	slices.Sort(out)
	slices.Reverse(out)
	return out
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
	a.mu.Lock()
	days := a.days()
	a.mu.Unlock()
	out := []Event{}
	for _, d := range days {
		if !f.From.IsZero() && d < f.From.UTC().Format("2006-01-02") {
			break
		}
		if !f.To.IsZero() && d > f.To.UTC().Format("2006-01-02") {
			continue
		}
		evs, err := readDay(filepath.Join(a.dir, "audit-"+d+".jsonl"))
		if err != nil {
			return out, err
		}
		for i := len(evs) - 1; i >= 0; i-- {
			if f.match(&evs[i]) {
				out = append(out, evs[i])
				if len(out) >= f.Limit {
					return out, nil
				}
			}
		}
	}
	return out, nil
}

func readDay(path string) ([]Event, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	var out []Event
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 64<<10), 4<<20)
	for sc.Scan() {
		var e Event
		if json.Unmarshal(sc.Bytes(), &e) == nil {
			out = append(out, e)
		}
	}
	return out, sc.Err()
}
