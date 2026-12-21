// Package server wires the HTTP routes: the embedded UI, a JSON API used by
// the UI (one SQL endpoint plus a few purpose-built ones) and /metrics.
package server

import (
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/prometheus/client_golang/prometheus/promhttp"

	"clickview/internal/ch"
	"clickview/internal/config"
	"clickview/internal/metrics"
	"clickview/internal/queries"
	"clickview/internal/sqlguard"
	"clickview/internal/tenant"
	"clickview/internal/topology"
)

type Server struct {
	cfg     *config.Config
	clients map[string]*ch.Client
	poller  *metrics.Poller
	topo    *topology.Resolver
	static  fs.FS
	tenant  *tenant.Tenant
	rb      *rebalanceState
}

// Version is shown in the UI next to the GitHub link. main sets it at startup.
var Version = "dev"

func New(cfg *config.Config, clients map[string]*ch.Client, poller *metrics.Poller, topo *topology.Resolver, static fs.FS, p *tenant.Tenant) *Server {
	return &Server{cfg: cfg, clients: clients, poller: poller, topo: topo, static: static, tenant: p, rb: newRebalanceState()}
}

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.Handle("GET /metrics", promhttp.HandlerFor(s.poller.Registry(), promhttp.HandlerOpts{}))
	// Liveness probe: no login, no Host check, never cached. GET also answers HEAD.
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		io.WriteString(w, "ok\n")
	})

	mux.HandleFunc("GET /api/config", s.handleConfig)
	mux.HandleFunc("GET /api/clusters/{cluster}/topology", s.handleTopology)
	mux.HandleFunc("POST /api/clusters/{cluster}/query", s.handleQuery)
	mux.HandleFunc("GET /api/clusters/{cluster}/queries", s.handleQueries)
	mux.HandleFunc("POST /api/clusters/{cluster}/queries/kill", s.handleKillQuery)
	mux.HandleFunc("POST /api/clusters/{cluster}/mutations/kill", s.handleKillMutation)
	s.tenantRoutes(mux)
	s.prefsRoutes(mux)
	s.rebalanceRoutes(mux)

	fileServer := http.FileServerFS(s.static)
	mux.Handle("GET /static/", http.StripPrefix("/static/", fileServer))
	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) {
		http.ServeFileFS(w, r, s.static, "index.html")
	})

	return s.instrument(s.guard(s.auth(mux)))
}

// ---- middleware ----

type statusWriter struct {
	http.ResponseWriter
	code int
}

func (w *statusWriter) WriteHeader(c int) { w.code = c; w.ResponseWriter.WriteHeader(c) }

func (s *Server) instrument(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sw := &statusWriter{ResponseWriter: w, code: 200}
		t0 := time.Now()
		next.ServeHTTP(sw, r)
		route := r.Pattern
		if route == "" {
			route = "unmatched"
		}
		metrics.HTTPRequests.WithLabelValues(route, strconv.Itoa(sw.code)).Inc()
		if !strings.HasPrefix(r.URL.Path, "/static/") && r.URL.Path != "/metrics" {
			slog.Debug("http", "method", r.Method, "path", r.URL.Path, "code", sw.code, "dur", time.Since(t0))
		}
	})
}

// ---- helpers ----

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, code int, msg string) {
	writeJSON(w, code, map[string]any{"error": msg})
}

// writeCHErr turns a ClickHouse or transport error into JSON for the UI.
func writeCHErr(w http.ResponseWriter, err error) {
	if e, ok := ch.IsError(err); ok {
		code := e.Status
		if code < 400 {
			code = http.StatusBadGateway
		}
		writeJSON(w, code, map[string]any{"error": e.Message, "code": e.Code, "name": e.Name})
		return
	}
	writeErr(w, http.StatusBadGateway, err.Error())
}

func (s *Server) client(w http.ResponseWriter, r *http.Request) (*ch.Client, bool) {
	c, ok := s.clients[r.PathValue("cluster")]
	if !ok {
		writeErr(w, http.StatusNotFound, "unknown cluster "+r.PathValue("cluster"))
	}
	return c, ok
}

func (s *Server) readBody(w http.ResponseWriter, r *http.Request, v any) bool {
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, int64(s.cfg.Server.MaxBodyMB)<<20))
	if err != nil {
		writeErr(w, http.StatusRequestEntityTooLarge, fmt.Sprintf("request body is larger than server.max_body_mb (%d MB)", s.cfg.Server.MaxBodyMB))
		return false
	}
	if err := json.Unmarshal(body, v); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid JSON body: "+err.Error())
		return false
	}
	return true
}

func refused(u sessionUser, c *ch.Client, what string) string {
	if c.Config().ReadOnly {
		return "cluster " + c.Name() + " is configured read_only"
	}
	return "your role (" + u.Role + ") does not allow " + what
}

// ---- handlers ----

func (s *Server) handleConfig(w http.ResponseWriter, r *http.Request) {
	type cl struct {
		Name          string   `json:"name"`
		Description   string   `json:"description,omitempty"`
		ReadOnly      bool     `json:"read_only"`
		Hosts         []string `json:"hosts"`
		Username      string   `json:"username,omitempty"`
		RemoteCluster string   `json:"remote_cluster,omitempty"`
	}
	u := userFrom(r)
	out := struct {
		User                 string  `json:"user,omitempty"`
		Role                 string  `json:"role"`
		Version              string  `json:"version"`
		Clusters             []cl    `json:"clusters"`
		QueriesRefreshSecond float64 `json:"queries_refresh_seconds"`
		NodesRefreshSeconds  float64 `json:"nodes_refresh_seconds"`
		PartsRefreshSeconds  float64 `json:"parts_refresh_seconds"`
		MergesRefreshSeconds float64 `json:"merges_refresh_seconds"`
		ConsoleMaxRows       int     `json:"console_max_rows"`
	}{
		User: u.Name, Role: u.Role, Version: Version,
		QueriesRefreshSecond: s.cfg.Queries.RefreshInterval.Seconds(),
		NodesRefreshSeconds:  s.cfg.Refresh.Nodes.Seconds(),
		PartsRefreshSeconds:  s.cfg.Refresh.Parts.Seconds(),
		MergesRefreshSeconds: s.cfg.Refresh.Merges.Seconds(),
		ConsoleMaxRows:       s.cfg.Console.MaxRows,
	}
	for _, c := range s.cfg.Clusters {
		hosts := make([]string, 0, len(c.URLs))
		for _, u := range c.URLs {
			if pu, err := url.Parse(u); err == nil {
				pu.User = nil // never leak credentials embedded in URLs
				hosts = append(hosts, pu.String())
			}
		}
		out.Clusters = append(out.Clusters, cl{c.Name, c.Description, c.ReadOnly, hosts, c.Username, c.RemoteCluster})
	}
	writeJSON(w, 200, out)
}

func (s *Server) handleTopology(w http.ResponseWriter, r *http.Request) {
	c, ok := s.client(w, r)
	if !ok {
		return
	}
	info, err := s.topo.Get(r.Context(), c)
	if err != nil {
		writeCHErr(w, err)
		return
	}
	writeJSON(w, 200, info)
}

type queryReq struct {
	SQL string `json:"sql"`
	// Console marks statements typed by a person: they are tagged
	// clickview-console-… (so they show up in the Queries view and can be
	// killed) and capped by console.max_rows / max_execution_time.
	Console bool `json:"console"`
	// QueryID lets the console kill its own running statement.
	QueryID string `json:"query_id,omitempty"`
}

// handleQuery runs one SQL statement after checking the user's role.
func (s *Server) handleQuery(w http.ResponseWriter, r *http.Request) {
	c, ok := s.client(w, r)
	if !ok {
		return
	}
	var req queryReq
	if !s.readBody(w, r, &req) {
		return
	}
	class, head, err := sqlguard.Classify(req.SQL)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	u := userFrom(r)
	if !permitted(u.Role, c.Config().ReadOnly, class) {
		slog.Warn("audit: refused", "user", u.Name, "role", u.Role, "cluster", c.Name(), "class", class.String(), "sql", head, "remote", clientIP(r))
		s.audit(r, c.Name(), "sql."+strings.ToLower(class.String()), head, "refused", refused(u, c, class.String()+" statements"))
		writeErr(w, http.StatusForbidden, refused(u, c, class.String()+" statements")+": "+head)
		return
	}
	if class != sqlguard.Read {
		// Audit trail of every change (first words only: values may be sensitive).
		slog.Info("audit: write", "user", u.Name, "role", u.Role, "cluster", c.Name(), "class", class.String(), "sql", head, "remote", clientIP(r))
	}
	o := ch.Options{Kind: "ui", ReadOnly: class == sqlguard.Read, Settings: url.Values{}}
	if req.Console {
		o.Kind = "console"
		o.Settings.Set("max_result_rows", strconv.Itoa(s.cfg.Console.MaxRows))
		o.Settings.Set("result_overflow_mode", "break")
		o.Settings.Set("max_execution_time", strconv.Itoa(int(s.cfg.Console.MaxExecutionTime.Seconds())))
		o.Settings.Set("output_format_json_quote_64bit_integers", "1")
		if req.QueryID != "" {
			if !strings.HasPrefix(req.QueryID, "clickview-console-") || len(req.QueryID) > 80 || strings.ContainsAny(req.QueryID, " '\"\\") {
				writeErr(w, http.StatusBadRequest, "query_id must look like clickview-console-…")
				return
			}
			o.QueryID = req.QueryID
		}
	}
	resp, err := c.Do(r.Context(), req.SQL, o)
	if err == nil && resp.Status/100 != 2 {
		err = ch.ErrorFrom(resp)
	}
	// The audit log keeps every change, and console reads when
	// tenant.audit.log_reads is set (never the UI's own page queries).
	if class != sqlguard.Read || (req.Console && s.cfg.Tenant.Audit.LogReads) {
		s.audit(r, c.Name(), "sql."+strings.ToLower(class.String()), head, outcomeOf(err), errText(err))
	}
	if err != nil {
		writeCHErr(w, err)
		return
	}
	h := w.Header()
	h.Set("X-Clickview-Server", resp.Server)
	h.Set("X-Clickview-Query-Id", resp.QueryID)
	if resp.Summary != nil {
		h.Set("X-Clickview-Summary", string(resp.Summary))
	}
	// Only ever hand JSON or plain text to the browser, never HTML.
	ct := "text/plain; charset=utf-8"
	if strings.HasPrefix(resp.ContentType, "application/json") {
		ct = "application/json"
	}
	h.Set("Content-Type", ct)
	w.WriteHeader(http.StatusOK)
	w.Write(resp.Body)
}

// queriesResponse is what the Queries view renders.
type queriesResponse struct {
	FetchedAt     int64            `json:"fetched_at"`
	TookMs        int64            `json:"took_ms"`
	RemoteCluster string           `json:"remote_cluster"`
	Summary       queries.Summary  `json:"summary"`
	Roots         []*queries.Query `json:"roots"`
}

func (s *Server) handleQueries(w http.ResponseWriter, r *http.Request) {
	c, ok := s.client(w, r)
	if !ok {
		return
	}
	t0 := time.Now()
	topo, err := s.topo.Get(r.Context(), c)
	if err != nil {
		writeCHErr(w, err)
		return
	}
	list, err := queries.List(r.Context(), c, topo.Cluster)
	if err != nil {
		writeCHErr(w, err)
		return
	}
	roots := queries.BuildTree(list)
	if roots == nil {
		roots = []*queries.Query{}
	}
	writeJSON(w, 200, queriesResponse{
		FetchedAt: time.Now().UnixMilli(), TookMs: time.Since(t0).Milliseconds(), RemoteCluster: topo.Cluster,
		Summary: queries.Summarize(list, roots), Roots: roots,
	})
}

// killRow is one row of KILL QUERY / KILL MUTATION output.
type killRow struct {
	KillStatus string `json:"kill_status"`
	QueryID    string `json:"query_id"`
	MutationID string `json:"mutation_id"`
}

// kill runs "KILL <target> WHERE <where>" on the node clickview talks to and,
// when that node did not have it and there is a remote cluster, again with
// ON CLUSTER so it reaches the node that runs it. Killing the initial query
// of a distributed query also stops its sub-queries on the other shards.
// onCluster is true when the second, ON CLUSTER, attempt was used: its
// output is a per-host DDL status, so whether anything matched is unknown.
func (s *Server) kill(r *http.Request, c *ch.Client, target, where string) (rows []killRow, onCluster bool, err error) {
	rows, err = ch.Exec[killRow](r.Context(), c, "ui", "KILL "+target+" WHERE "+where+" ASYNC")
	if err != nil || len(rows) > 0 {
		return rows, false, err
	}
	topo, terr := s.topo.Get(r.Context(), c)
	if terr != nil || topo.Cluster == "" {
		return rows, false, nil
	}
	// ON CLUSTER goes through the distributed DDL queue (needs Keeper).
	if _, err = ch.Exec[map[string]any](r.Context(), c, "ui", "KILL "+target+" ON CLUSTER "+ch.Quote(topo.Cluster)+" WHERE "+where+" ASYNC"); err != nil {
		return nil, true, fmt.Errorf("not running on the node clickview is connected to, and KILL … ON CLUSTER failed: %w", err)
	}
	return nil, true, nil
}

func (s *Server) handleKillQuery(w http.ResponseWriter, r *http.Request) {
	c, ok := s.client(w, r)
	if !ok {
		return
	}
	u := userFrom(r)
	if !permitted(u.Role, c.Config().ReadOnly, sqlguard.Operator) {
		metrics.Kills.WithLabelValues(c.Name(), "query", "forbidden").Inc()
		writeErr(w, http.StatusForbidden, refused(u, c, "killing queries"))
		return
	}
	var req struct {
		QueryID string `json:"query_id"`
	}
	if !s.readBody(w, r, &req) {
		return
	}
	if req.QueryID == "" || len(req.QueryID) > 256 {
		writeErr(w, http.StatusBadRequest, "query_id is required")
		return
	}
	rows, onCluster, err := s.kill(r, c, "QUERY", "query_id = "+ch.Quote(req.QueryID))
	res := killResult(rows, onCluster, err)
	metrics.Kills.WithLabelValues(c.Name(), "query", res).Inc()
	slog.Info("audit: kill query", "user", u.Name, "role", u.Role, "cluster", c.Name(), "query_id", req.QueryID, "result", res, "remote", clientIP(r))
	s.audit(r, c.Name(), "query.kill", req.QueryID, res, errText(err))
	if err != nil {
		writeCHErr(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"killed": rows, "on_cluster": onCluster})
}

func (s *Server) handleKillMutation(w http.ResponseWriter, r *http.Request) {
	c, ok := s.client(w, r)
	if !ok {
		return
	}
	u := userFrom(r)
	if !permitted(u.Role, c.Config().ReadOnly, sqlguard.Operator) {
		metrics.Kills.WithLabelValues(c.Name(), "mutation", "forbidden").Inc()
		writeErr(w, http.StatusForbidden, refused(u, c, "killing mutations"))
		return
	}
	var req struct {
		Database   string `json:"database"`
		Table      string `json:"table"`
		MutationID string `json:"mutation_id"`
	}
	if !s.readBody(w, r, &req) {
		return
	}
	if req.Database == "" || req.Table == "" || req.MutationID == "" {
		writeErr(w, http.StatusBadRequest, "database, table and mutation_id are required")
		return
	}
	where := "database = " + ch.Quote(req.Database) + " AND table = " + ch.Quote(req.Table) + " AND mutation_id = " + ch.Quote(req.MutationID)
	rows, onCluster, err := s.kill(r, c, "MUTATION", where)
	res := killResult(rows, onCluster, err)
	metrics.Kills.WithLabelValues(c.Name(), "mutation", res).Inc()
	slog.Info("audit: kill mutation", "user", u.Name, "role", u.Role, "cluster", c.Name(), "table", req.Database+"."+req.Table, "mutation", req.MutationID, "result", res, "remote", clientIP(r))
	s.audit(r, c.Name(), "mutation.kill", req.Database+"."+req.Table+" "+req.MutationID, res, errText(err))
	if err != nil {
		writeCHErr(w, err)
		return
	}
	writeJSON(w, 200, map[string]any{"killed": rows, "on_cluster": onCluster})
}

func killResult(rows []killRow, onCluster bool, err error) string {
	switch {
	case err != nil:
		return "error"
	case len(rows) > 0:
		return "ok"
	case onCluster:
		return "sent_on_cluster"
	default:
		return "not_found"
	}
}
