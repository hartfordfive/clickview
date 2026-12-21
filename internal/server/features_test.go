package server

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"clickview/internal/tenant"
)

const users = `auth:
  users:
    - {username: ann, password: pw-ann-123456, role: admin}
    - {username: olga, password: pw-olga-123456, role: operator}
    - {username: vic, password: pw-vic-1234567, role: viewer}
`

func TestTenantFeaturesAreFree(t *testing.T) {
	h, _ := testServer(t, "") // local admin, no key or setup needed
	for _, path := range []string{"/api/alerts", "/api/views", "/api/dashboards", "/api/reports", "/api/audit", "/api/fleet"} {
		if w := do(h, "GET", path, "", "", "", nil); w.Code != http.StatusOK {
			t.Errorf("%s: got %d %s", path, w.Code, w.Body)
		}
	}
}

func TestAlertsRolesAndValidation(t *testing.T) {
	h, _, p := testServerPro(t, users)
	// No rules and no channels yet: lists must be [] (the UI calls .filter on them), never null.
	if w := do(h, "GET", "/api/alerts", "vic", "pw-vic-1234567", "", nil); w.Code != 200 || strings.Contains(w.Body.String(), "null") {
		t.Errorf("empty alerts: %d %s", w.Code, w.Body)
	}
	rule := `{"name":"Too many parts","cluster":"c1","sql":"SELECT 1","op":">","threshold":0,"every_seconds":60,"enabled":true}`
	if w := do(h, "POST", "/api/alerts", "vic", "pw-vic-1234567", rule, csrf); w.Code != http.StatusForbidden {
		t.Errorf("viewer created an alert: %d", w.Code)
	}
	if w := do(h, "POST", "/api/alerts", "olga", "pw-olga-123456", `{"name":"x","cluster":"c1","sql":"DROP TABLE t","op":">"}`, csrf); w.Code != http.StatusBadRequest {
		t.Errorf("write statement accepted in an alert: %d %s", w.Code, w.Body)
	}
	w := do(h, "POST", "/api/alerts", "olga", "pw-olga-123456", rule, csrf)
	if w.Code != 200 {
		t.Fatalf("operator create: %d %s", w.Code, w.Body)
	}
	var got tenant.AlertRule
	json.Unmarshal(w.Body.Bytes(), &got)
	if got.Owner != "olga" || got.For != 1 || len(p.Alerts.List()) != 1 {
		t.Fatalf("saved rule: %+v", got)
	}
	// Preview runs the query (the fake answers 1): 1 > 0 would fire.
	if w := do(h, "POST", "/api/alerts/preview", "olga", "pw-olga-123456", rule, csrf); !strings.Contains(w.Body.String(), `"would_fire":true`) {
		t.Errorf("preview: %d %s", w.Code, w.Body)
	}
}

func TestViewsAreSharedOrPrivate(t *testing.T) {
	h, _, _ := testServerPro(t, users)
	do(h, "POST", "/api/views", "vic", "pw-vic-1234567", `{"name":"mine","cluster":"c1","table":"otel.logs","shared":false}`, csrf)
	do(h, "POST", "/api/views", "vic", "pw-vic-1234567", `{"name":"tenant errors","cluster":"c1","table":"otel.logs","where":"SeverityText = 'ERROR'","range":"1h","shared":true}`, csrf)
	w := do(h, "GET", "/api/views?cluster=c1", "olga", "pw-olga-123456", "", nil)
	if !strings.Contains(w.Body.String(), "tenant errors") || strings.Contains(w.Body.String(), `"mine"`) {
		t.Errorf("olga should see only the shared view: %s", w.Body)
	}
	if w := do(h, "GET", "/api/views", "vic", "pw-vic-1234567", "", nil); !strings.Contains(w.Body.String(), `"mine"`) {
		t.Errorf("owner should see the private view: %s", w.Body)
	}
}

func TestAuditLogRecordsChanges(t *testing.T) {
	h, _, _ := testServerPro(t, users)
	do(h, "POST", q, "ann", "pw-ann-123456", `{"sql":"ALTER TABLE db.t DELETE WHERE 1"}`, csrf)
	do(h, "POST", q, "vic", "pw-vic-1234567", `{"sql":"DROP TABLE db.t"}`, csrf) // refused
	do(h, "POST", q, "ann", "pw-ann-123456", `{"sql":"SELECT 1"}`, csrf)         // reads are not logged by default
	do(h, "GET", "/api/config", "ann", "wrong", "", nil)                         // failed login

	if w := do(h, "GET", "/api/audit", "olga", "pw-olga-123456", "", nil); w.Code != http.StatusForbidden {
		t.Errorf("operator read the audit log: %d", w.Code)
	}
	w := do(h, "GET", "/api/audit", "ann", "pw-ann-123456", "", nil)
	var out struct{ Events []tenant.Event }
	json.Unmarshal(w.Body.Bytes(), &out)
	if len(out.Events) != 3 {
		t.Fatalf("want 3 events (write, refused, failed login), got %d: %s", len(out.Events), w.Body)
	}
	// Newest first.
	if e := out.Events[0]; e.Action != "login.failed" || e.Outcome != "refused" {
		t.Errorf("newest: %+v", e)
	}
	if e := out.Events[1]; e.User != "vic" || e.Outcome != "refused" {
		t.Errorf("refused drop: %+v", e)
	}
	if e := out.Events[2]; e.User != "ann" || e.Action != "sql.write" || e.Outcome != "ok" || e.Cluster != "c1" {
		t.Errorf("write: %+v", e)
	}
	w = do(h, "GET", "/api/audit?user=vic&format=csv", "ann", "pw-ann-123456", "", nil)
	if lines := strings.Count(w.Body.String(), "\n"); lines != 2 || !strings.HasPrefix(w.Header().Get("Content-Type"), "text/csv") {
		t.Errorf("csv export: %d lines %q", lines, w.Body)
	}
}

func TestFleet(t *testing.T) {
	h, _, _ := testServerPro(t, "")
	w := do(h, "GET", "/api/fleet", "", "", "", nil)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"cluster":"c1"`) || !strings.Contains(w.Body.String(), `"cluster":"ro"`) {
		t.Errorf("fleet: %d %s", w.Code, w.Body)
	}
}

func TestRebalanceChangesNeedAnAdmin(t *testing.T) {
	h, _, _ := testServerPro(t, users)
	for _, path := range []string{"/api/clusters/c1/rebalance/schema/apply", "/api/clusters/c1/rebalance/job", "/api/clusters/c1/rebalance/job/cancel"} {
		for _, u := range [][2]string{{"vic", "pw-vic-1234567"}, {"olga", "pw-olga-123456"}} {
			if w := do(h, "POST", path, u[0], u[1], `{"ids":["x"],"plan_id":"x"}`, csrf); w.Code != http.StatusForbidden {
				t.Errorf("%s by %s: got %d %s", path, u[0], w.Code, w.Body)
			}
		}
	}
	// An admin with a plan id that was never made gets a clear refusal.
	if w := do(h, "POST", "/api/clusters/c1/rebalance/job", "ann", "pw-ann-123456", `{"plan_id":"nope"}`, csrf); w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), "expired") {
		t.Errorf("unknown plan: %d %s", w.Code, w.Body)
	}
	if w := do(h, "GET", "/api/clusters/c1/rebalance/job", "vic", "pw-vic-1234567", "", nil); w.Code != 200 || !strings.Contains(w.Body.String(), `"job":null`) {
		t.Errorf("no job yet: %d %s", w.Code, w.Body)
	}
}
