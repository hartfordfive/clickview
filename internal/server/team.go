package server

import (
	"context"
	"encoding/csv"
	"net/http"
	"slices"
	"strconv"
	"sync"
	"time"

	"clickview/internal/config"
	"clickview/internal/team"
)

// Routes of the team features (alerts, shared views and dashboards,
// reports, the audit log and the fleet page). They are free for everyone.
func (s *Server) teamRoutes(mux *http.ServeMux) {
	alerts := func(h http.HandlerFunc) http.Handler { return h }
	views, reports := alerts, alerts

	mux.Handle("GET /api/alerts", alerts(s.handleAlerts))
	mux.Handle("POST /api/alerts", alerts(s.handleAlertSave))
	mux.Handle("PUT /api/alerts/{id}", alerts(s.handleAlertSave))
	mux.Handle("DELETE /api/alerts/{id}", alerts(s.handleAlertDelete))
	mux.Handle("POST /api/alerts/preview", alerts(s.handleAlertPreview))
	mux.Handle("POST /api/alerts/{id}/test-notify", alerts(s.handleAlertTestNotify))

	mux.Handle("GET /api/views", views(s.handleViews))
	mux.Handle("POST /api/views", views(s.handleViewSave))
	mux.Handle("PUT /api/views/{id}", views(s.handleViewSave))
	mux.Handle("DELETE /api/views/{id}", views(s.handleViewDelete))
	mux.Handle("GET /api/dashboards", views(s.handleDashboards))
	mux.Handle("POST /api/dashboards", views(s.handleDashboardSave))
	mux.Handle("PUT /api/dashboards/{id}", views(s.handleDashboardSave))
	mux.Handle("DELETE /api/dashboards/{id}", views(s.handleDashboardDelete))

	mux.Handle("GET /api/reports", reports(s.handleReports))
	mux.Handle("POST /api/reports", reports(s.handleReportSave))
	mux.Handle("PUT /api/reports/{id}", reports(s.handleReportSave))
	mux.Handle("DELETE /api/reports/{id}", reports(s.handleReportDelete))
	mux.Handle("POST /api/reports/{id}/run", reports(s.handleReportRun))

	mux.HandleFunc("GET /api/audit", s.handleAudit)
	mux.HandleFunc("GET /api/fleet", s.handleFleet)
}

// ---- audit ----

// audit records one event: always in the server log (as before), and in
// the searchable audit log.
func (s *Server) audit(r *http.Request, cluster, action, target, outcome, msg string) {
	u := userFrom(r)
	name := displayName(u)
	s.team.Record(team.Event{User: name, Role: u.Role, Remote: clientIP(r), Cluster: cluster, Action: action, Target: target, Outcome: outcome, Message: msg})
}

func displayName(u sessionUser) string {
	if u.Name == "" {
		return "local"
	}
	return u.Name
}

func (s *Server) handleAudit(w http.ResponseWriter, r *http.Request) {
	if userFrom(r).Role != config.RoleAdmin {
		writeErr(w, http.StatusForbidden, "only admins can read the audit log")
		return
	}
	q := r.URL.Query()
	f := team.Filter{User: q.Get("user"), Cluster: q.Get("cluster"), Action: q.Get("action"), Outcome: q.Get("outcome"), Text: q.Get("text")}
	f.Limit, _ = strconv.Atoi(q.Get("limit"))
	for k, dst := range map[string]*time.Time{"from": &f.From, "to": &f.To} {
		if v := q.Get(k); v != "" {
			t, err := time.Parse(time.RFC3339, v)
			if err != nil {
				writeErr(w, http.StatusBadRequest, k+" must be an RFC 3339 time, e.g. 2026-11-29T08:00:00Z")
				return
			}
			*dst = t
		}
	}
	evs, err := s.team.Audit.Search(f)
	if evs == nil {
		evs = []team.Event{}
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "read audit log: "+err.Error())
		return
	}
	s.audit(r, "", "audit.read", q.Encode(), "ok", "")
	if q.Get("format") == "csv" {
		w.Header().Set("Content-Type", "text/csv; charset=utf-8")
		w.Header().Set("Content-Disposition", `attachment; filename="clickview-audit.csv"`)
		cw := csv.NewWriter(w)
		cw.Write([]string{"time", "user", "role", "remote", "cluster", "action", "target", "outcome", "message"})
		for _, e := range evs {
			cw.Write([]string{e.Time.Format(time.RFC3339), e.User, e.Role, e.Remote, e.Cluster, e.Action, e.Target, e.Outcome, e.Message})
		}
		cw.Flush()
		return
	}
	writeJSON(w, 200, map[string]any{"events": evs, "retention_days": s.cfg.Team.Audit.RetentionDays})
}

// ---- who may change what ----

// mayCreate: viewers can save views and dashboards; alerts and reports
// send messages and run unattended, so they need an operator or admin.
func mayCreate(u sessionUser, operatorOnly bool) bool {
	return !operatorOnly || u.Role == config.RoleAdmin || u.Role == config.RoleOperator
}

// mayEdit: the owner, or any admin.
func mayEdit(u sessionUser, owner string) bool {
	return u.Role == config.RoleAdmin || displayName(u) == owner
}

// ---- alerts ----

func (s *Server) handleAlerts(w http.ResponseWriter, r *http.Request) {
	rules := s.team.Alerts.List()
	states := map[string]team.AlertState{}
	for _, st := range s.team.AlertState.List() {
		states[st.RuleID] = st
	}
	hist := s.team.AlertLog.List()
	slices.Reverse(hist)
	writeJSON(w, 200, map[string]any{"rules": rules, "states": states, "history": hist[:min(len(hist), 200)], "channels": s.team.Notifier.Channels()})
}

func (s *Server) handleAlertSave(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	var in team.AlertRule
	if !s.readBody(w, r, &in) {
		return
	}
	now := time.Now().UTC()
	action := "alert.create"
	if id := r.PathValue("id"); id != "" {
		old, ok := s.team.Alerts.Get(id)
		if !ok {
			writeErr(w, http.StatusNotFound, "no such alert")
			return
		}
		if !mayEdit(u, old.Owner) {
			writeErr(w, http.StatusForbidden, "only "+old.Owner+" or an admin can change this alert")
			return
		}
		in.ID, in.Owner, in.Created, action = id, old.Owner, old.Created, "alert.update"
	} else {
		if !mayCreate(u, true) {
			writeErr(w, http.StatusForbidden, "viewers cannot create alerts")
			return
		}
		in.ID, in.Owner, in.Created = team.NewID("al"), displayName(u), now
	}
	in.Updated = now
	if err := s.team.ValidateAlert(&in); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	if err := s.team.Alerts.Put(in); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.audit(r, in.Cluster, action, in.Name, "ok", "")
	writeJSON(w, 200, in)
}

func (s *Server) handleAlertDelete(w http.ResponseWriter, r *http.Request) {
	old, ok := s.team.Alerts.Get(r.PathValue("id"))
	if !ok {
		writeErr(w, http.StatusNotFound, "no such alert")
		return
	}
	if !mayEdit(userFrom(r), old.Owner) {
		writeErr(w, http.StatusForbidden, "only "+old.Owner+" or an admin can delete this alert")
		return
	}
	s.team.Alerts.Delete(old.ID)
	s.team.AlertState.Delete(old.ID)
	s.audit(r, old.Cluster, "alert.delete", old.Name, "ok", "")
	writeJSON(w, 200, map[string]any{"deleted": old.ID})
}

// handleAlertPreview runs a rule's query once, for the editor's "Test" button.
func (s *Server) handleAlertPreview(w http.ResponseWriter, r *http.Request) {
	var in team.AlertRule
	if !s.readBody(w, r, &in) {
		return
	}
	if err := team.CheckReadSQL(in.SQL); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	v, err := s.team.Evaluate(r.Context(), in)
	if err != nil {
		writeJSON(w, 200, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, 200, map[string]any{"value": v, "would_fire": team.Breached(v, in.Op, in.Threshold)})
}

func (s *Server) handleAlertTestNotify(w http.ResponseWriter, r *http.Request) {
	rule, ok := s.team.Alerts.Get(r.PathValue("id"))
	if !ok {
		writeErr(w, http.StatusNotFound, "no such alert")
		return
	}
	if !mayCreate(userFrom(r), true) {
		writeErr(w, http.StatusForbidden, "viewers cannot send test notifications")
		return
	}
	err := s.team.Notifier.Send(r.Context(), rule.Channels, team.Message{Kind: "alert.firing", Title: "[TEST] " + rule.Name + " on " + rule.Cluster,
		Text: "This is a test notification from clickview.", DedupKey: "clickview-test-" + rule.ID,
		Fields: map[string]any{"rule": "[TEST] " + rule.Name, "cluster": rule.Cluster, "rule_id": "test-" + rule.ID}})
	s.audit(r, rule.Cluster, "alert.test", rule.Name, outcomeOf(err), errText(err))
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"sent": rule.Channels})
}

// ---- views and dashboards ----

func visible(u sessionUser, owner string, shared bool) bool {
	return shared || displayName(u) == owner || u.Role == config.RoleAdmin
}

func (s *Server) handleViews(w http.ResponseWriter, r *http.Request) {
	u, cl := userFrom(r), r.URL.Query().Get("cluster")
	out := []team.View{}
	for _, v := range s.team.Views.List() {
		if visible(u, v.Owner, v.Shared) && (cl == "" || v.Cluster == cl) {
			out = append(out, v)
		}
	}
	writeJSON(w, 200, map[string]any{"views": out})
}

func (s *Server) handleViewSave(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	var in team.View
	if !s.readBody(w, r, &in) {
		return
	}
	now, action := time.Now().UTC(), "view.create"
	if id := r.PathValue("id"); id != "" {
		old, ok := s.team.Views.Get(id)
		if !ok {
			writeErr(w, http.StatusNotFound, "no such view")
			return
		}
		if !mayEdit(u, old.Owner) {
			writeErr(w, http.StatusForbidden, "only "+old.Owner+" or an admin can change this view")
			return
		}
		in.ID, in.Owner, in.Created, action = id, old.Owner, old.Created, "view.update"
	} else {
		in.ID, in.Owner, in.Created = team.NewID("vw"), displayName(u), now
	}
	in.Updated = now
	if err := s.team.ValidateView(&in); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	if err := s.team.Views.Put(in); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.audit(r, in.Cluster, action, in.Name, "ok", "")
	writeJSON(w, 200, in)
}

func (s *Server) handleViewDelete(w http.ResponseWriter, r *http.Request) {
	old, ok := s.team.Views.Get(r.PathValue("id"))
	if !ok {
		writeErr(w, http.StatusNotFound, "no such view")
		return
	}
	if !mayEdit(userFrom(r), old.Owner) {
		writeErr(w, http.StatusForbidden, "only "+old.Owner+" or an admin can delete this view")
		return
	}
	s.team.Views.Delete(old.ID)
	s.audit(r, old.Cluster, "view.delete", old.Name, "ok", "")
	writeJSON(w, 200, map[string]any{"deleted": old.ID})
}

func (s *Server) handleDashboards(w http.ResponseWriter, r *http.Request) {
	u, cl := userFrom(r), r.URL.Query().Get("cluster")
	out := []team.Dashboard{}
	for _, d := range s.team.Dashboards.List() {
		if visible(u, d.Owner, d.Shared) && (cl == "" || d.Cluster == cl) {
			out = append(out, d)
		}
	}
	writeJSON(w, 200, map[string]any{"dashboards": out})
}

func (s *Server) handleDashboardSave(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	var in team.Dashboard
	if !s.readBody(w, r, &in) {
		return
	}
	now, action := time.Now().UTC(), "dashboard.create"
	if id := r.PathValue("id"); id != "" {
		old, ok := s.team.Dashboards.Get(id)
		if !ok {
			writeErr(w, http.StatusNotFound, "no such dashboard")
			return
		}
		if !mayEdit(u, old.Owner) {
			writeErr(w, http.StatusForbidden, "only "+old.Owner+" or an admin can change this dashboard")
			return
		}
		in.ID, in.Owner, in.Created, action = id, old.Owner, old.Created, "dashboard.update"
	} else {
		in.ID, in.Owner, in.Created = team.NewID("db"), displayName(u), now
	}
	in.Updated = now
	if err := s.team.ValidateDashboard(&in); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	if err := s.team.Dashboards.Put(in); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.audit(r, in.Cluster, action, in.Name, "ok", "")
	writeJSON(w, 200, in)
}

func (s *Server) handleDashboardDelete(w http.ResponseWriter, r *http.Request) {
	old, ok := s.team.Dashboards.Get(r.PathValue("id"))
	if !ok {
		writeErr(w, http.StatusNotFound, "no such dashboard")
		return
	}
	if !mayEdit(userFrom(r), old.Owner) {
		writeErr(w, http.StatusForbidden, "only "+old.Owner+" or an admin can delete this dashboard")
		return
	}
	s.team.Dashboards.Delete(old.ID)
	s.audit(r, old.Cluster, "dashboard.delete", old.Name, "ok", "")
	writeJSON(w, 200, map[string]any{"deleted": old.ID})
}

// ---- reports ----

func (s *Server) handleReports(w http.ResponseWriter, r *http.Request) {
	list := s.team.Reports.List()
	for i := range list {
		from := list[i].LastRun
		if from.IsZero() {
			from = list[i].Updated
		}
		if list[i].Enabled {
			list[i].NextRun = list[i].Schedule.Next(from)
		}
	}
	writeJSON(w, 200, map[string]any{"reports": list, "channels": s.team.Notifier.Channels()})
}

func (s *Server) handleReportSave(w http.ResponseWriter, r *http.Request) {
	u := userFrom(r)
	var in team.Report
	if !s.readBody(w, r, &in) {
		return
	}
	now, action := time.Now().UTC(), "report.create"
	if id := r.PathValue("id"); id != "" {
		old, ok := s.team.Reports.Get(id)
		if !ok {
			writeErr(w, http.StatusNotFound, "no such report")
			return
		}
		if !mayEdit(u, old.Owner) {
			writeErr(w, http.StatusForbidden, "only "+old.Owner+" or an admin can change this report")
			return
		}
		in.ID, in.Owner, in.Created, action = id, old.Owner, old.Created, "report.update"
		in.LastRun, in.LastStatus, in.LastError, in.LastRows = old.LastRun, old.LastStatus, old.LastError, old.LastRows
	} else {
		if !mayCreate(u, true) {
			writeErr(w, http.StatusForbidden, "viewers cannot create reports")
			return
		}
		in.ID, in.Owner, in.Created = team.NewID("rp"), displayName(u), now
	}
	in.Updated, in.NextRun = now, time.Time{}
	if err := s.team.ValidateReport(&in); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	if err := s.team.Reports.Put(in); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.audit(r, in.Cluster, action, in.Name, "ok", "")
	writeJSON(w, 200, in)
}

func (s *Server) handleReportDelete(w http.ResponseWriter, r *http.Request) {
	old, ok := s.team.Reports.Get(r.PathValue("id"))
	if !ok {
		writeErr(w, http.StatusNotFound, "no such report")
		return
	}
	if !mayEdit(userFrom(r), old.Owner) {
		writeErr(w, http.StatusForbidden, "only "+old.Owner+" or an admin can delete this report")
		return
	}
	s.team.Reports.Delete(old.ID)
	s.audit(r, old.Cluster, "report.delete", old.Name, "ok", "")
	writeJSON(w, 200, map[string]any{"deleted": old.ID})
}

func (s *Server) handleReportRun(w http.ResponseWriter, r *http.Request) {
	rep, ok := s.team.Reports.Get(r.PathValue("id"))
	if !ok {
		writeErr(w, http.StatusNotFound, "no such report")
		return
	}
	if !mayCreate(userFrom(r), true) {
		writeErr(w, http.StatusForbidden, "viewers cannot send reports")
		return
	}
	err := s.team.RunReport(r.Context(), rep)
	s.audit(r, rep.Cluster, "report.run", rep.Name, outcomeOf(err), errText(err))
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	rep, _ = s.team.Reports.Get(rep.ID)
	writeJSON(w, 200, rep)
}

// ---- fleet ----

func (s *Server) handleFleet(w http.ResponseWriter, r *http.Request) {
	out := make([]team.FleetRow, len(s.cfg.Clusters))
	var wg sync.WaitGroup
	for i := range s.cfg.Clusters {
		c := s.clients[s.cfg.Clusters[i].Name]
		wg.Add(1)
		go func() {
			defer wg.Done()
			ctx, cancel := context.WithTimeout(r.Context(), 25*time.Second)
			defer cancel()
			remote, nodes := "", 1
			if topo, err := s.topo.Get(ctx, c); err == nil {
				remote, nodes = topo.Cluster, max(len(topo.Nodes), 1)
			}
			out[i] = team.Fleet(ctx, c, remote, nodes)
		}()
	}
	wg.Wait()
	writeJSON(w, 200, map[string]any{"clusters": out, "fetched_at": time.Now().UnixMilli()})
}

func outcomeOf(err error) string {
	if err != nil {
		return "error"
	}
	return "ok"
}

func errText(err error) string {
	if err != nil {
		return err.Error()
	}
	return ""
}
