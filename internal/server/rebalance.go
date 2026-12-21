package server

import (
	"fmt"
	"log/slog"
	"net/http"
	"sync"
	"time"

	"clickview/internal/ch"
	"clickview/internal/rebalance"
	"clickview/internal/sqlguard"
	"clickview/internal/tenant"
)

// rebalanceState keeps proposed plans (so a job runs exactly what was
// approved) and the jobs of each cluster.
type rebalanceState struct {
	mu    sync.Mutex
	plans map[string]*rebalance.TablePlan
	jobs  map[string]*rebalance.Job // latest job per cluster
}

// planTTL: an approved plan must be started within this time, after
// which it is likely stale (merges, inserts) and must be made again.
const planTTL = time.Hour

func newRebalanceState() *rebalanceState {
	return &rebalanceState{plans: map[string]*rebalance.TablePlan{}, jobs: map[string]*rebalance.Job{}}
}

func (s *Server) rebalanceRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/clusters/{cluster}/rebalance/schema", s.handleSchemaCheck)
	mux.HandleFunc("POST /api/clusters/{cluster}/rebalance/schema/apply", s.handleSchemaApply)
	mux.HandleFunc("GET /api/clusters/{cluster}/rebalance/tables", s.handleBalanceTables)
	mux.HandleFunc("POST /api/clusters/{cluster}/rebalance/plan", s.handleBalancePlan)
	mux.HandleFunc("GET /api/clusters/{cluster}/rebalance/job", s.handleBalanceJob)
	mux.HandleFunc("POST /api/clusters/{cluster}/rebalance/job", s.handleBalanceStart)
	mux.HandleFunc("POST /api/clusters/{cluster}/rebalance/job/cancel", s.handleBalanceCancel)
}

// connect reaches every node of the cluster directly.
func (s *Server) rebalanceConnect(w http.ResponseWriter, r *http.Request, c *ch.Client) (*rebalance.Cluster, bool) {
	topo, err := s.topo.Get(r.Context(), c)
	if err != nil {
		writeCHErr(w, err)
		return nil, false
	}
	cl, err := rebalance.Connect(r.Context(), c, topo)
	if err != nil {
		writeErr(w, http.StatusConflict, err.Error())
		return nil, false
	}
	return cl, true
}

// mayChange: copying schemas and moving parts are admin actions.
func (s *Server) mayRebalance(w http.ResponseWriter, r *http.Request, c *ch.Client, what string) bool {
	u := userFrom(r)
	if !permitted(u.Role, c.Config().ReadOnly, sqlguard.Write) {
		s.audit(r, c.Name(), "rebalance."+what, "", "refused", refused(u, c, what))
		writeErr(w, http.StatusForbidden, refused(u, c, what))
		return false
	}
	return true
}

func (s *Server) handleSchemaCheck(w http.ResponseWriter, r *http.Request) {
	c, ok := s.client(w, r)
	if !ok {
		return
	}
	cl, ok := s.rebalanceConnect(w, r, c)
	if !ok {
		return
	}
	rep, err := rebalance.CheckSchema(r.Context(), cl)
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	writeJSON(w, 200, rep)
}

func (s *Server) handleSchemaApply(w http.ResponseWriter, r *http.Request) {
	c, ok := s.client(w, r)
	if !ok || !s.mayRebalance(w, r, c, "schema") {
		return
	}
	var req struct {
		IDs []string `json:"ids"`
	}
	if !s.readBody(w, r, &req) {
		return
	}
	if len(req.IDs) == 0 {
		writeErr(w, http.StatusBadRequest, "choose at least one statement")
		return
	}
	cl, ok := s.rebalanceConnect(w, r, c)
	if !ok {
		return
	}
	// Check again now: only statements that are still needed, and exactly
	// as shown (an id is a hash of node + statement), are run.
	rep, err := rebalance.CheckSchema(r.Context(), cl)
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	ids := map[string]bool{}
	for _, id := range req.IDs {
		ids[id] = true
	}
	results := rebalance.ApplySchema(r.Context(), cl, rep, ids)
	byID := map[string]rebalance.Missing{}
	for _, m := range rep.Missing {
		byID[m.ID] = m
	}
	found := map[string]bool{}
	for _, res := range results {
		found[res.ID] = true
		m := byID[res.ID]
		obj := m.Database
		if m.Name != "" {
			obj += "." + m.Name
		}
		s.audit(r, c.Name(), "rebalance.schema", obj+" on "+m.Host, outcomeOf(errOf(res.Error)), res.Error)
	}
	for id := range ids {
		if !found[id] {
			results = append(results, rebalance.ApplyResult{ID: id, Error: "no longer needed, or changed since the check: check again"})
		}
	}
	slog.Info("audit: rebalance schema", "user", userFrom(r).Name, "cluster", c.Name(), "statements", len(results), "remote", clientIP(r))
	writeJSON(w, 200, map[string]any{"results": results})
}

type errString string

func (e errString) Error() string { return string(e) }

func errOf(msg string) error {
	if msg == "" {
		return nil
	}
	return errString(msg)
}

func (s *Server) handleBalanceTables(w http.ResponseWriter, r *http.Request) {
	c, ok := s.client(w, r)
	if !ok {
		return
	}
	cl, ok := s.rebalanceConnect(w, r, c)
	if !ok {
		return
	}
	writeJSON(w, 200, rebalance.Tables(r.Context(), cl))
}

func (s *Server) handleBalancePlan(w http.ResponseWriter, r *http.Request) {
	c, ok := s.client(w, r)
	if !ok {
		return
	}
	var req struct {
		Database string            `json:"database"`
		Table    string            `json:"table"`
		Options  rebalance.Options `json:"options"`
	}
	if !s.readBody(w, r, &req) {
		return
	}
	if req.Database == "" || req.Table == "" {
		writeErr(w, http.StatusBadRequest, "database and table are required")
		return
	}
	cl, ok := s.rebalanceConnect(w, r, c)
	if !ok {
		return
	}
	tp, err := rebalance.PlanTable(r.Context(), cl, req.Database, req.Table, req.Options)
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	tp.CreatedBy = displayName(userFrom(r))
	st := s.rb
	st.mu.Lock()
	for id, p := range st.plans {
		if time.Since(p.CreatedAt) > planTTL {
			delete(st.plans, id)
		}
	}
	st.plans[tp.ID] = tp
	st.mu.Unlock()
	writeJSON(w, 200, map[string]any{"plan": tp, "runnable": tp.Runnable(), "nodes": cl.Nodes})
}

func (s *Server) handleBalanceJob(w http.ResponseWriter, r *http.Request) {
	c, ok := s.client(w, r)
	if !ok {
		return
	}
	s.rb.mu.Lock()
	j := s.rb.jobs[c.Name()]
	s.rb.mu.Unlock()
	if j == nil {
		writeJSON(w, 200, map[string]any{"job": nil})
		return
	}
	snap := j.Snapshot()
	writeJSON(w, 200, map[string]any{"job": &snap})
}

func (s *Server) handleBalanceStart(w http.ResponseWriter, r *http.Request) {
	c, ok := s.client(w, r)
	if !ok || !s.mayRebalance(w, r, c, "moving parts") {
		return
	}
	var req struct {
		PlanID string `json:"plan_id"`
	}
	if !s.readBody(w, r, &req) {
		return
	}
	st := s.rb
	st.mu.Lock()
	tp := st.plans[req.PlanID]
	cur := st.jobs[c.Name()]
	st.mu.Unlock()
	switch {
	case tp == nil || tp.Cluster == "" || time.Since(tp.CreatedAt) > planTTL:
		writeErr(w, http.StatusConflict, "this plan has expired (plans are kept for an hour): make it again")
		return
	case cur != nil && cur.Running():
		writeErr(w, http.StatusConflict, "a rebalance job is already running on this cluster")
		return
	}
	cl, ok := s.rebalanceConnect(w, r, c)
	if !ok {
		return
	}
	if cl.Name != tp.Cluster {
		writeErr(w, http.StatusConflict, "the plan was made for remote cluster "+tp.Cluster+", but clickview now uses "+cl.Name)
		return
	}
	u := userFrom(r)
	name, remote, cluster := displayName(u), clientIP(r), c.Name()
	audit := func(action, target, outcome, msg string) {
		s.tenant.Record(tenant.Event{User: name, Role: u.Role, Remote: remote, Cluster: cluster, Action: action, Target: target, Outcome: outcome, Message: msg})
	}
	j, err := rebalance.Start(cl, tp, name, audit)
	if err != nil {
		writeErr(w, http.StatusConflict, err.Error())
		return
	}
	st.mu.Lock()
	st.jobs[c.Name()] = j
	delete(st.plans, tp.ID)
	st.mu.Unlock()
	target := tp.Database + "." + tp.Table
	audit("rebalance.start", target, "ok", fmt.Sprintf("%d part moves, %d bytes", len(tp.Proposal.Moves), tp.Proposal.MoveBytes))
	slog.Info("audit: rebalance start", "user", name, "cluster", cluster, "table", target, "moves", len(tp.Proposal.Moves), "remote", remote)
	snap := j.Snapshot()
	writeJSON(w, 200, map[string]any{"job": &snap})
}

func (s *Server) handleBalanceCancel(w http.ResponseWriter, r *http.Request) {
	c, ok := s.client(w, r)
	if !ok || !s.mayRebalance(w, r, c, "moving parts") {
		return
	}
	s.rb.mu.Lock()
	j := s.rb.jobs[c.Name()]
	s.rb.mu.Unlock()
	if j == nil || !j.Running() {
		writeErr(w, http.StatusConflict, "no rebalance job is running")
		return
	}
	j.RequestCancel()
	s.audit(r, c.Name(), "rebalance.cancel", j.Database+"."+j.Table, "ok", "")
	writeJSON(w, 200, map[string]any{"cancel_requested": true})
}
