package team

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"time"
)

// View is a saved Explore search: table, filter, time range, columns and
// dynamic fields. Shared views are visible to everyone; private ones only
// to their owner.
type View struct {
	ID            string          `json:"id"`
	Name          string          `json:"name"`
	Cluster       string          `json:"cluster"`
	Table         string          `json:"table"` // db.table
	Where         string          `json:"where,omitempty"`
	Range         string          `json:"range,omitempty"` // 15m 1h 24h 7d 30d all
	TimeField     string          `json:"time_field,omitempty"`
	Columns       []string        `json:"columns,omitempty"`
	DynamicFields json.RawMessage `json:"dynamic_fields,omitempty"` // as the Explore page stores them
	Shared        bool            `json:"shared"`
	Owner         string          `json:"owner"`
	Created       time.Time       `json:"created"`
	Updated       time.Time       `json:"updated"`
}

// UnmarshalJSON also reads "runtime_fields", the name dynamic fields had
// before 0.2.0, so views saved or sent under the old name keep their fields.
func (v *View) UnmarshalJSON(b []byte) error {
	type plain View
	var w struct {
		plain
		RuntimeFields json.RawMessage `json:"runtime_fields"`
	}
	if err := json.Unmarshal(b, &w); err != nil {
		return err
	}
	*v = View(w.plain)
	if len(v.DynamicFields) == 0 && len(w.RuntimeFields) > 0 {
		v.DynamicFields = w.RuntimeFields
	}
	return nil
}

// Dashboard is a grid of panels, each one a read-only query.
type Dashboard struct {
	ID          string    `json:"id"`
	Name        string    `json:"name"`
	Cluster     string    `json:"cluster"`
	Description string    `json:"description,omitempty"`
	Panels      []Panel   `json:"panels"`
	Shared      bool      `json:"shared"`
	Owner       string    `json:"owner"`
	Created     time.Time `json:"created"`
	Updated     time.Time `json:"updated"`
}

// Panel kinds: number (first value), table, bars (first column = label or
// time, second = value), line (same, as a line).
type Panel struct {
	ID    string `json:"id"`
	Title string `json:"title"`
	Kind  string `json:"kind"`
	SQL   string `json:"sql"`
	Wide  bool   `json:"wide,omitempty"` // takes the full row
}

var ranges = []string{"", "15m", "1h", "6h", "24h", "7d", "30d", "all"}

func (p *Team) ValidateView(v *View) error {
	if v.Columns == nil {
		v.Columns = []string{}
	}
	v.Name = strings.TrimSpace(v.Name)
	if v.Name == "" {
		return fmt.Errorf("name is required")
	}
	if _, ok := p.clients[v.Cluster]; !ok {
		return fmt.Errorf("unknown cluster %q", v.Cluster)
	}
	if db, t, ok := strings.Cut(v.Table, "."); !ok || db == "" || t == "" {
		return fmt.Errorf("table must be database.table")
	}
	if !slices.Contains(ranges, v.Range) {
		return fmt.Errorf("unknown range %q", v.Range)
	}
	if len(v.DynamicFields) > 0 && !json.Valid(v.DynamicFields) {
		return fmt.Errorf("dynamic_fields is not JSON")
	}
	return nil
}

func (p *Team) ValidateDashboard(d *Dashboard) error {
	d.Name = strings.TrimSpace(d.Name)
	if d.Name == "" {
		return fmt.Errorf("name is required")
	}
	if _, ok := p.clients[d.Cluster]; !ok {
		return fmt.Errorf("unknown cluster %q", d.Cluster)
	}
	if len(d.Panels) > 30 {
		return fmt.Errorf("a dashboard holds at most 30 panels")
	}
	for i := range d.Panels {
		pn := &d.Panels[i]
		if pn.ID == "" {
			pn.ID = NewID("pn")
		}
		if !slices.Contains([]string{"number", "table", "bars", "line"}, pn.Kind) {
			return fmt.Errorf("panel %d: kind must be number, table, bars or line", i+1)
		}
		if err := CheckReadSQL(pn.SQL); err != nil {
			return fmt.Errorf("panel %q: %w", pn.Title, err)
		}
	}
	return nil
}
