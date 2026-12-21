package tenant

import (
	"bytes"
	"context"
	"fmt"
	"log/slog"
	"net/url"
	"strconv"
	"strings"
	"time"

	"clickview/internal/ch"
)

// Report runs a read-only query on a schedule and sends the result as CSV.
type Report struct {
	ID       string    `json:"id"`
	Name     string    `json:"name"`
	Cluster  string    `json:"cluster"`
	SQL      string    `json:"sql"`
	Schedule Schedule  `json:"schedule"`
	Channels []string  `json:"channels"`
	MaxRows  int       `json:"max_rows"` // default 10000
	Enabled  bool      `json:"enabled"`
	Owner    string    `json:"owner"`
	Created  time.Time `json:"created"`
	Updated  time.Time `json:"updated"`

	LastRun    time.Time `json:"last_run,omitzero"`
	LastStatus string    `json:"last_status,omitempty"` // ok | error
	LastError  string    `json:"last_error,omitempty"`
	LastRows   int       `json:"last_rows,omitempty"`
	NextRun    time.Time `json:"next_run,omitzero"` // filled for the UI
}

// Schedule says when a report runs, in a time zone:
//
//	{"every":"hourly","minute":5}                       5 past every hour
//	{"every":"daily","at":"08:00"}                      every day at 08:00
//	{"every":"weekly","at":"08:00","weekday":1}         Mondays (0 = Sunday)
//	{"every":"monthly","at":"08:00","day":1}            1st of the month
type Schedule struct {
	Every    string `json:"every"`
	At       string `json:"at,omitempty"`
	Minute   int    `json:"minute,omitempty"`
	Weekday  int    `json:"weekday,omitempty"`
	Day      int    `json:"day,omitempty"`
	Timezone string `json:"timezone,omitempty"` // IANA name, default UTC
}

func (s Schedule) loc() (*time.Location, error) {
	if s.Timezone == "" {
		return time.UTC, nil
	}
	return time.LoadLocation(s.Timezone)
}

func (s Schedule) clock() (h, m int, err error) {
	if s.At == "" {
		return 0, 0, nil
	}
	t, err := time.Parse("15:04", s.At)
	if err != nil {
		return 0, 0, fmt.Errorf("at must look like 08:00")
	}
	return t.Hour(), t.Minute(), nil
}

// Check validates the schedule.
func (s Schedule) Check() error {
	if _, err := s.loc(); err != nil {
		return fmt.Errorf("unknown timezone %q", s.Timezone)
	}
	if _, _, err := s.clock(); err != nil {
		return err
	}
	switch s.Every {
	case "hourly":
		if s.Minute < 0 || s.Minute > 59 {
			return fmt.Errorf("minute must be 0 to 59")
		}
	case "daily":
	case "weekly":
		if s.Weekday < 0 || s.Weekday > 6 {
			return fmt.Errorf("weekday must be 0 (Sunday) to 6")
		}
	case "monthly":
		if s.Day < 1 || s.Day > 28 {
			return fmt.Errorf("day must be 1 to 28")
		}
	default:
		return fmt.Errorf("every must be hourly, daily, weekly or monthly")
	}
	return nil
}

// Next is the first run strictly after t.
func (s Schedule) Next(t time.Time) time.Time {
	loc, err := s.loc()
	if err != nil {
		loc = time.UTC
	}
	h, m, _ := s.clock()
	t = t.In(loc)
	switch s.Every {
	case "hourly":
		n := time.Date(t.Year(), t.Month(), t.Day(), t.Hour(), s.Minute, 0, 0, loc)
		if !n.After(t) {
			n = n.Add(time.Hour)
		}
		return n
	case "daily", "weekly":
		n := time.Date(t.Year(), t.Month(), t.Day(), h, m, 0, 0, loc)
		for !n.After(t) || (s.Every == "weekly" && int(n.Weekday()) != s.Weekday) {
			n = n.AddDate(0, 0, 1)
		}
		return n
	case "monthly":
		n := time.Date(t.Year(), t.Month(), s.Day, h, m, 0, 0, loc)
		if !n.After(t) {
			n = n.AddDate(0, 1, 0)
		}
		return n
	}
	return time.Time{}
}

// Describe is the schedule in words, for the UI and messages.
func (s Schedule) Describe() string {
	tz := s.Timezone
	if tz == "" {
		tz = "UTC"
	}
	switch s.Every {
	case "hourly":
		return fmt.Sprintf("every hour at :%02d", s.Minute)
	case "daily":
		return "every day at " + s.At + " " + tz
	case "weekly":
		return "every " + time.Weekday(s.Weekday).String() + " at " + s.At + " " + tz
	case "monthly":
		return fmt.Sprintf("on day %d of each month at %s %s", s.Day, s.At, tz)
	}
	return s.Every
}

func (p *Tenant) ValidateReport(r *Report) error {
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
	if r.Schedule.Every == "daily" || r.Schedule.Every == "weekly" || r.Schedule.Every == "monthly" {
		if r.Schedule.At == "" {
			r.Schedule.At = "08:00"
		}
	}
	if err := r.Schedule.Check(); err != nil {
		return err
	}
	if r.MaxRows <= 0 {
		r.MaxRows = 10000
	}
	if r.MaxRows > 100000 {
		return fmt.Errorf("max_rows is at most 100000")
	}
	if len(r.Channels) == 0 {
		return fmt.Errorf("pick at least one channel")
	}
	for _, c := range r.Channels {
		if _, err := p.Notifier.channel(c); err != nil {
			return err
		}
	}
	return nil
}

func (p *Tenant) reportLoop(ctx context.Context) {
	t := time.NewTicker(30 * time.Second)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		now := p.now()
		for _, r := range p.Reports.List() {
			from := r.LastRun
			if from.IsZero() {
				from = r.Updated
			}
			if r.Enabled && !r.Schedule.Next(from).After(now) {
				p.RunReport(ctx, r)
			}
		}
	}
}

// RunReport runs a report now, sends it and records the outcome.
func (p *Tenant) RunReport(ctx context.Context, r Report) error {
	rows, data, err := p.reportCSV(ctx, r)
	if err == nil {
		err = p.Notifier.Send(ctx, r.Channels, p.reportMessage(r, rows, data))
	}
	now := p.now()
	p.Reports.Update(r.ID, func(x *Report) {
		x.LastRun, x.LastRows, x.LastStatus, x.LastError = now, rows, "ok", ""
		if err != nil {
			x.LastStatus, x.LastError = "error", err.Error()
		}
	})
	if err != nil {
		slog.Error("reports: run failed", "report", r.Name, "err", err)
	}
	return err
}

func (p *Tenant) reportCSV(ctx context.Context, r Report) (int, []byte, error) {
	c, err := p.Client(r.Cluster)
	if err != nil {
		return 0, nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	s := url.Values{}
	s.Set("default_format", "CSVWithNames")
	s.Set("max_execution_time", "240")
	s.Set("max_result_rows", strconv.Itoa(r.MaxRows))
	s.Set("result_overflow_mode", "break")
	resp, err := c.Do(ctx, r.SQL, ch.Options{Kind: "report", ReadOnly: true, Settings: s})
	if err != nil {
		return 0, nil, err
	}
	if resp.Status/100 != 2 {
		return 0, nil, ch.ErrorFrom(resp)
	}
	n := bytes.Count(resp.Body, []byte("\n")) - 1
	return max(n, 0), resp.Body, nil
}

func (p *Tenant) reportMessage(r Report, rows int, data []byte) Message {
	link := ""
	if p.cfg.PublicURL != "" {
		link = p.cfg.PublicURL + "/#/" + r.Cluster + "/reports?id=" + r.ID
	}
	day := p.now().UTC().Format("2006-01-02")
	return Message{
		Kind: "report", Title: fmt.Sprintf("%s (%s, %s)", r.Name, r.Cluster, day),
		Text: fmt.Sprintf("%d rows from cluster %s. Sent %s.", rows, r.Cluster, r.Schedule.Describe()),
		Link: link, Fields: map[string]any{"report_id": r.ID, "report": r.Name, "cluster": r.Cluster, "rows": rows},
		Attachment: &Attachment{Name: fileName(r.Name) + "-" + day + ".csv", ContentType: "text/csv", Data: data, Rows: rows},
	}
}

func fileName(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	return strings.Trim(strings.Map(func(r rune) rune {
		if r >= 'a' && r <= 'z' || r >= '0' && r <= '9' {
			return r
		}
		return '-'
	}, s), "-")
}
