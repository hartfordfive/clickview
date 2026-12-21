package tenant

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"clickview/internal/ch"
	"clickview/internal/config"
	"clickview/internal/store"
)

func TestScheduleNext(t *testing.T) {
	at := func(s string) time.Time { v, _ := time.Parse(time.RFC3339, s); return v }
	cases := []struct {
		s    Schedule
		from string
		want string
	}{
		{Schedule{Every: "hourly", Minute: 5}, "2026-11-29T10:04:00Z", "2026-11-29T10:05:00Z"},
		{Schedule{Every: "hourly", Minute: 5}, "2026-11-29T10:05:00Z", "2026-11-29T11:05:00Z"},
		{Schedule{Every: "daily", At: "08:00"}, "2026-11-29T09:00:00Z", "2026-11-30T08:00:00Z"},
		{Schedule{Every: "weekly", At: "08:00", Weekday: 1}, "2026-11-29T09:00:00Z", "2026-11-30T08:00:00Z"}, // Sun -> Mon
		{Schedule{Every: "monthly", At: "06:30", Day: 1}, "2026-11-29T09:00:00Z", "2026-12-01T06:30:00Z"},
		{Schedule{Every: "daily", At: "08:00", Timezone: "America/Montreal"}, "2026-11-29T12:00:00Z", "2026-11-29T13:00:00Z"},
	}
	for _, c := range cases {
		if err := c.s.Check(); err != nil {
			t.Fatal(err)
		}
		if got := c.s.Next(at(c.from)).UTC(); !got.Equal(at(c.want)) {
			t.Errorf("%+v from %s: got %s, want %s", c.s, c.from, got, c.want)
		}
	}
}

// chValue is a fake ClickHouse that answers every query with one number.
type chValue struct {
	mu sync.Mutex
	v  string
}

func (f *chValue) set(v string) { f.mu.Lock(); f.v = v; f.mu.Unlock() }
func (f *chValue) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if r.URL.Query().Get("default_format") == "CSVWithNames" {
		io.WriteString(w, "host,parts\nch1,320\nch2,12\n")
		return
	}
	io.WriteString(w, `{"meta":[{"name":"v"}],"data":[[`+f.v+`]]}`)
}

func TestAlertFiresOnceAndResolves(t *testing.T) {
	fake := &chValue{v: "5"}
	chs := httptest.NewServer(fake)
	defer chs.Close()
	var mu sync.Mutex
	var got []string
	slack := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var m struct{ Text string }
		json.NewDecoder(r.Body).Decode(&m)
		mu.Lock()
		got = append(got, m.Text)
		mu.Unlock()
	}))
	defer slack.Close()

	cfg := &config.TenantConfig{DataDir: t.TempDir(), Channels: []config.Channel{{Name: "ops", Type: "slack", URL: slack.URL}}}
	cl, _ := ch.New(&config.Cluster{Name: "prod", URLs: []string{chs.URL}}, nil)
	p, err := New(cfg, map[string]*ch.Client{"prod": cl}, nil)
	if err != nil {
		t.Fatal(err)
	}
	r := AlertRule{ID: "al_1", Name: "Replication lag", Cluster: "prod", SQL: "SELECT max(absolute_delay) FROM system.replicas", Op: ">", Threshold: 60, EverySec: 60, For: 2, Channels: []string{"ops"}, Enabled: true}
	if err := p.ValidateAlert(&r); err != nil {
		t.Fatal(err)
	}
	p.Alerts.Put(r)
	now := time.Date(2026, 11, 29, 10, 0, 0, 0, time.UTC)
	p.now = func() time.Time { return now }
	tick := func(v string) string {
		fake.set(v)
		p.tickAlerts(context.Background())
		now = now.Add(time.Minute)
		st, _ := p.AlertState.Get("al_1")
		return st.State
	}
	for i, c := range []struct{ v, want string }{{"5", "ok"}, {"120", "pending"}, {"130", "firing"}, {"140", "firing"}, {"3", "ok"}} {
		if s := tick(c.v); s != c.want {
			t.Fatalf("step %d value %s: state %s, want %s", i, c.v, s, c.want)
		}
	}
	if len(got) != 2 || !strings.Contains(got[0], "[FIRING] Replication lag on prod") || !strings.Contains(got[1], "[RESOLVED]") {
		t.Fatalf("notifications: %q", got)
	}
	if h := p.AlertLog.List(); len(h) != 2 {
		t.Fatalf("history: %+v", h)
	}
	// The state survives a restart (no second FIRING message).
	p2, _ := New(cfg, map[string]*ch.Client{"prod": cl}, nil)
	if st, ok := p2.AlertState.Get("al_1"); !ok || st.State != "ok" {
		t.Fatalf("reloaded state: %+v", st)
	}
}

func TestReportByEmail(t *testing.T) {
	chs := httptest.NewServer(&chValue{})
	defer chs.Close()
	cfg := &config.TenantConfig{DataDir: t.TempDir(), SMTP: &config.SMTPConfig{Host: "mail", Port: 587, From: "clickview@example.com"},
		Channels: []config.Channel{{Name: "dba", Type: "email", To: []string{"dba@example.com"}}}}
	cl, _ := ch.New(&config.Cluster{Name: "prod", URLs: []string{chs.URL}}, nil)
	p, _ := New(cfg, map[string]*ch.Client{"prod": cl}, nil)
	var mail string
	p.Notifier.sendMail = func(_ *config.SMTPConfig, to []string, msg []byte) error { mail = string(msg); return nil }
	r := Report{ID: "rp_1", Name: "Parts per host", Cluster: "prod", SQL: "SELECT host, parts FROM t", Schedule: Schedule{Every: "daily"}, Channels: []string{"dba"}, Enabled: true}
	if err := p.ValidateReport(&r); err != nil {
		t.Fatal(err)
	}
	p.Reports.Put(r)
	if err := p.RunReport(context.Background(), r); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(mail, "Subject: Parts per host (prod,") || !strings.Contains(mail, `filename="parts-per-host-`) {
		t.Fatalf("mail:\n%s", mail)
	}
	if got, _ := p.Reports.Get("rp_1"); got.LastStatus != "ok" || got.LastRows != 2 {
		t.Fatalf("report status: %+v", got)
	}
}

func TestAuditSearchAndRetention(t *testing.T) {
	a, err := OpenAudit(mustFile(t), 30)
	if err != nil {
		t.Fatal(err)
	}
	day := time.Date(2026, 11, 1, 9, 0, 0, 0, time.UTC)
	a.Record(Event{Time: day, User: "ann", Action: "sql.write", Target: "ALTER TABLE logs", Outcome: "ok"})
	a.Record(Event{Time: day.AddDate(0, 0, 20), User: "bob", Action: "query.kill", Target: "q-17", Outcome: "ok"})
	a.Record(Event{Time: day.AddDate(0, 0, 40), User: "ann", Action: "sql.write", Target: "DROP TABLE tmp", Outcome: "error"})
	all, _ := a.Search(Filter{})
	if len(all) != 2 || all[0].Target != "DROP TABLE tmp" {
		t.Fatalf("the 40-days-old day file should be gone and newest come first: %+v", all)
	}
	if r, _ := a.Search(Filter{Action: "sql", Text: "drop"}); len(r) != 1 {
		t.Fatalf("filter: %+v", r)
	}
}

func TestReadOnlySQLOnly(t *testing.T) {
	for _, s := range []string{"SELECT 1", "WITH x AS (SELECT 1) SELECT * FROM x", "SHOW TABLES"} {
		if err := CheckReadSQL(s); err != nil {
			t.Errorf("%s: %v", s, err)
		}
	}
	for _, s := range []string{"", "DROP TABLE t", "SELECT 1; DROP TABLE t", "INSERT INTO t VALUES (1)"} {
		if CheckReadSQL(s) == nil {
			t.Errorf("%q accepted", s)
		}
	}
}

func TestAlertmanagerFiringRefreshAndResolve(t *testing.T) {
	fake := &chValue{v: "5"}
	chs := httptest.NewServer(fake)
	defer chs.Close()
	var mu sync.Mutex
	type amAlert struct {
		Labels      map[string]string `json:"labels"`
		Annotations map[string]string `json:"annotations"`
		StartsAt    time.Time         `json:"startsAt"`
		EndsAt      time.Time         `json:"endsAt"`
	}
	var got []amAlert
	am := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v2/alerts" {
			t.Errorf("path %s", r.URL.Path)
		}
		var a []amAlert
		json.NewDecoder(r.Body).Decode(&a)
		mu.Lock()
		got = append(got, a...)
		mu.Unlock()
	}))
	defer am.Close()

	cfg := &config.TenantConfig{DataDir: t.TempDir(), Channels: []config.Channel{{Name: "am", Type: "alertmanager", URL: am.URL + "/", Labels: map[string]string{"team": "data"}}}}
	cl, _ := ch.New(&config.Cluster{Name: "prod", URLs: []string{chs.URL}}, nil)
	p, err := New(cfg, map[string]*ch.Client{"prod": cl}, nil)
	if err != nil {
		t.Fatal(err)
	}
	r := AlertRule{ID: "al_1", Name: "Disk full", Cluster: "prod", SQL: "SELECT 1", Op: ">", Threshold: 90, EverySec: 60, For: 1, Channels: []string{"am"}, Enabled: true}
	p.ValidateAlert(&r)
	p.Alerts.Put(r)
	now := time.Now()
	p.now = func() time.Time { return now }
	for _, v := range []string{"95", "96", "97", "10"} { // firing, refresh, refresh, resolved
		fake.set(v)
		p.tickAlerts(context.Background())
		now = now.Add(time.Minute)
	}
	if len(got) != 4 {
		t.Fatalf("want 4 posts (fire, 2 refreshes, resolve), got %d: %+v", len(got), got)
	}
	f := got[0]
	if f.Labels["alertname"] != "Disk full" || f.Labels["cluster"] != "prod" || f.Labels["team"] != "data" || f.Labels["severity"] != "warning" || f.Annotations["value"] != "95" {
		t.Fatalf("firing alert: %+v", f)
	}
	if !f.EndsAt.After(time.Now().Add(4 * time.Minute)) {
		t.Fatalf("firing endsAt too soon: %v", f.EndsAt)
	}
	if last := got[3]; last.EndsAt.After(time.Now().Add(time.Second)) {
		t.Fatalf("resolved alert should end now: %+v", last)
	}
	// Reports cannot go to Alertmanager.
	if err := p.Notifier.Send(context.Background(), []string{"am"}, Message{Kind: "report"}); err == nil {
		t.Fatal("report accepted by an alertmanager channel")
	}
}

func TestAlertmanagerEveryPeer(t *testing.T) {
	var mu sync.Mutex
	hits := map[string]int{}
	peer := func(name string, code int) *httptest.Server {
		return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			mu.Lock()
			hits[name]++
			mu.Unlock()
			w.WriteHeader(code)
		}))
	}
	a, b, down := peer("a", 200), peer("b", 200), peer("down", 503)
	defer a.Close()
	defer b.Close()
	defer down.Close()
	msg := Message{Kind: "alert.firing", Title: "x", Fields: map[string]any{"rule": "Disk full", "cluster": "prod"}}
	send := func(urls ...string) error {
		n := &Notifier{cfg: &config.TenantConfig{Channels: []config.Channel{{Name: "am", Type: "alertmanager", URLs: urls}}}, http: http.DefaultClient}
		return n.Send(context.Background(), []string{"am"}, msg)
	}
	// Every peer gets it; one peer down is not a failure.
	if err := send(a.URL, b.URL, down.URL); err != nil {
		t.Fatalf("one peer down should still succeed: %v", err)
	}
	if hits["a"] != 1 || hits["b"] != 1 || hits["down"] != 1 {
		t.Fatalf("each peer should get the alert once: %v", hits)
	}
	// No peer accepting is an error that names the peers.
	if err := send(down.URL, "http://127.0.0.1:1"); err == nil || !strings.Contains(err.Error(), "no Alertmanager peer accepted") {
		t.Fatalf("all peers down: %v", err)
	}
}

func TestViewReadsOldRuntimeFields(t *testing.T) {
	var v View
	if err := json.Unmarshal([]byte(`{"name":"x","runtime_fields":[{"name":"a"}]}`), &v); err != nil {
		t.Fatal(err)
	}
	if string(v.DynamicFields) != `[{"name":"a"}]` || v.Name != "x" {
		t.Fatalf("old runtime_fields not read: %+v", v)
	}
	out, _ := json.Marshal(v)
	if !strings.Contains(string(out), `"dynamic_fields"`) || strings.Contains(string(out), "runtime_fields") {
		t.Fatalf("views must be written as dynamic_fields: %s", out)
	}
}

func mustFile(t *testing.T) store.Backend {
	t.Helper()
	be, err := store.OpenFile(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return be
}

func TestPrefsPerUser(t *testing.T) {
	be, err := store.OpenSQLite(filepath.Join(t.TempDir(), "cv.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer be.Close()
	cfg := &config.TenantConfig{DataDir: t.TempDir()}
	p, err := New(cfg, map[string]*ch.Client{}, be)
	if err != nil {
		t.Fatal(err)
	}
	v := func(s string) *string { return &s }
	if err := p.SetPrefs("ann", map[string]*string{"clickview.prefs": v(`{"a":1}`), "clickview.history": v(`["SELECT 1"]`)}, false); err != nil {
		t.Fatal(err)
	}
	if err := p.SetPrefs("ann", map[string]*string{"clickview.history": nil}, false); err != nil {
		t.Fatal(err)
	}
	if err := p.SetPrefs("ann", map[string]*string{"other.key": v("x")}, false); err == nil {
		t.Fatal("keys outside clickview. must be refused")
	}
	// A restart reads them back from the database; bob sees none of ann's.
	p2, err := New(cfg, map[string]*ch.Client{}, be)
	if err != nil {
		t.Fatal(err)
	}
	if got := p2.PrefsOf("ann"); len(got) != 1 || got["clickview.prefs"] != `{"a":1}` {
		t.Fatalf("ann: %v", got)
	}
	if got := p2.PrefsOf("bob"); len(got) != 0 {
		t.Fatalf("bob: %v", got)
	}
}
