package server

import (
	"net/http/httptest"
	"strings"
	"testing"
)

func TestPprofHandler(t *testing.T) {
	h := PprofHandler()
	for _, p := range []string{"/debug/pprof/", "/debug/pprof/goroutine?debug=1", "/debug/pprof/heap?debug=1", "/debug/pprof/cmdline"} {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest("GET", p, nil))
		if w.Code != 200 {
			t.Errorf("%s: %d", p, w.Code)
		}
	}
}

func TestPprofNotOnMainHandler(t *testing.T) {
	h, _ := testServer(t, "")
	w := do(h, "GET", "/debug/pprof/", "", "", "", nil)
	if w.Code == 200 && strings.Contains(w.Body.String(), "goroutine") {
		t.Fatal("pprof must not be served on the UI listener")
	}
}
