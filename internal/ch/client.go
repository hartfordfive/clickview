// Package ch is a tiny ClickHouse HTTP-interface client: it knows how to
// authenticate, fail over between the URLs of a cluster, pass query
// settings and report how long each call took. It does not model SQL;
// callers send a statement and get the raw response (JSON by default).
package ch

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"clickview/internal/config"
)

// Observer is called after every request; the metrics package uses it to
// record latency histograms. status is 0 when the request failed outright.
// kind is a low-cardinality label such as "ui", "console" or "poll".
type Observer func(cluster, kind string, status int, d time.Duration)

type Client struct {
	cfg      *config.Cluster
	http     *http.Client
	next     atomic.Uint32
	observer Observer
}

// maxResponse caps how much of one ClickHouse response is read.
const maxResponse = 64 << 20

// Response is a raw ClickHouse response.
type Response struct {
	Status      int
	ContentType string
	Body        []byte
	// Server is the display name of the node that answered.
	Server string
	// QueryID is the query_id ClickHouse ran the statement under.
	QueryID string
	// Summary is the X-ClickHouse-Summary header (rows/bytes read, written...).
	Summary json.RawMessage
}

// Options tune one statement.
type Options struct {
	// Kind labels the request in metrics and prefixes the query_id
	// ("clickview-<kind>-..."), so clickview's own queries can be told apart.
	Kind string
	// Settings are ClickHouse query settings sent as URL parameters.
	Settings url.Values
	// ReadOnly runs the statement with readonly=2: ClickHouse itself then
	// refuses anything that writes data or changes schema.
	ReadOnly bool
	// QueryID overrides the generated query id.
	QueryID string
}

func New(cfg *config.Cluster, obs Observer) (*Client, error) {
	tlsCfg := &tls.Config{MinVersion: tls.VersionTLS12, InsecureSkipVerify: cfg.TLS.InsecureSkipVerify} //nolint:gosec // opt-in via config, warned about at startup
	if cfg.TLS.CAFile != "" {
		pem, err := os.ReadFile(cfg.TLS.CAFile)
		if err != nil {
			return nil, fmt.Errorf("cluster %s: read ca_file: %w", cfg.Name, err)
		}
		pool := x509.NewCertPool()
		if !pool.AppendCertsFromPEM(pem) {
			return nil, fmt.Errorf("cluster %s: ca_file has no certificates", cfg.Name)
		}
		tlsCfg.RootCAs = pool
	}
	if cfg.TLS.CertFile != "" {
		cert, err := tls.LoadX509KeyPair(cfg.TLS.CertFile, cfg.TLS.KeyFile)
		if err != nil {
			return nil, fmt.Errorf("cluster %s: load client cert: %w", cfg.Name, err)
		}
		tlsCfg.Certificates = []tls.Certificate{cert}
	}
	tr := http.DefaultTransport.(*http.Transport).Clone()
	tr.TLSClientConfig = tlsCfg
	tr.MaxIdleConnsPerHost = 10
	if obs == nil {
		obs = func(string, string, int, time.Duration) {}
	}
	hc := &http.Client{
		Transport: tr,
		Timeout:   cfg.Timeout.Duration,
		// Never follow redirects: ClickHouse does not send them, and
		// following one could carry the credentials somewhere unexpected.
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	return &Client{cfg: cfg, http: hc, observer: obs}, nil
}

func (c *Client) Name() string            { return c.cfg.Name }
func (c *Client) Config() *config.Cluster { return c.cfg }

// NewQueryID returns "clickview-<kind>-<random>".
func NewQueryID(kind string) string {
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	if kind == "" {
		kind = "ui"
	}
	return "clickview-" + kind + "-" + hex.EncodeToString(b)
}

// Do sends one SQL statement. URLs are tried round-robin; a connection
// error moves on to the next URL, a ClickHouse error does not (it would
// fail the same way on every node).
func (c *Client) Do(ctx context.Context, sql string, o Options) (*Response, error) {
	q := url.Values{}
	// Defaults first so that o.Settings can override them.
	q.Set("default_format", "JSON")
	q.Set("output_format_json_quote_64bit_integers", "0")
	q.Set("output_format_json_quote_denormals", "1")
	// Buffer the result so that an exception becomes an HTTP error status
	// instead of text appended to a 200 response.
	q.Set("wait_end_of_query", "1")
	// clusterAllReplicas() keeps working when a node is down.
	q.Set("skip_unavailable_shards", "1")
	for k, vs := range o.Settings {
		for _, v := range vs {
			q.Set(k, v)
		}
	}
	if o.ReadOnly {
		q.Set("readonly", "2")
	} else {
		q.Del("readonly")
	}
	qid := o.QueryID
	if qid == "" {
		qid = NewQueryID(o.Kind)
	}
	q.Set("query_id", qid)
	kind := o.Kind
	if kind == "" {
		kind = "ui"
	}

	n := len(c.cfg.URLs)
	start := int(c.next.Add(1)) % n
	var lastErr error
	for i := 0; i < n; i++ {
		base := c.cfg.URLs[(start+i)%n]
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, base+"/?"+q.Encode(), bytes.NewReader([]byte(sql)))
		if err != nil {
			return nil, err
		}
		req.Header.Set("Content-Type", "text/plain; charset=utf-8")
		// Headers, not URL parameters, so the password never lands in a log.
		if c.cfg.Username != "" {
			req.Header.Set("X-ClickHouse-User", c.cfg.Username)
			req.Header.Set("X-ClickHouse-Key", c.cfg.Password)
		}
		t0 := time.Now()
		resp, err := c.http.Do(req)
		if err != nil {
			c.observer(c.cfg.Name, kind, 0, time.Since(t0))
			lastErr = err
			if ctx.Err() != nil {
				break
			}
			continue
		}
		data, err := io.ReadAll(io.LimitReader(resp.Body, maxResponse+1))
		resp.Body.Close()
		c.observer(c.cfg.Name, kind, resp.StatusCode, time.Since(t0))
		if err != nil {
			return nil, err
		}
		if len(data) > maxResponse {
			return nil, fmt.Errorf("cluster %s: response larger than %d MB, add a LIMIT or select fewer columns", c.cfg.Name, maxResponse>>20)
		}
		r := &Response{
			Status: resp.StatusCode, ContentType: resp.Header.Get("Content-Type"), Body: data,
			Server: resp.Header.Get("X-ClickHouse-Server-Display-Name"), QueryID: resp.Header.Get("X-ClickHouse-Query-Id"),
		}
		if s := resp.Header.Get("X-ClickHouse-Summary"); s != "" && json.Valid([]byte(s)) {
			r.Summary = json.RawMessage(s)
		}
		return r, nil
	}
	return nil, fmt.Errorf("cluster %s unreachable: %w", c.cfg.Name, lastErr)
}

// Result is the JSON output format.
type Result[T any] struct {
	Meta []struct {
		Name string `json:"name"`
		Type string `json:"type"`
	} `json:"meta"`
	Data       []T   `json:"data"`
	Rows       int   `json:"rows"`
	Statistics Stats `json:"statistics"`
}

type Stats struct {
	Elapsed   float64 `json:"elapsed"`
	RowsRead  int64   `json:"rows_read"`
	BytesRead int64   `json:"bytes_read"`
}

// Select runs a read-only statement and decodes its rows into []T.
func Select[T any](ctx context.Context, c *Client, kind, sql string) ([]T, error) {
	r, err := c.Do(ctx, sql, Options{Kind: kind, ReadOnly: true})
	if err != nil {
		return nil, err
	}
	if r.Status/100 != 2 {
		return nil, ErrorFrom(r)
	}
	var out Result[T]
	if err := json.Unmarshal(r.Body, &out); err != nil {
		return nil, fmt.Errorf("decode ClickHouse response: %w", err)
	}
	return out.Data, nil
}

// Exec runs a statement that may write (KILL, SYSTEM...) and decodes any rows.
func Exec[T any](ctx context.Context, c *Client, kind, sql string) ([]T, error) {
	r, err := c.Do(ctx, sql, Options{Kind: kind})
	if err != nil {
		return nil, err
	}
	if r.Status/100 != 2 {
		return nil, ErrorFrom(r)
	}
	if len(bytes.TrimSpace(r.Body)) == 0 {
		return nil, nil
	}
	var out Result[T]
	if err := json.Unmarshal(r.Body, &out); err != nil {
		return nil, fmt.Errorf("decode ClickHouse response: %w", err)
	}
	return out.Data, nil
}

// Error is a ClickHouse exception.
type Error struct {
	Status  int
	Code    int    // ClickHouse error code, e.g. 60 for UNKNOWN_TABLE
	Name    string // e.g. UNKNOWN_TABLE
	Message string
}

var codeRe = regexp.MustCompile(`^Code: (\d+)\. (?:DB::Exception: )?(.*?)(?: \(([A-Z_]+)\))?(?: \(version [^)]*\))?\s*$`)

func (e *Error) Error() string {
	if e.Code != 0 {
		return fmt.Sprintf("ClickHouse error %d %s: %s", e.Code, e.Name, e.Message)
	}
	return fmt.Sprintf("ClickHouse returned %d: %s", e.Status, e.Message)
}

// ErrorFrom builds an Error from a non-2xx response.
func ErrorFrom(r *Response) *Error {
	msg := strings.TrimSpace(string(truncate(r.Body, 2048)))
	e := &Error{Status: r.Status, Message: msg}
	if m := codeRe.FindStringSubmatch(strings.SplitN(msg, "\n", 2)[0]); m != nil {
		e.Code, _ = strconv.Atoi(m[1])
		e.Message, e.Name = m[2], m[3]
	}
	if e.Code == 164 && strings.Contains(e.Message, "Cannot modify") {
		e.Message += " — the ClickHouse account clickview uses has readonly=1, which forbids the query settings clickview sends. Use readonly=2 (or grants) instead, see SETUP.md."
	}
	return e
}

func IsError(err error) (*Error, bool) {
	var e *Error
	ok := errors.As(err, &e)
	return e, ok
}

func truncate(b []byte, n int) []byte {
	if len(b) > n {
		return b[:n]
	}
	return b
}

// Quote returns s as a ClickHouse string literal: 'it”s' style is not
// used; backslash escapes are, which ClickHouse always accepts.
func Quote(s string) string {
	var b strings.Builder
	b.WriteByte('\'')
	for _, r := range s {
		switch r {
		case '\\':
			b.WriteString(`\\`)
		case '\'':
			b.WriteString(`\'`)
		case '\n':
			b.WriteString(`\n`)
		case '\r':
			b.WriteString(`\r`)
		case '\t':
			b.WriteString(`\t`)
		case 0:
			b.WriteString(`\0`)
		default:
			b.WriteRune(r)
		}
	}
	b.WriteByte('\'')
	return b.String()
}

// Ident returns s as a back-quoted identifier.
func Ident(s string) string {
	return "`" + strings.NewReplacer("\\", "\\\\", "`", "\\`").Replace(s) + "`"
}

// ForNode returns a client that talks to one node only, at url, with the
// same credentials and TLS settings. timeout replaces the cluster timeout
// when not zero (moving a large part can take longer than a page query).
func (c *Client) ForNode(url string, timeout time.Duration) (*Client, error) {
	cfg := *c.cfg
	cfg.URLs = []string{url}
	if timeout > 0 {
		cfg.Timeout.Duration = timeout
	}
	return New(&cfg, c.observer)
}
