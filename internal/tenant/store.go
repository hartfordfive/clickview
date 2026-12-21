package tenant

import (
	"encoding/json"
	"fmt"
	"slices"
	"sync"

	"clickview/internal/store"
)

// Collection is a list of records kept in memory and written through to
// the storage backend on every change. Collections are small (tens to
// hundreds of records).
type Collection[T any] struct {
	be    store.Backend // nil: memory only
	name  string
	key   func(*T) string
	mu    sync.RWMutex
	items []T
}

// OpenCollection loads the collection from the backend, or starts empty.
// With a nil backend the collection lives in memory only.
func OpenCollection[T any](be store.Backend, name string, key func(*T) string) (*Collection[T], error) {
	c := &Collection[T]{be: be, name: name, key: key}
	if be == nil {
		return c, nil
	}
	docs, err := be.Load(name)
	if err != nil {
		return nil, err
	}
	for _, d := range docs {
		var v T
		if err := json.Unmarshal(d, &v); err != nil {
			return nil, fmt.Errorf("%s: %w", name, err)
		}
		c.items = append(c.items, v)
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
	return c.put(id, &v)
}

// Update changes the record with this id in place and saves. It reports
// false when there is no such record.
func (c *Collection[T]) Update(id string, f func(*T)) (bool, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for i := range c.items {
		if c.key(&c.items[i]) == id {
			f(&c.items[i])
			return true, c.put(id, &c.items[i])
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
	if c.be == nil {
		return true, nil
	}
	return true, c.be.Delete(c.name, id, c.all)
}

func (c *Collection[T]) put(id string, v *T) error {
	if c.be == nil {
		return nil
	}
	doc, err := json.Marshal(v)
	if err != nil {
		return err
	}
	return c.be.Put(c.name, id, doc, c.all)
}

// all is every record as JSON, for backends that rewrite the whole
// collection (the caller holds the lock).
func (c *Collection[T]) all() ([]json.RawMessage, error) {
	out := make([]json.RawMessage, 0, len(c.items))
	for i := range c.items {
		b, err := json.Marshal(&c.items[i])
		if err != nil {
			return nil, err
		}
		out = append(out, b)
	}
	return out, nil
}
