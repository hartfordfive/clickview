package pro

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"sync"
)

// Collection is a list of records saved as one JSON file, e.g.
// <data_dir>/alerts.json. It is small (tens to hundreds of records), so it
// is kept in memory and the whole file is rewritten on every change, through
// a temporary file and a rename so a crash never leaves half a file.
type Collection[T any] struct {
	path  string
	key   func(*T) string
	mu    sync.RWMutex
	items []T
}

// OpenCollection loads <dir>/<name>.json, or starts empty. With dir ""
// the collection lives in memory only (the free edition).
func OpenCollection[T any](dir, name string, key func(*T) string) (*Collection[T], error) {
	c := &Collection[T]{key: key}
	if dir == "" {
		return c, nil
	}
	c.path = filepath.Join(dir, name+".json")
	b, err := os.ReadFile(c.path)
	if errors.Is(err, fs.ErrNotExist) {
		return c, nil
	}
	if err != nil {
		return nil, err
	}
	if err := json.Unmarshal(b, &c.items); err != nil {
		return nil, fmt.Errorf("%s: %w", c.path, err)
	}
	return c, nil
}

// List returns a copy of every record, in insertion order.
func (c *Collection[T]) List() []T {
	c.mu.RLock()
	defer c.mu.RUnlock()
	if len(c.items) == 0 {
		return []T{} // JSON [] rather than null
	}
	return slices.Clone(c.items)
}

// Get returns the record with this id.
func (c *Collection[T]) Get(id string) (T, bool) {
	c.mu.RLock()
	defer c.mu.RUnlock()
	for i := range c.items {
		if c.key(&c.items[i]) == id {
			return c.items[i], true
		}
	}
	var zero T
	return zero, false
}

// Put adds the record, or replaces the one with the same id, and saves.
func (c *Collection[T]) Put(v T) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	id := c.key(&v)
	i := slices.IndexFunc(c.items, func(x T) bool { return c.key(&x) == id })
	if i >= 0 {
		c.items[i] = v
	} else {
		c.items = append(c.items, v)
	}
	return c.save()
}

// Update changes the record with this id in place and saves. It reports
// false when there is no such record.
func (c *Collection[T]) Update(id string, f func(*T)) (bool, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for i := range c.items {
		if c.key(&c.items[i]) == id {
			f(&c.items[i])
			return true, c.save()
		}
	}
	return false, nil
}

// Delete removes the record with this id and saves.
func (c *Collection[T]) Delete(id string) (bool, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	n := len(c.items)
	c.items = slices.DeleteFunc(c.items, func(x T) bool { return c.key(&x) == id })
	if len(c.items) == n {
		return false, nil
	}
	return true, c.save()
}

func (c *Collection[T]) save() error {
	if c.path == "" {
		return nil
	}
	b, err := json.MarshalIndent(c.items, "", "  ")
	if err != nil {
		return err
	}
	return writeFileAtomic(c.path, b)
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
