package server

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"testing/fstest"

	"clickview/internal/ch"
	"clickview/internal/config"
	"clickview/internal/metrics"
	"clickview/internal/sqlguard"
	"clickview/internal/tenant"
	"clickview/internal/topology"
)

func TestPermittedByRole(t *testing.T) {
	cases := []struct {
		role  string
		ro    bool
		class sqlguard.Class
		want  bool
	}{
		{config.RoleViewer, false, sqlguard.Read, true},
		{config.RoleViewer, false, sqlguard.Operator, false},
		{config.RoleViewer, false, sqlguard.Write, false},
		{config.RoleOperator, false, sqlguard.Operator, true},
		{config.RoleOperator, false, sqlguard.Write, false},
		{config.RoleAdmin, false, sqlguard.Write, true},
		{config.RoleAdmin, true, sqlguard.Operator, false},
		{config.RoleAdmin, true, sqlguard.Write, false},
		{config.RoleAdmin, true, sqlguard.Read, true},
	}
	for _, c := range cases {
		if got := permitted(c.role, c.ro, c.class); got != c.want {
			t.Errorf("%s ro=%v %v: got %v", c.role, c.ro, c.class, got)
		}
	}
}

// fakeCH records the SQL and readonly setting of every request and answers
// like ClickHouse's JSON format (KILL statements return one killed row).
type fakeCH struct {
	mu    sync.Mutex
	calls []string
}

func (f *fakeCH) handler(w http.ResponseWriter, r *http.Request) {
	b, _ := io.ReadAll(r.Body)
	sql := string(b)
	f.mu.Lock()
	f.calls = append(f.calls, "readonly="+r.URL.Query().Get("readonly")+" "+sql)
	f.mu.Unlock()
	w.Header().Set("Content-Type", "application/json; charset=UTF-8")
	if strings.HasPrefix(sql, "KILL") {
		io.WriteString(w, `{"meta":[],"data":[{"kill_status":"waiting","query_id":"q1"}],"rows":1}`)
		return
	}
	if strings.Contains(sql, "system.clusters") {
		io.WriteString(w, `{"meta":[],"data":[],"rows":0}`)
		return
	}
	switch r.URL.Query().Get("default_format") {
	case "JSONCompact":
		io.WriteString(w, `{"meta":[{"name":"x","type":"UInt8"}],"data":[[1]],"rows":1}`)
	case "CSVWithNames":
		io.WriteString(w, "x\n1\n")
	default:
		io.WriteString(w, `{"meta":[{"name":"x","type":"UInt8"}],"data":[{"x":1}],"rows":1}`)
	}
}

func (f *fakeCH) seen() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.calls...)
}

func testServer(t *testing.T, extra string) (http.Handler, *fakeCH) {
	t.Helper()
	h, f, _ := testServerPro(t, extra)
	return h, f
}

// testServerPro is testServer that also returns the tenant features; their data goes to a temp dir.
func testServerPro(t *testing.T, extra string) (http.Handler, *fakeCH, *tenant.Tenant) {
	t.Helper()
	f := &fakeCH{}
	srv := httptest.NewServer(http.HandlerFunc(f.handler))
	t.Cleanup(srv.Close)
	cfg, err := config.Parse([]byte(extra + "clusters:\n  - name: c1\n    urls: [" + srv.URL + "]\n  - name: ro\n    read_only: true\n    urls: [" + srv.URL + "]\n"))
	if err != nil {
		t.Fatal(err)
	}
	clients := map[string]*ch.Client{}
	for i := range cfg.Clusters {
		c, err := ch.New(&cfg.Clusters[i], nil)
		if err != nil {
			t.Fatal(err)
		}
		clients[c.Name()] = c
	}
	static := fstest.MapFS{"index.html": {Data: []byte("<html></html>")}}
	topo := topology.NewResolver()
	cfg.Tenant.DataDir = t.TempDir()
	p, err := tenant.New(&cfg.Tenant, clients, nil)
	if err != nil {
		t.Fatal(err)
	}
	return New(cfg, clients, metrics.NewPoller(nil, topo, cfg.Metrics), topo, static, p).Handler(), f, p
}

func do(h http.Handler, method, path, user, pass, body string, hdr map[string]string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	r.Host = "localhost"
	if user != "" {
		r.SetBasicAuth(user, pass)
	}
	for k, v := range hdr {
		r.Header.Set(k, v)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

var csrf = map[string]string{"X-Clickview-Request": "1"}

const q = "/api/clusters/c1/query"

func TestCSRFAndHost(t *testing.T) {
	h, f := testServer(t, "")
	drop := `{"sql":"DROP TABLE t"}`
	if w := do(h, "POST", q, "", "", drop, nil); w.Code != 403 {
		t.Fatalf("without CSRF header: got %d", w.Code)
	}
	if w := do(h, "POST", q, "", "", drop, map[string]string{"X-Clickview-Request": "1", "Sec-Fetch-Site": "cross-site"}); w.Code != 403 {
		t.Fatalf("cross-site: got %d", w.Code)
	}
	if w := do(h, "POST", q, "", "", drop, map[string]string{"X-Clickview-Request": "1", "Origin": "https://evil.example"}); w.Code != 403 {
		t.Fatalf("cross-origin: got %d", w.Code)
	}
	if n := len(f.seen()); n != 0 {
		t.Fatalf("nothing should have reached ClickHouse, got %v", f.seen())
	}
	if w := do(h, "POST", q, "", "", drop, csrf); w.Code != 200 {
		t.Fatalf("same-origin write without auth (local admin): got %d %s", w.Code, w.Body)
	}
	r := httptest.NewRequest("GET", "/api/config", nil)
	r.Host = "evil.example:8080"
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != http.StatusMisdirectedRequest {
		t.Fatalf("rebinding Host: got %d", w.Code)
	}
	// Probes call /healthz by IP address: no Host check there.
	r = httptest.NewRequest("GET", "/healthz", nil)
	r.Host = "10.1.2.3:8080"
	w = httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 200 || w.Body.String() != "ok\n" || w.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("/healthz by IP: got %d %q %q", w.Code, w.Body, w.Header().Get("Cache-Control"))
	}
}

func TestReadsAreReadonly(t *testing.T) {
	h, f := testServer(t, "")
	do(h, "POST", q, "", "", `{"sql":"SELECT 1"}`, csrf)
	do(h, "POST", q, "", "", `{"sql":"OPTIMIZE TABLE t"}`, csrf)
	got := f.seen()
	if len(got) != 2 || got[0] != "readonly=2 SELECT 1" || got[1] != "readonly= OPTIMIZE TABLE t" {
		t.Fatalf("reads must carry readonly=2 and writes must not: %v", got)
	}
	if w := do(h, "POST", q, "", "", `{"sql":"SELECT 1; DROP TABLE t"}`, csrf); w.Code != 400 {
		t.Fatalf("two statements: got %d", w.Code)
	}
}

func TestReadOnlyCluster(t *testing.T) {
	h, f := testServer(t, "")
	if w := do(h, "POST", "/api/clusters/ro/query", "", "", `{"sql":"TRUNCATE TABLE t"}`, csrf); w.Code != 403 {
		t.Errorf("write on read_only cluster: got %d", w.Code)
	}
	if w := do(h, "POST", "/api/clusters/ro/queries/kill", "", "", `{"query_id":"q1"}`, csrf); w.Code != 403 {
		t.Errorf("kill on read_only cluster: got %d", w.Code)
	}
	if len(f.seen()) != 0 {
		t.Errorf("nothing should have reached ClickHouse, got %v", f.seen())
	}
}

func TestBodyLimit(t *testing.T) {
	h, f := testServer(t, "server:\n  max_body_mb: 1\n")
	if w := do(h, "POST", q, "", "", `{"sql":"SELECT '`+strings.Repeat("x", 2<<20)+`'"}`, csrf); w.Code != http.StatusRequestEntityTooLarge || len(f.seen()) != 0 {
		t.Fatalf("oversized body: got %d, calls %d", w.Code, len(f.seen()))
	}
}

func TestHeaders(t *testing.T) {
	h, _ := testServer(t, "")
	w := do(h, "POST", q, "", "", `{"sql":"SELECT 1"}`, csrf)
	for _, k := range []string{"Content-Security-Policy", "X-Content-Type-Options", "X-Frame-Options", "Referrer-Policy"} {
		if w.Header().Get(k) == "" {
			t.Errorf("missing %s", k)
		}
	}
	if ct := w.Header().Get("Content-Type"); ct != "application/json" {
		t.Errorf("content type %q", ct)
	}
	if w.Header().Get("Cache-Control") != "no-store" {
		t.Error("API responses must not be cached")
	}
}

const usersYAML = `auth:
  users:
    - {username: boss, password: "boss-password-123", role: admin}
    - {username: help, password: "help-password-123", role: operator}
    - {username: look, password: "look-password-123", role: viewer}
`

func TestRolesEndToEnd(t *testing.T) {
	h, f := testServer(t, usersYAML)
	if w := do(h, "GET", "/api/config", "", "", "", nil); w.Code != 401 {
		t.Fatalf("no login: got %d", w.Code)
	}
	if w := do(h, "GET", "/api/config", "look", "look-password-123", "", nil); w.Code != 200 || !strings.Contains(w.Body.String(), `"role":"viewer"`) {
		t.Fatalf("viewer config: %d %s", w.Code, w.Body)
	}
	cases := []struct {
		user, path, body string
		want             int
	}{
		{"look", q, `{"sql":"SELECT 1"}`, 200},
		{"look", q, `{"sql":"KILL QUERY WHERE query_id='q1'"}`, 403},
		{"look", "/api/clusters/c1/queries/kill", `{"query_id":"q1"}`, 403},
		{"help", "/api/clusters/c1/queries/kill", `{"query_id":"q1"}`, 200},
		{"help", q, `{"sql":"SYSTEM FLUSH LOGS"}`, 200},
		{"help", q, `{"sql":"DROP TABLE t"}`, 403},
		{"boss", q, `{"sql":"DROP TABLE t"}`, 200},
	}
	for _, c := range cases {
		if w := do(h, "POST", c.path, c.user, c.user+"-password-123", c.body, csrf); w.Code != c.want {
			t.Errorf("%s %s %s: got %d, want %d (%s)", c.user, c.path, c.body, w.Code, c.want, w.Body)
		}
	}
	want := "readonly=2 SELECT 1|readonly= KILL QUERY WHERE query_id = 'q1' ASYNC|readonly= SYSTEM FLUSH LOGS|readonly= DROP TABLE t"
	if got := strings.Join(f.seen(), "|"); got != want {
		t.Errorf("ClickHouse saw\n%s\nwant\n%s", got, want)
	}
}

func TestLoginRateLimit(t *testing.T) {
	h, _ := testServer(t, usersYAML)
	for i := 0; i < maxFails; i++ {
		do(h, "GET", "/api/config", "look", "nope-nope-nope", "", nil)
	}
	if w := do(h, "GET", "/api/config", "look", "look-password-123", "", nil); w.Code != http.StatusTooManyRequests {
		t.Fatalf("after %d failures even the right password should wait: got %d", maxFails, w.Code)
	}
}

func TestProtectMetrics(t *testing.T) {
	h, _ := testServer(t, strings.Replace(usersYAML, "auth:\n", "auth:\n  protect_metrics: true\n", 1))
	if w := do(h, "GET", "/metrics", "", "", "", nil); w.Code != 401 {
		t.Errorf("protected /metrics without login: %d", w.Code)
	}
	if w := do(h, "GET", "/healthz", "", "", "", nil); w.Code != 200 {
		t.Errorf("/healthz must stay open: %d", w.Code)
	}
}
