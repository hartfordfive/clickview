package pro

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/url"
	"strconv"
	"strings"
	"time"

	"clickview/internal/ch"
	"clickview/internal/config"
	"clickview/internal/sqlguard"
)

// Pro is everything the team features (alerts, shared views, reports,
// audit log, fleet) keep and run. All of them are free and always on.
type Pro struct {
	cfg     *config.ProConfig
	clients map[string]*ch.Client

	Audit      *Audit
	Notifier   *Notifier
	Alerts     *Collection[AlertRule]
	AlertState *Collection[AlertState]
	AlertLog   *Collection[AlertEvent]
	Views      *Collection[View]
	Dashboards *Collection[Dashboard]
	Reports    *Collection[Report]

	now func() time.Time
}

// New opens (and creates if needed) the data directory, pro.data_dir.
func New(cfg *config.ProConfig, clients map[string]*ch.Client) (*Pro, error) {
	p := &Pro{cfg: cfg, clients: clients, Notifier: NewNotifier(cfg), now: time.Now}
	dir := cfg.DataDir
	if err := mkdir(dir); err != nil {
		return nil, fmt.Errorf("pro.data_dir: %w", err)
	}
	var err error
	if p.Alerts, err = OpenCollection(dir, "alerts", func(r *AlertRule) string { return r.ID }); err != nil {
		return nil, err
	}
	if p.AlertState, err = OpenCollection(dir, "alert-state", func(r *AlertState) string { return r.RuleID }); err != nil {
		return nil, err
	}
	if p.AlertLog, err = OpenCollection(dir, "alert-history", func(r *AlertEvent) string { return r.ID }); err != nil {
		return nil, err
	}
	if p.Views, err = OpenCollection(dir, "views", func(r *View) string { return r.ID }); err != nil {
		return nil, err
	}
	if p.Dashboards, err = OpenCollection(dir, "dashboards", func(r *Dashboard) string { return r.ID }); err != nil {
		return nil, err
	}
	if p.Reports, err = OpenCollection(dir, "reports", func(r *Report) string { return r.ID }); err != nil {
		return nil, err
	}
	if p.Audit, err = OpenAudit(dir, cfg.Audit.RetentionDays); err != nil {
		return nil, fmt.Errorf("audit log: %w", err)
	}
	return p, nil
}

// Run starts the alert and report loops until ctx ends.
func (p *Pro) Run(ctx context.Context) {
	go p.alertLoop(ctx)
	go p.reportLoop(ctx)
}

// Record writes an audit event to the audit log.
func (p *Pro) Record(e Event) {
	if p.Audit == nil {
		return
	}
	if err := p.Audit.Record(e); err != nil {
		slog.Error("audit log: write failed", "err", err)
	}
}

// PublicURL is pro.public_url ("" when unset).
func (p *Pro) PublicURL() string { return p.cfg.PublicURL }

// Client returns the client of a configured cluster.
func (p *Pro) Client(name string) (*ch.Client, error) {
	c, ok := p.clients[name]
	if !ok {
		return nil, fmt.Errorf("unknown cluster %q", name)
	}
	return c, nil
}

// CheckReadSQL makes sure an alert, report or panel runs a single
// read-only statement (they run unattended, with clickview's account).
func CheckReadSQL(sql string) error {
	if strings.TrimSpace(sql) == "" {
		return fmt.Errorf("the SQL is empty")
	}
	class, _, err := sqlguard.Classify(sql)
	if err != nil {
		return err
	}
	if class != sqlguard.Read {
		return fmt.Errorf("only SELECT-like statements are allowed here, this one is %s", class)
	}
	return nil
}

// NewID makes a short random id with a prefix, e.g. "al_3f9a1c2b7d".
func NewID(prefix string) string {
	b := make([]byte, 5)
	rand.Read(b)
	return prefix + "_" + hex.EncodeToString(b)
}

// queryCompact runs a read-only statement and returns rows as arrays.
func queryCompact(ctx context.Context, c *ch.Client, kind, sql string, maxRows int) (cols []string, rows [][]any, err error) {
	s := url.Values{}
	s.Set("default_format", "JSONCompact")
	s.Set("max_execution_time", "60")
	if maxRows > 0 {
		s.Set("max_result_rows", strconv.Itoa(maxRows))
		s.Set("result_overflow_mode", "break")
	}
	r, err := c.Do(ctx, sql, ch.Options{Kind: kind, ReadOnly: true, Settings: s})
	if err != nil {
		return nil, nil, err
	}
	if r.Status/100 != 2 {
		return nil, nil, ch.ErrorFrom(r)
	}
	var out struct {
		Meta []struct{ Name string } `json:"meta"`
		Data [][]any                 `json:"data"`
	}
	if err := json.Unmarshal(r.Body, &out); err != nil {
		return nil, nil, fmt.Errorf("decode ClickHouse response: %w", err)
	}
	for _, m := range out.Meta {
		cols = append(cols, m.Name)
	}
	return cols, out.Data, nil
}

// toFloat reads a ClickHouse JSON value as a number (64-bit integers may
// arrive as strings).
func toFloat(v any) (float64, bool) {
	switch x := v.(type) {
	case float64:
		return x, true
	case string:
		f, err := strconv.ParseFloat(x, 64)
		return f, err == nil
	case bool:
		if x {
			return 1, true
		}
		return 0, true
	}
	return 0, false
}
