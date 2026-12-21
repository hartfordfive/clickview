package server

import (
	"encoding/json"
	"fmt"
	"net/http"
	"testing"

	"clickview/internal/tenant"
)

func TestDashboardLayout(t *testing.T) {
	h, _, p := testServerPro(t, users)
	body := `{"name":"health","cluster":"c1","shared":true,"panels":[
		{"title":"A","kind":"number","sql":"SELECT 1"},
		{"title":"B","kind":"table","sql":"SELECT 2","wide":true},
		{"title":"C","kind":"bars","sql":"SELECT 3"}]}`
	w := do(h, "POST", "/api/dashboards", "vic", "pw-vic-1234567", body, csrf)
	if w.Code != 200 {
		t.Fatalf("create: %d %s", w.Code, w.Body)
	}
	var d tenant.Dashboard
	json.Unmarshal(w.Body.Bytes(), &d)
	a, b, c := d.Panels[0].ID, d.Panels[1].ID, d.Panels[2].ID
	url := "/api/dashboards/" + d.ID + "/layout"
	layout := fmt.Sprintf(`{"panels":[{"id":%q,"wide":true},{"id":%q},{"id":%q}]}`, c, a, b)

	if w := do(h, "PUT", url, "olga", "pw-olga-123456", layout, csrf); w.Code != http.StatusForbidden {
		t.Errorf("another operator rearranged vic's dashboard: %d", w.Code)
	}
	if w := do(h, "PUT", url, "vic", "pw-vic-1234567", layout, csrf); w.Code != 200 {
		t.Fatalf("owner rearrange: %d %s", w.Code, w.Body)
	}
	got, _ := p.Dashboards.Get(d.ID)
	if got.Panels[0].ID != c || got.Panels[1].ID != a || got.Panels[2].ID != b ||
		!got.Panels[0].Wide || got.Panels[2].Wide || got.Panels[0].SQL != "SELECT 3" || got.Owner != "vic" {
		t.Errorf("saved layout: %+v", got)
	}
	// A stale page (a panel missing, unknown or named twice) must not lose a panel.
	for _, bad := range []string{
		fmt.Sprintf(`{"panels":[{"id":%q},{"id":%q}]}`, a, b),
		fmt.Sprintf(`{"panels":[{"id":%q},{"id":%q},{"id":"pn-gone"}]}`, a, b),
		fmt.Sprintf(`{"panels":[{"id":%q},{"id":%q},{"id":%q}]}`, a, a, b),
	} {
		if w := do(h, "PUT", url, "ann", "pw-ann-123456", bad, csrf); w.Code != http.StatusConflict {
			t.Errorf("%s: got %d %s", bad, w.Code, w.Body)
		}
	}
	if got, _ := p.Dashboards.Get(d.ID); len(got.Panels) != 3 || got.Panels[0].ID != c {
		t.Errorf("a refused layout changed the dashboard: %+v", got.Panels)
	}
	if w := do(h, "PUT", "/api/dashboards/nope/layout", "ann", "pw-ann-123456", layout, csrf); w.Code != http.StatusNotFound {
		t.Errorf("unknown dashboard: %d", w.Code)
	}
}
