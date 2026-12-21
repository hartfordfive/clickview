package tenant

import (
	"fmt"
	"maps"
	"strings"
	"time"
)

// UserPrefs is what one user's browser remembers (the "clickview.*"
// localStorage keys: page choices, SQL console tabs and history, Explore's
// dynamic fields and columns…), kept on the server so it follows the user
// to another browser and survives clearing the browser's data.
type UserPrefs struct {
	User    string            `json:"user"`
	Values  map[string]string `json:"values"`
	Updated time.Time         `json:"updated"`
}

// Preference limits: generous for console tabs and history, small enough
// that one user cannot fill the store.
const (
	MaxPrefKeys   = 2000
	MaxPrefKeyLen = 300
	MaxPrefsBytes = 4 << 20
)

// PrefsOf returns a copy of the user's preferences (empty if none).
func (p *Tenant) PrefsOf(user string) map[string]string {
	u, ok := p.Prefs.Get(user)
	if !ok || u.Values == nil {
		return map[string]string{}
	}
	return maps.Clone(u.Values)
}

// SetPrefs applies changes to the user's preferences: a nil value
// deletes the key. With replace, keys not in changes are dropped.
func (p *Tenant) SetPrefs(user string, changes map[string]*string, replace bool) error {
	vals := map[string]string{}
	if !replace {
		vals = p.PrefsOf(user)
	}
	for k, v := range changes {
		if !strings.HasPrefix(k, "clickview.") || len(k) > MaxPrefKeyLen {
			return fmt.Errorf("preference key %q: must start with clickview. and be at most %d characters", k, MaxPrefKeyLen)
		}
		if v == nil {
			delete(vals, k)
		} else {
			vals[k] = *v
		}
	}
	size := 0
	for k, v := range vals {
		size += len(k) + len(v)
	}
	if len(vals) > MaxPrefKeys || size > MaxPrefsBytes {
		return fmt.Errorf("preferences are limited to %d keys and %d MB per user", MaxPrefKeys, MaxPrefsBytes>>20)
	}
	return p.Prefs.Put(UserPrefs{User: user, Values: vals, Updated: p.now().UTC()})
}
