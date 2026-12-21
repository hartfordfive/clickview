// Command clickview is a small web UI for observing and managing ClickHouse
// clusters, with a top-like running-queries view and Prometheus metrics.
package main

import (
	"context"
	"crypto/tls"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"clickview/internal/ch"
	"clickview/internal/config"
	"clickview/internal/metrics"
	"clickview/internal/server"
	"clickview/internal/store"
	"clickview/internal/tenant"
	"clickview/internal/topology"
	"clickview/web"
)

const usage = `clickview: a web UI for observing and managing ClickHouse clusters

Usage:
  clickview run -c /path/to/config.yml [-listen :8080] [-debug]
  clickview version
  clickview help

Run "clickview run -h" to see every flag of the run command.
`

func main() {
	if len(os.Args) < 2 {
		fmt.Fprint(os.Stderr, usage)
		os.Exit(2)
	}
	switch os.Args[1] {
	case "run":
		os.Exit(run(os.Args[2:]))
	case "version", "-version", "--version", "-v":
		fmt.Println(buildInfo())
	case "help", "-h", "-help", "--help":
		fmt.Print(usage)
	default:
		fmt.Fprintf(os.Stderr, "unknown command %q\n\n%s", os.Args[1], usage)
		os.Exit(2)
	}
}

// run starts the web server. It returns the process exit code.
func run(args []string) int {
	fs := flag.NewFlagSet("run", flag.ContinueOnError)
	// Go's flag package accepts both one and two dashes, so -c, --c,
	// -config and --config all work.
	cfgPath := fs.String("c", "config.yaml", "path to the YAML config (same as -config)")
	fs.StringVar(cfgPath, "config", "config.yaml", "path to the YAML config (same as -c)")
	listen := fs.String("listen", "", "override the listen address from the config")
	debug := fs.Bool("debug", false, "verbose logging")
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return 0
		}
		return 2
	}
	if fs.NArg() > 0 {
		fmt.Fprintf(os.Stderr, "unexpected argument %q\n", fs.Arg(0))
		return 2
	}

	lvl := slog.LevelInfo
	if *debug {
		lvl = slog.LevelDebug
	}
	slog.SetDefault(slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: lvl})))

	cfg, err := config.Load(*cfgPath)
	if err != nil {
		slog.Error("load config", "err", err)
		return 1
	}
	if *listen != "" {
		cfg.Listen = *listen
	}
	if err := cfg.CheckExposure(); err != nil {
		slog.Error("unsafe listen address", "err", err)
		return 1
	}
	if !cfg.AuthEnabled() {
		slog.Warn("no auth: configured, so anyone who can open the UI has full admin rights on every cluster", "listen", cfg.Listen)
	}

	clients := map[string]*ch.Client{}
	var list []*ch.Client
	for i := range cfg.Clusters {
		c, err := ch.New(&cfg.Clusters[i], metrics.Observe)
		if err != nil {
			slog.Error("cluster", "err", err)
			return 1
		}
		clients[c.Name()] = c
		list = append(list, c)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	// Everything clickview saves (alerts, reports, views, dashboards,
	// preferences, audit log) goes to the storage: backend.
	st, err := store.Open(cfg.Storage)
	if err != nil {
		slog.Error("storage", "type", cfg.Storage.Type, "err", err)
		return 1
	}
	defer st.Close()
	slog.Info("storage", "type", st.Kind(), "where", storageWhere(cfg.Storage))
	tenantFeatures, err := tenant.New(&cfg.Tenant, clients, st)
	if err != nil {
		slog.Error("tenant", "err", err)
		return 1
	}
	tenantFeatures.Run(ctx)

	topo := topology.NewResolver()
	var poller *metrics.Poller
	if cfg.Metrics.IsEnabled() {
		poller = metrics.NewPoller(list, topo, cfg.Metrics)
		go poller.Run(ctx)
	}

	server.Version = Version
	// Writes may wait for the slowest cluster call, so allow its timeout plus a margin.
	slowest := cfg.Console.MaxExecutionTime.Duration
	for _, c := range cfg.Clusters {
		slowest = max(slowest, c.Timeout.Duration)
	}
	srv := &http.Server{
		Addr:              cfg.Listen,
		Handler:           server.New(cfg, clients, poller, topo, web.Static(), tenantFeatures).Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       60 * time.Second,
		WriteTimeout:      slowest + 30*time.Second,
		IdleTimeout:       120 * time.Second,
		MaxHeaderBytes:    64 << 10,
		TLSConfig:         &tls.Config{MinVersion: tls.VersionTLS12},
	}
	go func() {
		<-ctx.Done()
		sctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = srv.Shutdown(sctx)
	}()
	// Bind before logging so a busy port fails loudly instead of after a
	// misleading "listening" line (another app may already answer on it).
	ln, err := net.Listen("tcp", cfg.Listen)
	if err != nil {
		slog.Error("cannot listen; is another program using this port? change `listen` in the config", "addr", cfg.Listen, "err", err)
		return 1
	}
	if p := cfg.Server.Pprof; p.Enabled {
		if err := startPprof(ctx, p.Listen); err != nil {
			slog.Error("pprof: cannot listen; change server.pprof.listen in the config", "addr", p.Listen, "err", err)
			return 1
		}
	}
	scheme := "http"
	if cfg.Server.TLSCertFile != "" {
		scheme = "https"
	}
	slog.Info("clickview listening", "addr", ln.Addr().String(), "scheme", scheme, "auth", cfg.AuthEnabled(), "clusters", len(list), "version", Version, "commit", buildInfo().Commit)
	if scheme == "http" && cfg.AuthEnabled() && !config.IsLoopback(cfg.Listen) {
		slog.Warn("logins are sent over plain HTTP: set server.tls_cert_file/tls_key_file or put clickview behind an HTTPS proxy")
	}
	if scheme == "https" {
		err = srv.ServeTLS(ln, cfg.Server.TLSCertFile, cfg.Server.TLSKeyFile)
	} else {
		err = srv.Serve(ln)
	}
	if err != nil && !errors.Is(err, http.ErrServerClosed) {
		slog.Error("server", "err", err)
		return 1
	}
	return 0
}

// startPprof serves Go's profiling endpoints on their own address until ctx
// ends. They have no login: config keeps the address on loopback unless
// server.pprof.insecure_allow_remote is set.
func startPprof(ctx context.Context, addr string) error {
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return err
	}
	ps := &http.Server{Handler: server.PprofHandler(), ReadHeaderTimeout: 10 * time.Second}
	go func() {
		<-ctx.Done()
		_ = ps.Close()
	}()
	go func() {
		if err := ps.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			slog.Error("pprof server", "err", err)
		}
	}()
	slog.Warn("pprof profiling endpoints are on; turn server.pprof off when done", "url", "http://"+ln.Addr().String()+"/debug/pprof/")
	return nil
}

// storageWhere names where the data goes, for the startup log line (never
// the Postgres DSN, which may hold a password).
func storageWhere(s config.StorageConfig) string {
	switch s.Type {
	case config.StorageSQLite:
		return s.Path
	case config.StoragePostgres:
		return "postgres (dsn from config)"
	}
	return s.Dir
}
