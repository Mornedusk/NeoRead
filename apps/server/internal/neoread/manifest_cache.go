package neoread

import (
	"os"
	"path/filepath"
	"slices"
	"sync"
	"time"
)

// Each entry publishes one immutable, validated disk snapshot. OCR results
// come from SQLite and must never be written into the shared snapshot.
const manifestCapacity = 16

type manifestCache struct {
	mu      sync.Mutex
	entries map[string]*manifestEntry
	clock   uint64
}

type manifestEntry struct {
	size     int64
	modified time.Time
	lastUsed uint64
	load     func() (layoutManifest, error)
}

func (s *documentAccess) cachedLayout(id string) (layoutManifest, error) {
	return s.manifests.read(id, filepath.Join(s.analysisDir(id), "manifest.json"))
}

func (c *manifestCache) invalidate(id string) {
	c.mu.Lock()
	delete(c.entries, id)
	c.mu.Unlock()
}

func (c *manifestCache) read(id, path string) (layoutManifest, error) {
	info, err := os.Stat(path)
	if err != nil {
		c.invalidate(id)
		return layoutManifest{}, err
	}
	c.mu.Lock()
	if c.entries == nil {
		c.entries = make(map[string]*manifestEntry)
	}
	entry := c.entries[id]
	if entry == nil || entry.size != info.Size() || !entry.modified.Equal(info.ModTime()) {
		if entry == nil && len(c.entries) >= manifestCapacity {
			oldest := c.clock + 1
			var victim string
			for key, e := range c.entries {
				if e.lastUsed < oldest {
					victim, oldest = key, e.lastUsed
				}
			}
			delete(c.entries, victim)
		}
		entry = &manifestEntry{size: info.Size(), modified: info.ModTime(), load: sync.OnceValues(func() (layoutManifest, error) {
			return readValidatedLayout(path)
		})}
		c.entries[id] = entry
	}
	c.clock++
	entry.lastUsed = c.clock
	c.mu.Unlock()

	// Coalesce concurrent misses without holding the cache lock across I/O.
	m, err := entry.load()
	if err != nil {
		c.mu.Lock()
		if c.entries[id] == entry {
			delete(c.entries, id)
		}
		c.mu.Unlock()
	}
	return m, err
}

func (m layoutManifest) clone() layoutManifest {
	m.Blocks = slices.Clone(m.Blocks)
	for i, b := range m.Blocks {
		m.Blocks[i].OCRLines = slices.Clone(b.OCRLines)
	}
	m.ParsedPages = slices.Clone(m.ParsedPages)
	m.Warnings = slices.Clone(m.Warnings)
	m.Metadata = cloneMetadata(m.Metadata)
	return m
}

func cloneMetadata(m map[string]any) map[string]any {
	if m == nil {
		return nil
	}
	out := make(map[string]any, len(m))
	for k, v := range m {
		out[k] = cloneMetadataValue(v)
	}
	return out
}

func cloneMetadataValue(v any) any {
	switch x := v.(type) {
	case map[string]any:
		return cloneMetadata(x)
	case []any:
		items := make([]any, len(x))
		for i, v := range x {
			items[i] = cloneMetadataValue(v)
		}
		return items
	}
	return v
}
