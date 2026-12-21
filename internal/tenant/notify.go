package tenant

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"mime"
	"net"
	"net/http"
	"net/smtp"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"clickview/internal/config"
)

// Message is what alerts and reports send. Each channel type renders it
// in its own way.
type Message struct {
	// Kind is "alert.firing", "alert.resolved", "alert.error" or "report".
	Kind     string
	Title    string // one line: "[FIRING] Replication lag on prod"
	Text     string // a few lines of plain text
	Link     string // back to clickview, when tenant.public_url is set
	DedupKey string // PagerDuty: same key for firing and resolved
	// Since is when the alert started firing, Every how often its rule runs
	// (Alertmanager: startsAt, and how long the alert stays valid).
	Since time.Time
	Every time.Duration
	// Attachment is a report's result (CSV). Slack gets a preview instead.
	Attachment *Attachment
	Fields     map[string]any // extra JSON for webhooks
}

type Attachment struct {
	Name        string
	ContentType string
	Data        []byte
	Rows        int
}

// Notifier sends messages to the channels in tenant.channels.
type Notifier struct {
	cfg  *config.TenantConfig
	http *http.Client
	// sendMail is net/smtp's, replaced in tests.
	sendMail func(m *config.SMTPConfig, to []string, msg []byte) error
}

func NewNotifier(cfg *config.TenantConfig) *Notifier {
	return &Notifier{cfg: cfg, http: &http.Client{Timeout: 20 * time.Second}, sendMail: smtpSend}
}

// Channels lists the configured channel names and types (never the URLs).
func (n *Notifier) Channels() []map[string]string {
	out := []map[string]string{}
	for _, c := range n.cfg.Channels {
		out = append(out, map[string]string{"name": c.Name, "type": c.Type})
	}
	return out
}

func (n *Notifier) channel(name string) (*config.Channel, error) {
	for i := range n.cfg.Channels {
		if n.cfg.Channels[i].Name == name {
			return &n.cfg.Channels[i], nil
		}
	}
	return nil, fmt.Errorf("no channel named %q in tenant.channels", name)
}

// Send delivers m to every named channel and returns the first error.
func (n *Notifier) Send(ctx context.Context, channels []string, m Message) error {
	var first error
	for _, name := range channels {
		if err := n.send(ctx, name, m); err != nil && first == nil {
			first = fmt.Errorf("channel %s: %w", name, err)
		}
	}
	return first
}

func (n *Notifier) send(ctx context.Context, name string, m Message) error {
	ch, err := n.channel(name)
	if err != nil {
		return err
	}
	switch ch.Type {
	case config.ChannelSlack:
		return n.postJSON(ctx, ch.URL, map[string]any{"text": slackText(m)})
	case config.ChannelWebhook:
		body := map[string]any{"kind": m.Kind, "title": m.Title, "text": m.Text, "link": m.Link, "fields": m.Fields}
		if m.Attachment != nil {
			body["attachment"] = map[string]any{"name": m.Attachment.Name, "content_type": m.Attachment.ContentType, "rows": m.Attachment.Rows, "data": string(m.Attachment.Data)}
		}
		return n.postJSON(ctx, ch.URL, body)
	case config.ChannelPagerDuty:
		return n.pagerDuty(ctx, ch, m)
	case config.ChannelAlertmanager:
		return n.alertmanager(ctx, ch, m)
	case config.ChannelEmail:
		if n.cfg.SMTP == nil {
			return fmt.Errorf("tenant.smtp is not configured")
		}
		return n.sendMail(n.cfg.SMTP, ch.To, buildMail(n.cfg.SMTP.From, ch.To, m))
	}
	return fmt.Errorf("unknown channel type %q", ch.Type)
}

func slackText(m Message) string {
	var b strings.Builder
	icon := map[string]string{"alert.firing": ":red_circle:", "alert.resolved": ":large_green_circle:", "alert.error": ":warning:", "report": ":bar_chart:"}[m.Kind]
	fmt.Fprintf(&b, "%s *%s*\n%s", icon, m.Title, m.Text)
	if a := m.Attachment; a != nil {
		preview := string(a.Data)
		if lines := strings.SplitN(preview, "\n", 21); len(lines) > 20 {
			preview = strings.Join(lines[:20], "\n") + "\n…"
		}
		fmt.Fprintf(&b, "\n%d rows. First lines:\n```%s```", a.Rows, preview)
	}
	if m.Link != "" {
		fmt.Fprintf(&b, "\n<%s|Open in clickview>", m.Link)
	}
	return b.String()
}

func (n *Notifier) postJSON(ctx context.Context, url string, v any) error {
	b, _ := json.Marshal(v)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(b))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "clickview")
	resp, err := n.http.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 300))
		return fmt.Errorf("HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(msg)))
	}
	return nil
}

// pagerDutyURL is the Events API v2 endpoint (a variable for tests).
var pagerDutyURL = "https://events.pagerduty.com/v2/enqueue"

func (n *Notifier) pagerDuty(ctx context.Context, ch *config.Channel, m Message) error {
	action := "trigger"
	switch m.Kind {
	case "alert.resolved":
		action = "resolve"
	case "report":
		return fmt.Errorf("PagerDuty channels take alerts only, not reports")
	}
	return n.postJSON(ctx, pagerDutyURL, map[string]any{
		"routing_key": ch.RoutingKey, "event_action": action, "dedup_key": m.DedupKey,
		"payload": map[string]any{"summary": m.Title, "source": "clickview", "severity": "error", "custom_details": m.Fields},
		"links":   []map[string]string{{"href": m.Link, "text": "clickview"}},
	})
}

// alertmanager posts to Alertmanager's API v2. Alertmanager resolves an
// alert on its own once endsAt passes, so a firing alert is sent again on
// every evaluation (see Tenant.step) with endsAt a few runs ahead; a resolved
// one is sent with endsAt = now.
func (n *Notifier) alertmanager(ctx context.Context, ch *config.Channel, m Message) error {
	now := time.Now().UTC()
	var ends time.Time
	switch m.Kind {
	case "alert.firing":
		ends = now.Add(max(4*m.Every, 5*time.Minute))
	case "alert.resolved":
		ends = now
	case "alert.error":
		return nil // a query error is not an alert; it shows in clickview
	default:
		return fmt.Errorf("Alertmanager channels take alerts only, not reports")
	}
	labels := map[string]string{"alertname": str(m.Fields["rule"]), "cluster": str(m.Fields["cluster"]),
		"rule_id": str(m.Fields["rule_id"]), "source": "clickview", "severity": "warning"}
	for k, v := range ch.Labels {
		labels[k] = v
	}
	start := m.Since
	if start.IsZero() {
		start = now
	}
	alert := map[string]any{
		"labels": labels,
		"annotations": map[string]string{"summary": m.Title, "description": m.Text,
			"value": str(m.Fields["value"]), "threshold": fmt.Sprintf("%s %v", str(m.Fields["op"]), m.Fields["threshold"])},
		"startsAt": start.UTC().Format(time.RFC3339), "endsAt": ends.Format(time.RFC3339),
	}
	if m.Link != "" {
		alert["generatorURL"] = m.Link
	}
	return n.toAllPeers(ctx, ch, []any{alert})
}

// toAllPeers posts to every Alertmanager peer at once, as Alertmanager
// asks of its clients (they de-duplicate between themselves). One peer
// accepting is enough; the others' failures are logged.
func (n *Notifier) toAllPeers(ctx context.Context, ch *config.Channel, body any) error {
	urls := ch.URLs
	if len(urls) == 0 && ch.URL != "" {
		urls = []string{ch.URL}
	}
	errs := make([]error, len(urls))
	var wg sync.WaitGroup
	for i, u := range urls {
		wg.Add(1)
		go func() {
			defer wg.Done()
			errs[i] = n.postJSON(ctx, strings.TrimRight(u, "/")+"/api/v2/alerts", body)
		}()
	}
	wg.Wait()
	ok := 0
	var failed []string
	for i, err := range errs {
		if err == nil {
			ok++
			continue
		}
		peer := redactURL(urls[i])
		slog.Warn("alertmanager: peer refused the alert", "channel", ch.Name, "peer", peer, "err", err)
		failed = append(failed, peer+": "+err.Error())
	}
	if ok == 0 {
		return fmt.Errorf("no Alertmanager peer accepted the alert (%s)", strings.Join(failed, "; "))
	}
	return nil
}

// redactURL hides a password in a peer URL before it is logged.
func redactURL(s string) string {
	if u, err := url.Parse(s); err == nil {
		return u.Redacted()
	}
	return s
}

// str prints a Fields value; a *float64 prints its number.
func str(v any) string {
	switch x := v.(type) {
	case nil:
		return ""
	case string:
		return x
	case *float64:
		if x == nil {
			return ""
		}
		return strconv.FormatFloat(*x, 'g', -1, 64)
	}
	return fmt.Sprint(v)
}

// OfType keeps the channel names of one type.
func (n *Notifier) OfType(names []string, typ string) []string {
	var out []string
	for _, name := range names {
		if ch, err := n.channel(name); err == nil && ch.Type == typ {
			out = append(out, name)
		}
	}
	return out
}

// buildMail makes a plain-text email, with the attachment as a second part.
func buildMail(from string, to []string, m Message) []byte {
	var b bytes.Buffer
	boundary := "clickview-" + strconv.FormatInt(time.Now().UnixNano(), 36)
	fmt.Fprintf(&b, "From: %s\r\nTo: %s\r\nSubject: %s\r\nDate: %s\r\nMIME-Version: 1.0\r\n",
		from, strings.Join(to, ", "), mime.QEncoding.Encode("utf-8", m.Title), time.Now().Format(time.RFC1123Z))
	body := m.Text
	if m.Link != "" {
		body += "\r\n\r\nOpen in clickview: " + m.Link
	}
	if m.Attachment == nil {
		fmt.Fprintf(&b, "Content-Type: text/plain; charset=utf-8\r\n\r\n%s\r\n", body)
		return b.Bytes()
	}
	fmt.Fprintf(&b, "Content-Type: multipart/mixed; boundary=%s\r\n\r\n", boundary)
	fmt.Fprintf(&b, "--%s\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n%s\r\n", boundary, body)
	fmt.Fprintf(&b, "--%s\r\nContent-Type: %s\r\nContent-Disposition: attachment; filename=%q\r\nContent-Transfer-Encoding: base64\r\n\r\n",
		boundary, m.Attachment.ContentType, m.Attachment.Name)
	enc := base64.StdEncoding.EncodeToString(m.Attachment.Data)
	for len(enc) > 76 {
		b.WriteString(enc[:76] + "\r\n")
		enc = enc[76:]
	}
	b.WriteString(enc + "\r\n--" + boundary + "--\r\n")
	return b.Bytes()
}

func smtpSend(m *config.SMTPConfig, to []string, msg []byte) error {
	addr := net.JoinHostPort(m.Host, strconv.Itoa(m.Port))
	var auth smtp.Auth
	if m.Username != "" {
		auth = smtp.PlainAuth("", m.Username, m.Password, m.Host)
	}
	if m.TLS != "tls" {
		// "starttls": net/smtp upgrades when the server offers STARTTLS and
		// PlainAuth refuses to send a password over a plain connection.
		return smtp.SendMail(addr, auth, m.From, to, msg)
	}
	conn, err := tls.DialWithDialer(&net.Dialer{Timeout: 20 * time.Second}, "tcp", addr, &tls.Config{ServerName: m.Host})
	if err != nil {
		return err
	}
	c, err := smtp.NewClient(conn, m.Host)
	if err != nil {
		return err
	}
	defer c.Close()
	if auth != nil {
		if err := c.Auth(auth); err != nil {
			return err
		}
	}
	if err := c.Mail(m.From); err != nil {
		return err
	}
	for _, t := range to {
		if err := c.Rcpt(t); err != nil {
			return err
		}
	}
	w, err := c.Data()
	if err != nil {
		return err
	}
	if _, err := w.Write(msg); err != nil {
		return err
	}
	if err := w.Close(); err != nil {
		return err
	}
	return c.Quit()
}
