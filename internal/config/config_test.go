package config

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const base = "clusters:\n  - name: a\n    urls: [http://localhost:8123]\n"

func TestRefreshDefaultsOff(t *testing.T) {
	c, err := Parse([]byte(base))
	if err != nil {
		t.Fatal(err)
	}
	if c.Refresh.Nodes.Duration != 0 || c.Refresh.Parts.Duration != 0 {
		t.Fatalf("want off by default, got %v / %v", c.Refresh.Nodes, c.Refresh.Parts)
	}
}

func TestRefreshValues(t *testing.T) {
	for in, want := range map[string]time.Duration{"off": 0, "5s": 5 * time.Second, "10s": 10 * time.Second, "30s": 30 * time.Second, "60s": time.Minute, "1m": time.Minute, "5m": 5 * time.Minute} {
		c, err := Parse([]byte("refresh:\n  nodes: " + in + "\n  parts: " + in + "\n" + base))
		if err != nil {
			t.Fatalf("%s: %v", in, err)
		}
		if c.Refresh.Nodes.Duration != want || c.Refresh.Parts.Duration != want {
			t.Fatalf("%s: got %v / %v, want %v", in, c.Refresh.Nodes, c.Refresh.Parts, want)
		}
	}
}

func TestRefreshRejectsOtherValues(t *testing.T) {
	for _, in := range []string{"7s", "2m", "soon"} {
		_, err := Parse([]byte("refresh:\n  nodes: " + in + "\n" + base))
		if err == nil || !strings.Contains(err.Error(), "5m") {
			t.Fatalf("%s: want an error listing the allowed values, got %v", in, err)
		}
	}
}

func TestSecureDefaults(t *testing.T) {
	c, err := Parse([]byte(base))
	if err != nil {
		t.Fatal(err)
	}
	if c.Listen != "127.0.0.1:8080" {
		t.Fatalf("default listen should be loopback, got %q", c.Listen)
	}
	if err := c.CheckExposure(); err != nil {
		t.Fatalf("loopback without auth is fine: %v", err)
	}
	c.Listen = ":8080"
	if err := c.CheckExposure(); err == nil {
		t.Fatal("all interfaces without auth must be refused")
	}
	c.InsecureAllowNoAuth = true
	if err := c.CheckExposure(); err != nil {
		t.Fatalf("explicit opt-out: %v", err)
	}
}

func TestConfigTypoIsAnError(t *testing.T) {
	if _, err := Parse([]byte("auht:\n  username: a\n" + base)); err == nil {
		t.Fatal("a misspelled auth block must not be silently ignored")
	}
}

func TestAuthUsers(t *testing.T) {
	dir := t.TempDir()
	pw := dir + "/pw"
	if err := os.WriteFile(pw, []byte("from-a-file-123\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	c, err := Parse([]byte("auth:\n  users:\n    - {username: a, password_file: " + pw + ", role: operator}\n    - {username: b, password: long-enough-pass}\n" + base))
	if err != nil {
		t.Fatal(err)
	}
	if c.Auth.Users[0].Password != "from-a-file-123" || c.Auth.Users[1].Role != RoleViewer {
		t.Fatalf("got %+v", c.Auth.Users)
	}
	// Old single-user form becomes an admin.
	c, err = Parse([]byte("auth:\n  username: x\n  password: long-enough-pass\n" + base))
	if err != nil || c.Auth.Users[0].Role != RoleAdmin {
		t.Fatalf("legacy auth: %v %+v", err, c.Auth)
	}
	for _, bad := range []string{
		"auth:\n  users:\n    - {username: a, password: short}\n",
		"auth:\n  users:\n    - {username: a, password: long-enough-pass, role: root}\n",
		"auth:\n  users:\n    - {username: a, password: long-enough-pass}\n    - {username: a, password: long-enough-pass}\n",
	} {
		if _, err := Parse([]byte(bad + base)); err == nil {
			t.Errorf("should be rejected:\n%s", bad)
		}
	}
}

func TestClusterURLChecks(t *testing.T) {
	for _, u := range []string{"http://user:pw@localhost:8123", "localhost:8123", "ftp://x"} {
		if _, err := Parse([]byte("clusters:\n  - name: a\n    urls: [\"" + u + "\"]\n")); err == nil {
			t.Errorf("url %q should be rejected", u)
		}
	}
}

func TestAlertmanagerPeers(t *testing.T) {
	check := func(ch Channel) (Channel, error) {
		p := TenantConfig{Channels: []Channel{ch}}
		err := p.check()
		return p.Channels[0], err
	}
	got, err := check(Channel{Name: "am", Type: ChannelAlertmanager, URL: "http://am-0:9093", URLs: []string{"http://am-1:9093", "http://am-2:9093"}})
	if err != nil || len(got.URLs) != 3 || got.URLs[0] != "http://am-0:9093" || got.URL != "" {
		t.Fatalf("url + urls should merge into 3 peers: %+v %v", got, err)
	}
	if _, err := check(Channel{Name: "am", Type: ChannelAlertmanager}); err == nil {
		t.Fatal("alertmanager without urls accepted")
	}
	if _, err := check(Channel{Name: "am", Type: ChannelAlertmanager, URLs: []string{"am-1:9093"}}); err == nil {
		t.Fatal("peer without http:// accepted")
	}
}

func TestNodeURLs(t *testing.T) {
	c, err := Parse([]byte("clusters:\n  - name: a\n    urls: [https://lb.example.com:9443]\n    node_urls: {ch1: \"http://localhost:8124\", \"10.0.0.5:9002\": \"http://10.0.0.5:8124\"}\n"))
	if err != nil {
		t.Fatal(err)
	}
	cl := &c.Clusters[0]
	if got := cl.URLForNode("ch2", 9000); got != "https://ch2:9443" {
		t.Errorf("default node url: %s", got)
	}
	if got := cl.URLForNode("ch1", 9000); got != "http://localhost:8124" {
		t.Errorf("node_urls: %s", got)
	}
	if got := cl.URLForNode("10.0.0.5", 9002); got != "http://10.0.0.5:8124" {
		t.Errorf("host:port key: %s", got)
	}
	c, _ = Parse([]byte("clusters:\n  - name: a\n    urls: [https://lb.example.com]\n    node_url: \"http://{host}.internal:8123/\"\n"))
	if got := c.Clusters[0].URLForNode("ch3", 9000); got != "http://ch3.internal:8123" {
		t.Errorf("node_url template: %s", got)
	}
	for _, bad := range []string{"node_url: \"ftp://{host}\"", "node_urls: {ch1: \"http://u:p@ch1:8123\"}"} {
		if _, err := Parse([]byte(base + "    " + bad + "\n")); err == nil {
			t.Errorf("%s: want an error", bad)
		}
	}
}

func TestStorage(t *testing.T) {
	c, err := Parse([]byte(base))
	if err != nil {
		t.Fatal(err)
	}
	if c.Storage.Type != StorageFile || c.Storage.Dir != "./clickview-data" || c.Tenant.DataDir != c.Storage.Dir {
		t.Fatalf("default: %+v", c.Storage)
	}
	c, _ = Parse([]byte("tenant:\n  data_dir: /var/lib/cv\n" + base))
	if c.Storage.Dir != "/var/lib/cv" {
		t.Fatalf("tenant.data_dir is the old name of storage.dir: %+v", c.Storage)
	}
	c, _ = Parse([]byte("storage:\n  type: sqlite\n  dir: /data\n" + base))
	if c.Storage.Path != "/data/clickview.db" {
		t.Fatalf("sqlite path: %+v", c.Storage)
	}
	dsn := filepath.Join(t.TempDir(), "dsn")
	os.WriteFile(dsn, []byte("postgres://cv:pw@db/cv\n"), 0o600)
	c, err = Parse([]byte("storage:\n  type: postgres\n  dsn_file: " + dsn + "\n" + base))
	if err != nil || c.Storage.DSN != "postgres://cv:pw@db/cv" {
		t.Fatalf("dsn_file: %v %+v", err, c.Storage)
	}
	for _, bad := range []string{
		"storage:\n  type: mysql\n",
		"storage:\n  type: postgres\n",
		"storage:\n  dsn: postgres://x\n",
		"storage:\n  type: sqlite\n  dsn: postgres://x\n",
		"storage:\n  dir: /a\npro:\n  data_dir: /b\n",
	} {
		if _, err := Parse([]byte(bad + base)); err == nil {
			t.Errorf("accepted:\n%s", bad)
		}
	}
}

func TestPprofOffByDefault(t *testing.T) {
	c, err := Parse([]byte(base))
	if err != nil {
		t.Fatal(err)
	}
	if c.Server.Pprof.Enabled || c.Server.Pprof.Listen != DefaultPprofListen {
		t.Fatalf("want pprof off on %s, got %+v", DefaultPprofListen, c.Server.Pprof)
	}
}

func TestPprofListen(t *testing.T) {
	c, err := Parse([]byte("server:\n  pprof:\n    enabled: true\n    listen: localhost:7070\n" + base))
	if err != nil {
		t.Fatal(err)
	}
	if !c.Server.Pprof.Enabled || c.Server.Pprof.Listen != "localhost:7070" {
		t.Fatalf("got %+v", c.Server.Pprof)
	}
	if _, err := Parse([]byte("server:\n  pprof:\n    enabled: true\n    listen: 0.0.0.0:6060\n" + base)); err == nil || !strings.Contains(err.Error(), "insecure_allow_remote") {
		t.Fatalf("want a non-loopback pprof listener refused, got %v", err)
	}
	if _, err := Parse([]byte("server:\n  pprof:\n    enabled: true\n    listen: 0.0.0.0:6060\n    insecure_allow_remote: true\n" + base)); err != nil {
		t.Fatalf("insecure_allow_remote should allow it: %v", err)
	}
}

func TestTeamIsTheOldNameOfTenant(t *testing.T) {
	c, err := Parse([]byte("team:\n  public_url: https://cv.example.com\n" + base))
	if err != nil {
		t.Fatal(err)
	}
	if c.Tenant.PublicURL != "https://cv.example.com" || c.LegacyTeam != nil {
		t.Fatalf("team: was not moved into tenant: %+v", c.Tenant)
	}
	if _, err := Parse([]byte("team:\n  public_url: a\ntenant:\n  public_url: b\n" + base)); err == nil || !strings.Contains(err.Error(), "keep tenant:") {
		t.Fatalf("want an error when both are set, got %v", err)
	}
}
