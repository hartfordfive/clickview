// Package config loads the YAML configuration that lists the ClickHouse
// clusters clickview is allowed to talk to.
package config

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"time"

	"gopkg.in/yaml.v3"
)

// DefaultListen keeps clickview on the local machine unless the config says otherwise.
const DefaultListen = "127.0.0.1:8080"

// Config is the top-level YAML document.
type Config struct {
	// Listen is the address the web server binds to. Default 127.0.0.1:8080
	// (this machine only). Listening on other interfaces requires auth.
	Listen string `yaml:"listen"`
	// Auth protects the UI and API with HTTP basic auth and per-user roles.
	Auth *BasicAuth `yaml:"auth,omitempty"`
	// Server holds HTTP hardening options (TLS, allowed host names, limits).
	Server ServerConfig `yaml:"server"`
	// InsecureAllowNoAuth lets clickview listen beyond localhost without auth,
	// e.g. behind an SSO proxy that already authenticates users.
	InsecureAllowNoAuth bool `yaml:"insecure_allow_no_auth,omitempty"`
	// Queries holds defaults for the top-like running queries view.
	Queries QueriesConfig `yaml:"queries"`
	// Refresh holds the default auto-refresh of the Nodes, Parts and
	// Merges pages.
	Refresh PagesRefresh `yaml:"refresh"`
	// Console limits what the SQL console returns.
	Console ConsoleConfig `yaml:"console"`
	// Metrics controls the background poller behind /metrics.
	Metrics MetricsConfig `yaml:"metrics"`
	// Clusters is the list of ClickHouse clusters the tool can reach.
	Clusters []Cluster `yaml:"clusters"`
	// Tenant configures the tenant features (alerts, shared views, audit log,
	// reports).
	Tenant TenantConfig `yaml:"tenant"`
	// LegacyTeam is team:, the old name of the tenant: block. It is still
	// read and moved into Tenant; setting both is an error.
	LegacyTeam *TenantConfig `yaml:"team,omitempty"`
	// Storage says where clickview keeps what it saves: alerts, views,
	// dashboards, reports, each user's preferences and the audit log.
	Storage StorageConfig `yaml:"storage"`
}

// Storage backends.
const (
	StorageFile     = "file"
	StorageSQLite   = "sqlite"
	StoragePostgres = "postgres"
)

// StorageConfig is the storage: block.
type StorageConfig struct {
	// Type is file (default), sqlite or postgres.
	Type string `yaml:"type,omitempty"`
	// Dir is the directory of the file backend, and where the SQLite file
	// goes when path is not set. Default ./clickview-data.
	Dir string `yaml:"dir,omitempty"`
	// Path is the SQLite database file. Default <dir>/clickview.db.
	Path string `yaml:"path,omitempty"`
	// DSN is the PostgreSQL connection string, e.g.
	// postgres://clickview:secret@db:5432/clickview?sslmode=require
	DSN string `yaml:"dsn,omitempty"`
	// DSNFile reads the DSN from a file instead (it holds a password).
	DSNFile string `yaml:"dsn_file,omitempty"`
}

// TenantConfig is the tenant: block (tenant features, all free).
type TenantConfig struct {
	// DataDir is the old name of storage.dir, still read when storage.dir
	// is not set. After loading it always equals storage.dir.
	DataDir string `yaml:"data_dir,omitempty"`
	// PublicURL is how people reach this clickview, for links in alerts and
	// reports (e.g. https://clickview.example.com). Optional.
	PublicURL string `yaml:"public_url,omitempty"`
	// Audit controls the audit log kept on disk.
	Audit AuditConfig `yaml:"audit"`
	// SMTP sends email for alerts and reports.
	SMTP *SMTPConfig `yaml:"smtp,omitempty"`
	// Channels are the places alerts and reports can be sent. They live in
	// the config, not the UI, because their URLs and keys are secrets.
	Channels []Channel `yaml:"channels,omitempty"`
}

// AuditConfig is the tenant.audit: block.
type AuditConfig struct {
	// RetentionDays: entries older than this are deleted. Default 90.
	RetentionDays int `yaml:"retention_days,omitempty"`
	// LogReads also records read-only queries from the SQL console
	// (not the UI's own page queries). Default false: only changes.
	LogReads bool `yaml:"log_reads,omitempty"`
}

// SMTPConfig is the tenant.smtp: block.
type SMTPConfig struct {
	Host         string `yaml:"host"`
	Port         int    `yaml:"port,omitempty"` // default 587
	Username     string `yaml:"username,omitempty"`
	Password     string `yaml:"password,omitempty"`
	PasswordFile string `yaml:"password_file,omitempty"`
	From         string `yaml:"from"`
	// TLS: "starttls" (default), "tls" (port 465) or "none" (local relay only).
	TLS string `yaml:"tls,omitempty"`
}

// Channel types.
const (
	ChannelSlack        = "slack"        // Slack incoming webhook URL
	ChannelWebhook      = "webhook"      // any URL, receives a JSON POST
	ChannelEmail        = "email"        // needs tenant.smtp
	ChannelPagerDuty    = "pagerduty"    // Events API v2 routing key
	ChannelAlertmanager = "alertmanager" // Prometheus Alertmanager base URL
)

// Channel is one destination for alerts and reports.
type Channel struct {
	Name string `yaml:"name"`
	Type string `yaml:"type"`
	// URL of a Slack incoming webhook or of any webhook.
	URL     string `yaml:"url,omitempty"`
	URLFile string `yaml:"url_file,omitempty"`
	// URLs lists every peer of an Alertmanager cluster (type alertmanager).
	// Each alert goes to all of them; the peers de-duplicate. url alone works too.
	URLs []string `yaml:"urls,omitempty"`
	// To lists email addresses (type email).
	To []string `yaml:"to,omitempty"`
	// RoutingKey of a PagerDuty Events API v2 integration.
	RoutingKey     string `yaml:"routing_key,omitempty"`
	RoutingKeyFile string `yaml:"routing_key_file,omitempty"`
	// Labels are added to every alert sent to Alertmanager (type alertmanager),
	// for routing: team, severity, env…
	Labels map[string]string `yaml:"labels,omitempty"`
}

// Roles a UI user can have. Each one includes everything the one before allows.
const (
	// RoleViewer can look at everything but change nothing: SELECT, SHOW,
	// DESCRIBE, EXPLAIN, EXISTS. Every one runs with readonly=2.
	RoleViewer = "viewer"
	// RoleOperator is a viewer who can also kill queries and mutations and
	// run a few safe maintenance commands (flush logs, drop caches, sync or
	// restart a replica, start merges/fetches/sends, CHECK TABLE).
	RoleOperator = "operator"
	// RoleAdmin can do anything the ClickHouse account allows.
	RoleAdmin = "admin"
)

// BasicAuth is the auth: block. Either list users, or (older form) set one
// username/password, which is treated as an admin.
type BasicAuth struct {
	Username     string `yaml:"username,omitempty"`
	Password     string `yaml:"password,omitempty"`
	PasswordFile string `yaml:"password_file,omitempty"`
	Users        []User `yaml:"users,omitempty"`
	// ProtectMetrics also requires a login for /metrics (Prometheus then
	// needs basic_auth in its scrape config). /healthz always stays open.
	ProtectMetrics bool `yaml:"protect_metrics,omitempty"`
}

// User is one UI login.
type User struct {
	Username     string `yaml:"username"`
	Password     string `yaml:"password,omitempty"`
	PasswordFile string `yaml:"password_file,omitempty"`
	Role         string `yaml:"role"`
}

// ServerConfig hardens the HTTP server.
type ServerConfig struct {
	TLSCertFile string `yaml:"tls_cert_file,omitempty"`
	TLSKeyFile  string `yaml:"tls_key_file,omitempty"`
	// AllowedHosts are the host names the UI may be reached by (Host header),
	// which blocks DNS-rebinding attacks. Empty: localhost names when
	// listening on loopback, any host otherwise.
	AllowedHosts []string `yaml:"allowed_hosts,omitempty"`
	// MaxBodyMB caps request bodies (SQL text) sent from the browser. Default 10.
	MaxBodyMB int `yaml:"max_body_mb,omitempty"`
	// Pprof serves Go's profiling endpoints (/debug/pprof/) on a listener of
	// their own. Off by default.
	Pprof PprofConfig `yaml:"pprof"`
}

// DefaultPprofListen keeps the profiling endpoints on the local machine.
const DefaultPprofListen = "127.0.0.1:6060"

// PprofConfig is the server.pprof: block.
type PprofConfig struct {
	// Enabled turns the profiling listener on. Default false.
	Enabled bool `yaml:"enabled"`
	// Listen is its address. Default 127.0.0.1:6060. It has no login, so
	// it must stay on loopback unless insecure_allow_remote is set.
	Listen string `yaml:"listen,omitempty"`
	// InsecureAllowRemote lets Listen be a non-loopback address. Profiles
	// can hold secrets from memory (passwords, query text): only set this
	// on a private network.
	InsecureAllowRemote bool `yaml:"insecure_allow_remote,omitempty"`
}

func (p *PprofConfig) check() error {
	if p.Listen == "" {
		p.Listen = DefaultPprofListen
	}
	if !p.Enabled {
		return nil
	}
	if _, _, err := net.SplitHostPort(p.Listen); err != nil {
		return fmt.Errorf("config: server.pprof.listen %q: %w", p.Listen, err)
	}
	if !IsLoopback(p.Listen) && !p.InsecureAllowRemote {
		return fmt.Errorf("config: server.pprof.listen %q is not a loopback address; pprof has no login, so keep it on 127.0.0.1 "+
			"(or set server.pprof.insecure_allow_remote: true on a private network)", p.Listen)
	}
	return nil
}

type QueriesConfig struct {
	// RefreshInterval is the default auto-refresh interval of the Queries view.
	RefreshInterval Duration `yaml:"refresh_interval"`
}

// ConsoleConfig caps SQL console results so a stray SELECT * cannot fill
// the browser's memory.
type ConsoleConfig struct {
	// MaxRows: results are cut after this many rows (result_overflow_mode=break). Default 10000.
	MaxRows int `yaml:"max_rows"`
	// MaxExecutionTime: queries from the console are stopped after this. Default 5m.
	MaxExecutionTime Duration `yaml:"max_execution_time"`
}

// PagesRefresh sets the default auto-refresh of a few pages.
// Each can be changed in the UI; these are only the starting values.
type PagesRefresh struct {
	Nodes  RefreshInterval `yaml:"nodes"`
	Parts  RefreshInterval `yaml:"parts"`
	Merges RefreshInterval `yaml:"merges"`
}

// RefreshIntervals are the only values the page refresh accepts
// (0 means off). The UI offers the same list.
var RefreshIntervals = []time.Duration{0, 5 * time.Second, 10 * time.Second, 30 * time.Second, 60 * time.Second, 5 * time.Minute}

// RefreshInterval is "off" or one of RefreshIntervals, e.g. "30s" or "5m".
type RefreshInterval struct{ time.Duration }

func (r *RefreshInterval) UnmarshalYAML(n *yaml.Node) error {
	switch strings.ToLower(strings.TrimSpace(n.Value)) {
	case "", "off", "false", "0", "none", "disabled":
		r.Duration = 0
		return nil
	}
	v, err := time.ParseDuration(n.Value)
	if err != nil {
		return fmt.Errorf("invalid refresh interval %q: use off, 5s, 10s, 30s, 60s or 5m", n.Value)
	}
	for _, ok := range RefreshIntervals {
		if v == ok {
			r.Duration = v
			return nil
		}
	}
	return fmt.Errorf("refresh interval %q is not allowed: use off, 5s, 10s, 30s, 60s or 5m", n.Value)
}

func (r RefreshInterval) MarshalYAML() (any, error) {
	if r.Duration == 0 {
		return "off", nil
	}
	return r.String(), nil
}

type MetricsConfig struct {
	Enabled *bool `yaml:"enabled,omitempty"`
	// Interval between background polls of every cluster.
	Interval Duration `yaml:"interval"`
	// LongQueryThreshold: queries running longer than this are counted in
	// clickview_queries_long_running.
	LongQueryThreshold Duration `yaml:"long_query_threshold"`
	// StuckMutationAfter: an unfinished mutation older than this counts as stuck.
	StuckMutationAfter Duration `yaml:"stuck_mutation_after"`
}

func (m MetricsConfig) IsEnabled() bool { return m.Enabled == nil || *m.Enabled }

// Cluster describes one ClickHouse cluster (or a single server).
type Cluster struct {
	// Name is the short, URL-safe identifier shown in the UI.
	Name        string `yaml:"name"`
	Description string `yaml:"description,omitempty"`
	// URLs of the HTTP interface (port 8123, or 8443 with TLS) of one or
	// more nodes. clickview talks to one at a time and fails over on errors.
	URLs     []string `yaml:"urls"`
	Username string   `yaml:"username,omitempty"`
	Password string   `yaml:"password,omitempty"`
	// PasswordFile reads the password from a file (Kubernetes/Docker secret).
	PasswordFile string `yaml:"password_file,omitempty"`
	// RemoteCluster is the cluster name from <remote_servers> used to reach
	// every node with clusterAllReplicas(). Empty: detected automatically
	// (the largest cluster that contains the node clickview talks to).
	// Set it to "-" to look at the connected node only.
	RemoteCluster string `yaml:"remote_cluster,omitempty"`
	// ReadOnly blocks every write coming from the UI for this cluster (DROP,
	// TRUNCATE, OPTIMIZE, KILL, SYSTEM..., and any non-read SQL in the console).
	ReadOnly bool     `yaml:"read_only,omitempty"`
	TLS      TLS      `yaml:"tls,omitempty"`
	Timeout  Duration `yaml:"timeout,omitempty"`
	// NodeURL is how clickview reaches one node directly, for the
	// Rebalance page (schema sync and part moves must run on a given
	// node). {host} is the host_name from system.clusters. Default: the
	// scheme and port of the first url with {host}, e.g. http://{host}:8123.
	NodeURL string `yaml:"node_url,omitempty"`
	// NodeURLs overrides NodeURL for single nodes, by host_name, or by
	// "host_name:port" (the native port in system.clusters) when several
	// nodes share a host. E.g. ch1: http://localhost:8124 when Docker maps
	// the ports, or "127.0.0.1:9002": http://127.0.0.1:8124.
	NodeURLs map[string]string `yaml:"node_urls,omitempty"`
}

// NodeURLFor returns the node_urls entry of the node that system.clusters
// lists as host:port, if there is one.
func (c *Cluster) NodeURLFor(host string, port int) (string, bool) {
	if u, ok := c.NodeURLs[fmt.Sprintf("%s:%d", host, port)]; ok {
		return strings.TrimRight(u, "/"), true
	}
	if u, ok := c.NodeURLs[host]; ok {
		return strings.TrimRight(u, "/"), true
	}
	return "", false
}

// URLForNode returns the HTTP URL of the node that system.clusters lists
// as host:port: its node_urls entry, else node_url with {host} filled in.
func (c *Cluster) URLForNode(host string, port int) string {
	if u, ok := c.NodeURLFor(host, port); ok {
		return u
	}
	return strings.TrimRight(strings.ReplaceAll(c.NodeURL, "{host}", host), "/")
}

type TLS struct {
	CAFile             string `yaml:"ca_file,omitempty"`
	CertFile           string `yaml:"cert_file,omitempty"`
	KeyFile            string `yaml:"key_file,omitempty"`
	InsecureSkipVerify bool   `yaml:"insecure_skip_verify,omitempty"`
}

// Duration lets YAML use "10s", "1m" etc.
type Duration struct{ time.Duration }

func (d *Duration) UnmarshalYAML(n *yaml.Node) error {
	v, err := time.ParseDuration(n.Value)
	if err != nil {
		return fmt.Errorf("invalid duration %q: %w", n.Value, err)
	}
	d.Duration = v
	return nil
}

func (d Duration) MarshalYAML() (any, error) { return d.String(), nil }

// Load reads and validates a config file. Values of the form ${VAR} are
// expanded from the environment so secrets can stay out of the file.
func Load(path string) (*Config, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	return Parse([]byte(os.ExpandEnv(string(raw))))
}

func Parse(raw []byte) (*Config, error) {
	var c Config
	dec := yaml.NewDecoder(bytes.NewReader(raw))
	// Unknown keys are errors: a typo such as "auht:" must not silently
	// leave the UI unprotected.
	dec.KnownFields(true)
	if err := dec.Decode(&c); err != nil && !errors.Is(err, io.EOF) {
		return nil, fmt.Errorf("parse config: %w", err)
	}
	if c.LegacyTeam != nil {
		if !reflect.DeepEqual(c.Tenant, TenantConfig{}) {
			return nil, fmt.Errorf("config: tenant: and team: (its old name) are both set: keep tenant:")
		}
		c.Tenant, c.LegacyTeam = *c.LegacyTeam, nil
	}
	if c.Listen == "" {
		c.Listen = DefaultListen
	}
	if c.Server.MaxBodyMB <= 0 {
		c.Server.MaxBodyMB = 10
	}
	if (c.Server.TLSCertFile == "") != (c.Server.TLSKeyFile == "") {
		return nil, fmt.Errorf("config: server.tls_cert_file and server.tls_key_file must be set together")
	}
	if err := c.Server.Pprof.check(); err != nil {
		return nil, err
	}
	if err := c.loadAuth(); err != nil {
		return nil, err
	}
	if err := c.Tenant.check(); err != nil {
		return nil, err
	}
	if err := c.Storage.check(&c.Tenant); err != nil {
		return nil, err
	}
	if c.Queries.RefreshInterval.Duration == 0 {
		c.Queries.RefreshInterval.Duration = 5 * time.Second
	}
	if c.Console.MaxRows <= 0 {
		c.Console.MaxRows = 10000
	}
	if c.Console.MaxExecutionTime.Duration <= 0 {
		c.Console.MaxExecutionTime.Duration = 5 * time.Minute
	}
	if c.Metrics.Interval.Duration == 0 {
		c.Metrics.Interval.Duration = 30 * time.Second
	}
	if c.Metrics.LongQueryThreshold.Duration == 0 {
		c.Metrics.LongQueryThreshold.Duration = time.Minute
	}
	if c.Metrics.StuckMutationAfter.Duration == 0 {
		c.Metrics.StuckMutationAfter.Duration = time.Hour
	}
	if len(c.Clusters) == 0 {
		return nil, fmt.Errorf("config: at least one cluster is required")
	}
	seen := map[string]bool{}
	for i := range c.Clusters {
		cl := &c.Clusters[i]
		if cl.Name == "" {
			return nil, fmt.Errorf("config: cluster #%d has no name", i+1)
		}
		if strings.ContainsAny(cl.Name, "/ ?#") {
			return nil, fmt.Errorf("config: cluster name %q must not contain spaces or / ? #", cl.Name)
		}
		if seen[cl.Name] {
			return nil, fmt.Errorf("config: duplicate cluster name %q", cl.Name)
		}
		seen[cl.Name] = true
		if len(cl.URLs) == 0 {
			return nil, fmt.Errorf("config: cluster %q has no urls", cl.Name)
		}
		for j, u := range cl.URLs {
			cl.URLs[j] = strings.TrimRight(u, "/")
			pu, err := url.Parse(cl.URLs[j])
			if err != nil || (pu.Scheme != "http" && pu.Scheme != "https") || pu.Host == "" {
				return nil, fmt.Errorf("config: cluster %q: url %q must look like http://host:8123 or https://host:8443", cl.Name, u)
			}
			if pu.User != nil {
				return nil, fmt.Errorf("config: cluster %q: put credentials in username/password, not in the url", cl.Name)
			}
			if pu.RawQuery != "" {
				return nil, fmt.Errorf("config: cluster %q: url %q must not have a query string", cl.Name, u)
			}
		}
		if err := readSecret(&cl.Password, cl.PasswordFile, "cluster "+cl.Name+" password_file"); err != nil {
			return nil, err
		}
		if cl.RemoteCluster != "" && cl.RemoteCluster != "-" && !validIdent(cl.RemoteCluster) {
			return nil, fmt.Errorf("config: cluster %q: remote_cluster %q may only hold letters, digits, _ - and .", cl.Name, cl.RemoteCluster)
		}
		if cl.TLS.InsecureSkipVerify {
			slog.Warn("TLS certificate checks are OFF for this cluster (tls.insecure_skip_verify): anyone on the network path can read its traffic and credentials", "cluster", cl.Name)
		}
		if cl.Timeout.Duration == 0 {
			cl.Timeout.Duration = 60 * time.Second
		}
		if cl.NodeURL == "" {
			pu, _ := url.Parse(cl.URLs[0])
			port := pu.Port()
			if port == "" {
				port = map[string]string{"http": "8123", "https": "8443"}[pu.Scheme]
			}
			cl.NodeURL = pu.Scheme + "://{host}:" + port
		}
		for host, u := range cl.NodeURLs {
			if err := checkNodeURL(strings.ReplaceAll(u, "{host}", host)); err != nil {
				return nil, fmt.Errorf("config: cluster %q: node_urls[%s]: %w", cl.Name, host, err)
			}
		}
		if err := checkNodeURL(strings.ReplaceAll(cl.NodeURL, "{host}", "node")); err != nil {
			return nil, fmt.Errorf("config: cluster %q: node_url: %w", cl.Name, err)
		}
	}
	return &c, nil
}

func checkNodeURL(u string) error {
	pu, err := url.Parse(u)
	if err != nil || (pu.Scheme != "http" && pu.Scheme != "https") || pu.Host == "" || pu.User != nil || pu.RawQuery != "" {
		return fmt.Errorf("%q must look like http://{host}:8123 (no credentials, no query string)", u)
	}
	return nil
}

func validIdent(s string) bool {
	for _, r := range s {
		if !(r == '_' || r == '-' || r == '.' || r >= '0' && r <= '9' || r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z') {
			return false
		}
	}
	return s != ""
}

// loadAuth reads password files, turns the single-user form into an admin
// user and validates roles.
func (c *Config) loadAuth() error {
	a := c.Auth
	if a == nil {
		return nil
	}
	if a.Username != "" {
		if len(a.Users) > 0 {
			return fmt.Errorf("config: auth: use either username/password or users:, not both")
		}
		a.Users = []User{{Username: a.Username, Password: a.Password, PasswordFile: a.PasswordFile, Role: RoleAdmin}}
		a.Username, a.Password, a.PasswordFile = "", "", ""
	}
	seen := map[string]bool{}
	for i := range a.Users {
		u := &a.Users[i]
		if u.Username == "" {
			return fmt.Errorf("config: auth user #%d has no username", i+1)
		}
		if seen[u.Username] {
			return fmt.Errorf("config: auth: duplicate user %q", u.Username)
		}
		seen[u.Username] = true
		if err := readSecret(&u.Password, u.PasswordFile, "auth user "+u.Username+" password_file"); err != nil {
			return err
		}
		if len(u.Password) < 12 {
			return fmt.Errorf("config: auth user %q: password must be at least 12 characters", u.Username)
		}
		switch u.Role {
		case "":
			u.Role = RoleViewer // least privilege when the role is forgotten
		case RoleViewer, RoleOperator, RoleAdmin:
		default:
			return fmt.Errorf("config: auth user %q: role must be viewer, operator or admin, not %q", u.Username, u.Role)
		}
	}
	return nil
}

// AuthEnabled reports whether at least one UI user is configured.
func (c *Config) AuthEnabled() bool { return c.Auth != nil && len(c.Auth.Users) > 0 }

// CheckExposure refuses to serve the UI beyond this machine without a login.
// Call it after any command-line override of Listen.
func (c *Config) CheckExposure() error {
	if c.AuthEnabled() || c.InsecureAllowNoAuth || IsLoopback(c.Listen) {
		return nil
	}
	return fmt.Errorf("refusing to listen on %q without a login: anyone who can reach that address could change your clusters. "+
		"Either listen on 127.0.0.1 (e.g. listen: \"127.0.0.1:8080\"), add an auth: block, "+
		"or, only if a proxy in front already authenticates users, set insecure_allow_no_auth: true", c.Listen)
}

// IsLoopback reports whether a listen address only accepts local connections.
func IsLoopback(listen string) bool {
	host, _, err := net.SplitHostPort(listen)
	if err != nil {
		return false
	}
	if host == "localhost" {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func readSecret(dst *string, file, what string) error {
	if file == "" {
		return nil
	}
	if *dst != "" {
		return fmt.Errorf("config: %s: set the secret or the file, not both", what)
	}
	b, err := os.ReadFile(file)
	if err != nil {
		return fmt.Errorf("config: %s: %w", what, err)
	}
	*dst = strings.TrimSpace(string(b))
	if *dst == "" {
		return fmt.Errorf("config: %s: file %s is empty", what, file)
	}
	return nil
}

// Cluster returns the cluster with the given name.
func (c *Config) Cluster(name string) (*Cluster, bool) {
	for i := range c.Clusters {
		if c.Clusters[i].Name == name {
			return &c.Clusters[i], true
		}
	}
	return nil, false
}

// check fills in storage: defaults. tenant.data_dir is the old name of dir.
func (s *StorageConfig) check(p *TenantConfig) error {
	if s.Dir == "" {
		s.Dir = p.DataDir
	} else if p.DataDir != "" && p.DataDir != s.Dir {
		return fmt.Errorf("config: storage.dir and tenant.data_dir (its old name) are both set: keep storage.dir")
	}
	if s.Dir == "" {
		s.Dir = "./clickview-data"
	}
	p.DataDir = s.Dir
	if err := readSecret(&s.DSN, s.DSNFile, "storage.dsn_file"); err != nil {
		return err
	}
	switch s.Type {
	case "":
		s.Type = StorageFile
		fallthrough
	case StorageFile:
		if s.Path != "" || s.DSN != "" {
			return fmt.Errorf("config: storage.path and storage.dsn are for sqlite and postgres, not type file")
		}
	case StorageSQLite:
		if s.DSN != "" {
			return fmt.Errorf("config: storage.dsn is for postgres, not sqlite")
		}
		if s.Path == "" {
			s.Path = filepath.Join(s.Dir, "clickview.db")
		}
	case StoragePostgres:
		if s.DSN == "" {
			return fmt.Errorf("config: storage type postgres needs dsn or dsn_file")
		}
		if s.Path != "" {
			return fmt.Errorf("config: storage.path is for sqlite, not postgres")
		}
	default:
		return fmt.Errorf("config: storage.type must be file, sqlite or postgres, not %q", s.Type)
	}
	return nil
}

// check fills in tenant: defaults and validates channels.
func (p *TenantConfig) check() error {
	p.PublicURL = strings.TrimRight(p.PublicURL, "/")
	if p.Audit.RetentionDays <= 0 {
		p.Audit.RetentionDays = 90
	}
	if p.SMTP != nil {
		if p.SMTP.Host == "" || p.SMTP.From == "" {
			return fmt.Errorf("config: tenant.smtp needs host and from")
		}
		if p.SMTP.Port == 0 {
			p.SMTP.Port = 587
		}
		switch p.SMTP.TLS {
		case "":
			p.SMTP.TLS = "starttls"
		case "starttls", "tls", "none":
		default:
			return fmt.Errorf("config: tenant.smtp.tls must be starttls, tls or none")
		}
		if err := readSecret(&p.SMTP.Password, p.SMTP.PasswordFile, "tenant.smtp.password_file"); err != nil {
			return err
		}
	}
	seen := map[string]bool{}
	for i := range p.Channels {
		ch := &p.Channels[i]
		if ch.Name == "" || seen[ch.Name] {
			return fmt.Errorf("config: tenant.channels #%d: a unique name is required", i+1)
		}
		seen[ch.Name] = true
		if err := readSecret(&ch.URL, ch.URLFile, "tenant.channels "+ch.Name+" url_file"); err != nil {
			return err
		}
		if err := readSecret(&ch.RoutingKey, ch.RoutingKeyFile, "tenant.channels "+ch.Name+" routing_key_file"); err != nil {
			return err
		}
		switch ch.Type {
		case ChannelSlack, ChannelWebhook:
			if !httpURL(ch.URL) {
				return fmt.Errorf("config: tenant.channels %s: url must be an http(s) URL", ch.Name)
			}
		case ChannelAlertmanager:
			if ch.URL != "" {
				ch.URLs = append([]string{ch.URL}, ch.URLs...)
				ch.URL = ""
			}
			if len(ch.URLs) == 0 {
				return fmt.Errorf("config: tenant.channels %s: alertmanager needs urls: [one per peer]", ch.Name)
			}
			for _, u := range ch.URLs {
				if !httpURL(u) {
					return fmt.Errorf("config: tenant.channels %s: %q is not an http(s) URL", ch.Name, u)
				}
			}
		case ChannelEmail:
			if len(ch.To) == 0 {
				return fmt.Errorf("config: tenant.channels %s: email needs to: [addresses]", ch.Name)
			}
			if p.SMTP == nil {
				return fmt.Errorf("config: tenant.channels %s: email needs a tenant.smtp block", ch.Name)
			}
		case ChannelPagerDuty:
			if ch.RoutingKey == "" {
				return fmt.Errorf("config: tenant.channels %s: pagerduty needs routing_key", ch.Name)
			}
		default:
			return fmt.Errorf("config: tenant.channels %s: type must be slack, webhook, email, pagerduty or alertmanager", ch.Name)
		}
	}
	return nil
}

func httpURL(s string) bool {
	u, err := url.Parse(s)
	return err == nil && (u.Scheme == "https" || u.Scheme == "http") && u.Host != ""
}
