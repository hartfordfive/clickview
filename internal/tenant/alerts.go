package tenant

import (
	"context"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"time"

	"clickview/internal/config"
)

// AlertRule runs a read-only query on a schedule and compares the first
// column of its first row with a threshold. Templates in the UI fill the
// SQL for common cases (replication lag, too many parts, errors in a log
// table…); any SELECT that returns one number works.
type AlertRule struct {
	ID        string   `json:"id"`
	Name      string   `json:"name"`
	Cluster   string   `json:"cluster"`
	SQL       string   `json:"sql"`
	Op        string   `json:"op"` // > >= < <= = !=
	Threshold float64  `json:"threshold"`
	EverySec  int      `json:"every_seconds"` // how often to check, at least 30
	For       int      `json:"for"`           // checks in a row over the threshold before it fires (default 1)
	Channels  []string `json:"channels"`
	Enabled   bool     `json:"enabled"`
	// NotifyErrors also notifies when the query itself fails.
	NotifyErrors bool      `json:"notify_errors"`
	Note         string    `json:"note,omitempty"` // runbook text sent with the alert
	Owner        string    `json:"owner"`
	Created      time.Time `json:"created"`
	Updated      time.Time `json:"updated"`
}

// Alert states.
const (
	StateOK      = "ok"
	StatePending = "pending" // over the threshold, not yet For times
	StateFiring  = "firing"
	StateError   = "error"
)

// AlertState is the live status of one rule (saved so a restart does not
// re-send a firing alert).
type AlertState struct {
	RuleID   string    `json:"rule_id"`
	State    string    `json:"state"`
	Value    *float64  `json:"value,omitempty"`
	Breaches int       `json:"breaches"`
	Since    time.Time `json:"since"`
	LastEval time.Time `json:"last_eval"`
	Error    string    `json:"error,omitempty"`
}

// AlertEvent is one state change, kept for the history list.
type AlertEvent struct {
	ID       string    `json:"id"`
	Time     time.Time `json:"time"`
	RuleID   string    `json:"rule_id"`
	Name     string    `json:"name"`
	From     string    `json:"from"`
	To       string    `json:"to"`
	Value    *float64  `json:"value,omitempty"`
	Message  string    `json:"message,omitempty"`
	Notified string    `json:"notified,omitempty"` // "" ok, else the delivery error
}

// keepHistory is how many alert events are kept.
const keepHistory = 1000

// Validate fills defaults and checks a rule before it is saved.
func (p *Tenant) ValidateAlert(r *AlertRule) error {
	if r.Channels == nil {
		r.Channels = []string{}
	}
	r.Name = strings.TrimSpace(r.Name)
	if r.Name == "" {
		return fmt.Errorf("name is required")
	}
	if _, ok := p.clients[r.Cluster]; !ok {
		return fmt.Errorf("unknown cluster %q", r.Cluster)
	}
	if err := CheckReadSQL(r.SQL); err != nil {
		return err
	}
	if !slices.Contains([]string{">", ">=", "<", "<=", "=", "!="}, r.Op) {
		return fmt.Errorf("op must be one of > >= < <= = !=")
	}
	if r.EverySec == 0 {
		r.EverySec = 60
	}
	if r.EverySec < 30 {
		return fmt.Errorf("check at most every 30 seconds")
	}
	if r.For <= 0 {
		r.For = 1
	}
	for _, c := range r.Channels {
		if _, err := p.Notifier.channel(c); err != nil {
			return err
		}
	}
	return nil
}

func Breached(v float64, op string, t float64) bool {
	switch op {
	case ">":
		return v > t
	case ">=":
		return v >= t
	case "<":
		return v < t
	case "<=":
		return v <= t
	case "=":
		return v == t
	case "!=":
		return v != t
	}
	return false
}

// Evaluate runs one rule once and returns its value.
func (p *Tenant) Evaluate(ctx context.Context, r AlertRule) (float64, error) {
	c, err := p.Client(r.Cluster)
	if err != nil {
		return 0, err
	}
	ctx, cancel := context.WithTimeout(ctx, 90*time.Second)
	defer cancel()
	_, rows, err := queryCompact(ctx, c, "alert", r.SQL, 1)
	if err != nil {
		return 0, err
	}
	if len(rows) == 0 || len(rows[0]) == 0 {
		// No rows: a "count of bad things" query that returned nothing.
		return 0, nil
	}
	v, ok := toFloat(rows[0][0])
	if !ok {
		return 0, fmt.Errorf("the first column is not a number: %v", rows[0][0])
	}
	return v, nil
}

func (p *Tenant) alertLoop(ctx context.Context) {
	t := time.NewTicker(10 * time.Second)
	defer t.Stop()
	for {
		p.tickAlerts(ctx)
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

// tickAlerts checks every rule that is due.
func (p *Tenant) tickAlerts(ctx context.Context) {
	now := p.now()
	for _, r := range p.Alerts.List() {
		if !r.Enabled {
			continue
		}
		st, _ := p.AlertState.Get(r.ID)
		if st.RuleID == "" {
			st = AlertState{RuleID: r.ID, State: StateOK, Since: now}
		}
		if now.Sub(st.LastEval) < time.Duration(r.EverySec)*time.Second {
			continue
		}
		p.step(ctx, r, st, now)
	}
}

// step evaluates a rule, moves its state and notifies on a change.
func (p *Tenant) step(ctx context.Context, r AlertRule, st AlertState, now time.Time) {
	v, err := p.Evaluate(ctx, r)
	prev := st.State
	st.LastEval = now
	if err != nil {
		st.Error, st.Value = err.Error(), nil
		st.State = StateError
	} else {
		st.Error, st.Value = "", &v
		if Breached(v, r.Op, r.Threshold) {
			st.Breaches++
			if st.Breaches >= r.For {
				st.State = StateFiring
			} else {
				st.State = StatePending
			}
		} else {
			st.Breaches = 0
			st.State = StateOK
		}
	}
	if st.State != prev {
		st.Since = now
	}
	if err := p.AlertState.Put(st); err != nil {
		slog.Error("alerts: save state", "err", err)
	}
	notify := ""
	switch {
	case st.State == StateFiring && prev != StateFiring:
		notify = "alert.firing"
	case st.State == StateOK && prev == StateFiring:
		notify = "alert.resolved"
	case st.State == StateError && prev != StateError && r.NotifyErrors:
		notify = "alert.error"
	}
	// History keeps real changes only, not ok <-> pending flapping.
	quiet := (prev == StateOK && st.State == StatePending) || (prev == StatePending && st.State == StateOK)
	if st.State == StateFiring && prev == StateFiring {
		// Still firing: Alertmanager forgets an alert that is not sent again.
		if am := p.Notifier.OfType(r.Channels, config.ChannelAlertmanager); len(am) > 0 {
			if err := p.Notifier.Send(ctx, am, p.alertMessage("alert.firing", r, st)); err != nil {
				slog.Error("alerts: alertmanager refresh", "rule", r.Name, "err", err)
			}
		}
	}
	if st.State == prev || quiet {
		return
	}
	ev := AlertEvent{ID: NewID("ae"), Time: now, RuleID: r.ID, Name: r.Name, From: prev, To: st.State, Value: st.Value, Message: st.Error}
	if notify != "" && len(r.Channels) > 0 {
		if err := p.Notifier.Send(ctx, r.Channels, p.alertMessage(notify, r, st)); err != nil {
			ev.Notified = err.Error()
			slog.Error("alerts: notify", "rule", r.Name, "err", err)
		}
	}
	p.addHistory(ev)
}

func (p *Tenant) addHistory(ev AlertEvent) {
	if err := p.AlertLog.Put(ev); err != nil {
		slog.Error("alerts: save history", "err", err)
	}
	if all := p.AlertLog.List(); len(all) > keepHistory {
		for _, old := range all[:len(all)-keepHistory] {
			p.AlertLog.Delete(old.ID)
		}
	}
}

func (p *Tenant) alertMessage(kind string, r AlertRule, st AlertState) Message {
	label := map[string]string{"alert.firing": "FIRING", "alert.resolved": "RESOLVED", "alert.error": "ERROR"}[kind]
	val := "–"
	if st.Value != nil {
		val = fmt.Sprintf("%g", *st.Value)
	}
	text := fmt.Sprintf("Cluster: %s\nValue: %s (fires when %s %g)", r.Cluster, val, r.Op, r.Threshold)
	if st.Error != "" {
		text += "\nError: " + st.Error
	}
	if r.Note != "" {
		text += "\n" + r.Note
	}
	link := ""
	if p.cfg.PublicURL != "" {
		link = p.cfg.PublicURL + "/#/" + r.Cluster + "/alerts?id=" + r.ID
	}
	return Message{
		Kind: kind, Title: fmt.Sprintf("[%s] %s on %s", label, r.Name, r.Cluster), Text: text, Link: link,
		DedupKey: "clickview-" + r.ID, Since: st.Since, Every: time.Duration(r.EverySec) * time.Second,
		Fields: map[string]any{"rule_id": r.ID, "rule": r.Name, "cluster": r.Cluster, "state": st.State, "value": st.Value, "threshold": r.Threshold, "op": r.Op},
	}
}
