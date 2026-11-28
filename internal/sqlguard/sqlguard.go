// Package sqlguard decides what kind of SQL statement the browser sent, so
// the server can apply the user's role before ClickHouse sees it.
//
//	SELECT ...                       -> Read      (viewer, runs with readonly=2)
//	KILL QUERY WHERE query_id = '..' -> Operator  (operator)
//	SYSTEM DROP MARK CACHE           -> Operator
//	OPTIMIZE TABLE t FINAL           -> Write     (admin only)
//
// It is a first line of defence, not the only one: every statement
// classified Read is also sent with readonly=2, so ClickHouse itself
// refuses it if it would change anything.
package sqlguard

import (
	"errors"
	"regexp"
	"strings"
)

type Class int

const (
	// Read statements only look: SELECT, WITH, SHOW, DESCRIBE, EXPLAIN, EXISTS, SET, USE.
	Read Class = iota
	// Operator statements are the safe maintenance commands an operator may run.
	Operator
	// Write is everything else (INSERT, ALTER, DROP, OPTIMIZE, CREATE, GRANT...).
	Write
)

func (c Class) String() string {
	switch c {
	case Read:
		return "read"
	case Operator:
		return "operator"
	default:
		return "write"
	}
}

var (
	ErrEmpty    = errors.New("empty statement")
	ErrMultiple = errors.New("send one statement at a time (found a ';' followed by more SQL)")
)

var readFirst = map[string]bool{
	"SELECT": true, "WITH": true, "SHOW": true, "DESCRIBE": true, "DESC": true,
	"EXPLAIN": true, "EXISTS": true, "SET": true, "USE": true,
}

// operatorRe matches the start of the normalised statement (upper case,
// comments removed, single spaces).
var operatorRe = []*regexp.Regexp{
	regexp.MustCompile(`^KILL (QUERY|MUTATION)\b`),
	regexp.MustCompile(`^SYSTEM FLUSH LOGS\b`),
	regexp.MustCompile(`^SYSTEM FLUSH DISTRIBUTED\b`),
	// SYSTEM DROP MARK CACHE, DROP UNCOMPRESSED CACHE, DROP QUERY CACHE,
	// DROP DNS CACHE... but never SYSTEM DROP REPLICA.
	regexp.MustCompile(`^SYSTEM DROP ([A-Z_]+ ){0,3}CACHE\b`),
	regexp.MustCompile(`^SYSTEM SYNC REPLICA\b`),
	regexp.MustCompile(`^SYSTEM RESTART REPLICAS?\b`),
	// Only START: STOP MERGES and friends can pile up parts and break inserts.
	regexp.MustCompile(`^SYSTEM START [A-Z_ ]+`),
	regexp.MustCompile(`^CHECK TABLE\b`),
}

// Classify returns the statement's class and its normalised first words
// (for audit logs). It refuses more than one statement.
func Classify(sql string) (Class, string, error) {
	norm, err := normalise(sql)
	if err != nil {
		return Write, "", err
	}
	if norm == "" {
		return Write, "", ErrEmpty
	}
	// The head is the start of what was sent (comments included), for
	// audit logs and error messages.
	head := strings.Join(strings.Fields(sql), " ")
	if len(head) > 80 {
		head = head[:80] + "…"
	}
	first := norm
	if i := strings.IndexByte(first, ' '); i >= 0 {
		first = first[:i]
	}
	if readFirst[first] {
		return Read, head, nil
	}
	for _, re := range operatorRe {
		if re.MatchString(norm) {
			return Operator, head, nil
		}
	}
	return Write, head, nil
}

// normalise strips comments and string contents, upper-cases keywords,
// collapses white space and leading parentheses, and fails on a second
// statement. String and identifier contents are replaced by ” / “ so
// they cannot look like keywords.
func normalise(sql string) (string, error) {
	var b strings.Builder
	space := false
	ended := false // saw a top-level ';'
	emit := func(s string) error {
		if ended {
			return ErrMultiple
		}
		if space && b.Len() > 0 {
			b.WriteByte(' ')
		}
		space = false
		b.WriteString(s)
		return nil
	}
	for i := 0; i < len(sql); i++ {
		c := sql[i]
		switch {
		case c == '-' && i+1 < len(sql) && sql[i+1] == '-', c == '#':
			for i < len(sql) && sql[i] != '\n' {
				i++
			}
			space = true
		case c == '/' && i+1 < len(sql) && sql[i+1] == '*':
			end := strings.Index(sql[i+2:], "*/")
			if end < 0 {
				i = len(sql)
			} else {
				i += end + 3
			}
			space = true
		case c == '\'' || c == '"' || c == '`':
			j := i + 1
			for j < len(sql) {
				if sql[j] == '\\' {
					j += 2
					continue
				}
				if sql[j] == c {
					if j+1 < len(sql) && sql[j+1] == c { // doubled quote
						j += 2
						continue
					}
					break
				}
				j++
			}
			if err := emit(string(c) + string(c)); err != nil {
				return "", err
			}
			i = j
		case c == ';':
			ended = true
		case c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\f':
			space = true
		case c == '(' && b.Len() == 0:
			// "(SELECT 1)" starts like SELECT.
		default:
			if err := emit(strings.ToUpper(string(c))); err != nil {
				return "", err
			}
		}
	}
	return b.String(), nil
}
