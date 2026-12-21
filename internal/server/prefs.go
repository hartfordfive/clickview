package server

import (
	"net/http"
)

// Preferences: what each user's browser remembers (page choices, console
// tabs and history, Explore's dynamic fields…), saved in the storage
// backend under the user's name so it follows them to any browser.
// Without auth: every visitor shares the "local" user.

func (s *Server) prefsRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/prefs", s.handlePrefs)
	mux.HandleFunc("PATCH /api/prefs", s.handlePrefsSave)
}

func (s *Server) handlePrefs(w http.ResponseWriter, r *http.Request) {
	u := displayName(userFrom(r))
	_, saved := s.tenant.Prefs.Get(u)
	writeJSON(w, 200, map[string]any{"user": u, "saved": saved, "values": s.tenant.PrefsOf(u), "storage": s.tenant.Store.Kind()})
}

// handlePrefsSave takes {"set": {"clickview.key": "value" | null}, "replace": false}.
// null deletes the key; replace drops every key not listed.
func (s *Server) handlePrefsSave(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Set     map[string]*string `json:"set"`
		Replace bool               `json:"replace"`
	}
	if !s.readBody(w, r, &in) {
		return
	}
	if err := s.tenant.SetPrefs(displayName(userFrom(r)), in.Set, in.Replace); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
