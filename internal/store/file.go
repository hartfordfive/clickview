package store

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
)

// File keeps each collection as <dir>/<collection>.json (a JSON array,
// rewritten through a temporary file and a rename so a crash never leaves
// half a file) and the audit log as <dir>/audit/audit-YYYY-MM-DD.jsonl,
// one file per UTC day.
type File struct {
	dir string

	mu  sync.Mutex // audit file
	day string
	f   *os.File
}

func OpenFile(dir string) (*File, error) {
	if dir == "" {
		return nil, fmt.Errorf("storage: the file backend needs a directory")
	}
	if err := os.MkdirAll(filepath.Join(dir, "audit"), 0o700); err != nil {
		return nil, fmt.Errorf("storage: %w", err)
	}
	return &File{dir: dir}, nil
}

func (s *File) Kind() string { return "file" }

func (s *File) Load(collection string) ([]json.RawMessage, error) {
	path := filepath.Join(s.dir, collection+".json")
	b, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var docs []json.RawMessage
	if err := json.Unmarshal(b, &docs); err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	return docs, nil
}

func (s *File) Put(collection, _ string, _ json.RawMessage, all func() ([]json.RawMessage, error)) error {
	return s.rewrite(collection, all)
}

func (s *File) Delete(collection, _ string, all func() ([]json.RawMessage, error)) error {
	return s.rewrite(collection, all)
}

func (s *File) rewrite(collection string, all func() ([]json.RawMessage, error)) error {
	docs, err := all()
	if err != nil {
		return err
	}
	if docs == nil {
		docs = []json.RawMessage{}
	}
	b, err := json.MarshalIndent(docs, "", "  ")
	if err != nil {
		return err
	}
	return writeFileAtomic(filepath.Join(s.dir, collection+".json"), b)
}

func (s *File) AppendEvent(t time.Time, doc json.RawMessage) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	day := t.UTC().Format("2006-01-02")
	if s.f == nil || day != s.day {
		if s.f != nil {
			s.f.Close()
		}
		f, err := os.OpenFile(s.auditPath(day), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
		if err != nil {
			s.f = nil
			return err
		}
		s.f, s.day = f, day
	}
	_, err := s.f.Write(append(slices.Clone(doc), '\n'))
	return err
}

func (s *File) auditPath(day string) string {
	return filepath.Join(s.dir, "audit", "audit-"+day+".jsonl")
}

// days lists the days that have an audit file, newest first.
func (s *File) days() []string {
	m, _ := filepath.Glob(filepath.Join(s.dir, "audit", "audit-*.jsonl"))
	var out []string
	for _, p := range m {
		out = append(out, strings.TrimSuffix(strings.TrimPrefix(filepath.Base(p), "audit-"), ".jsonl"))
	}
	slices.Sort(out)
	slices.Reverse(out)
	return out
}

func (s *File) Events(from, to time.Time, fn func(json.RawMessage) bool) error {
	s.mu.Lock()
	days := s.days()
	s.mu.Unlock()
	for _, d := range days {
		if !from.IsZero() && d < from.UTC().Format("2006-01-02") {
			break
		}
		if !to.IsZero() && d > to.UTC().Format("2006-01-02") {
			continue
		}
		lines, err := readLines(s.auditPath(d))
		if err != nil {
			return err
		}
		for i := len(lines) - 1; i >= 0; i-- {
			if !fn(lines[i]) {
				return nil
			}
		}
	}
	return nil
}

func (s *File) PruneEvents(before time.Time) error {
	cut := before.UTC().Format("2006-01-02")
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, d := range s.days() {
		if d < cut {
			os.Remove(s.auditPath(d))
		}
	}
	return nil
}

func (s *File) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.f != nil {
		err := s.f.Close()
		s.f = nil
		return err
	}
	return nil
}

func readLines(path string) ([]json.RawMessage, error) {
	f, err := os.Open(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer f.Close()
	var out []json.RawMessage
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 64<<10), 4<<20)
	for sc.Scan() {
		if len(sc.Bytes()) > 0 {
			out = append(out, json.RawMessage(slices.Clone(sc.Bytes())))
		}
	}
	return out, sc.Err()
}

func writeFileAtomic(path string, b []byte) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), ".tmp-*")
	if err != nil {
		return err
	}
	if _, err := tmp.Write(b); err != nil {
		tmp.Close()
		os.Remove(tmp.Name())
		return err
	}
	if err := tmp.Close(); err != nil {
		os.Remove(tmp.Name())
		return err
	}
	if err := os.Chmod(tmp.Name(), 0o600); err != nil {
		os.Remove(tmp.Name())
		return err
	}
	return os.Rename(tmp.Name(), path)
}
