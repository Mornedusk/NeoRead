package neoread

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"sync"

	"neoread.local/server/internal/harness"
)

// Entries and task preferences are one versioned SQLite value. Only the
// local private directory can authorize an executable for an entry.
type harnessEntry struct {
	ID             string       `json:"id"`
	Kind           harness.Kind `json:"kind"`
	Name           string       `json:"name"`
	Source         string       `json:"source"`
	BindingVersion string       `json:"bindingVersion"`
	file           harness.File
	adapter        harness.Adapter
}
type catalogState struct {
	LibraryID string         `json:"libraryId"`
	Revision  int64          `json:"revision"`
	Entries   []harnessEntry `json:"entries"`
	Config    AIConfig       `json:"config"`
}
type localBinding struct {
	LibraryID, EntryID string
	Kind               harness.Kind
	File               harness.File
}
type HarnessService struct {
	configMu    sync.Mutex
	store       *Store
	libraryRoot string
	directory   string
	catalog     harness.Catalog
	state       catalogState
	raw         string
	loadErr     error
}

func newHarnessService(store *Store, dir string) *HarnessService {
	h := &HarnessService{store: store, catalog: harness.Builtins(), directory: dir}
	if store != nil {
		h.loadErr = h.load()
	}
	return h
}
func (h *HarnessService) load() error {
	if h.directory == "" {
		home, err := os.UserConfigDir()
		if err != nil {
			return err
		}
		h.directory = filepath.Join(home, "NeoRead", "harness-bindings")
	}
	real, root, err := privateDirectory(h.store.Root, h.directory, false)
	if err != nil {
		return err
	}
	h.directory = real
	h.libraryRoot = root
	err = h.store.DB.QueryRow("SELECT value FROM settings WHERE key='ai:catalog'").Scan(&h.raw)
	if errors.Is(err, sql.ErrNoRows) {
		return h.migrate()
	}
	if err != nil {
		return err
	}
	var state catalogState
	if err = json.Unmarshal([]byte(h.raw), &state); err != nil {
		return err
	}
	if !generatedIDPattern.MatchString(state.LibraryID) || state.Revision < 1 {
		return errors.New("无效助手清单")
	}
	seen := map[string]bool{}
	for i, e := range state.Entries {
		if seen[e.ID] || e.ID == "" || h.catalog[e.Kind].Bind == nil {
			return errors.New("无效助手条目")
		}
		seen[e.ID] = true
		if !generatedIDPattern.MatchString(e.BindingVersion) {
			continue
		}
		data, err := os.ReadFile(h.bindingPath(e.BindingVersion))
		var b localBinding
		if err == nil && json.Unmarshal(data, &b) == nil && b.LibraryID == state.LibraryID && b.EntryID == e.ID && b.Kind == e.Kind {
			state.Entries[i].file = b.File
		}
	}
	h.publish(state)
	return nil
}
func (h *HarnessService) bindingPath(version string) string {
	return filepath.Join(h.directory, version+".json")
}

func (h *HarnessService) migrate() error {
	state := catalogState{LibraryID: id(), Entries: []harnessEntry{}}
	legacy := filepath.Join(h.store.Root, "harnesses.json")
	data, err := os.ReadFile(legacy)
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	if err == nil {
		if err = json.Unmarshal(data, &state.Config); err != nil {
			return err
		}
	}
	c := state.Config
	// Only migration can assign the legacy short IDs. Never interpret a
	// string from the imported configuration as an executable path.
	var referencedIDs []string
	rows, err := h.store.DB.Query(`SELECT provider FROM chat_sessions UNION SELECT json_extract(options,'$.provider') FROM translation_restarts WHERE json_valid(options) UNION SELECT json_extract(body,'$.provider') FROM chat_runs WHERE json_valid(body)`)
	if err != nil {
		return err
	}
	for rows.Next() {
		var p sql.NullString
		if err := rows.Scan(&p); err != nil {
			rows.Close()
			return err
		}
		if p.Valid {
			referencedIDs = append(referencedIDs, p.String)
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	// Discover once, then reserve the first installation of each referenced
	// kind for its legacy ID. Missing installations keep an unbound entry.
	h.mergeDiscovered(&state)
	for _, k := range slices.Sorted(maps.Keys(h.catalog)) {
		key := string(k)
		_, m := c.Models[key]
		_, e := c.Efforts[key]
		_, tm := c.TranslationModels[key]
		_, te := c.TranslationEfforts[key]
		if !(slices.Contains(referencedIDs, key) || key == c.Primary || key == c.TranslationProvider || m || e || tm || te) {
			continue
		}
		if i := slices.IndexFunc(state.Entries, func(e harnessEntry) bool { return e.Kind == k }); i >= 0 {
			state.Entries[i].ID = key
		} else {
			state.Entries = append(state.Entries, harnessEntry{ID: key, Kind: k, Name: h.catalog[k].Name, Source: "scan"})
		}
	}
	if err = h.commit(state); err != nil {
		return err
	}
	if data != nil {
		_ = os.Rename(legacy, legacy+".migrated")
	}
	return nil
}

func (h *HarnessService) discover(k harness.Kind) []harness.File {
	return slices.DeleteFunc(harness.Discover(k), func(f harness.File) bool { return containsPath(h.libraryRoot, f.Real) })
}

func (st catalogState) match(kind harness.Kind, f harness.File, except string) string {
	for _, e := range st.Entries {
		if e.ID != except && e.Kind == kind && e.file.Identity == f.Identity {
			return e.ID
		}
	}
	return ""
}

func (h *HarnessService) mergeDiscovered(st *catalogState) []string {
	var added []string
	for _, k := range slices.Sorted(maps.Keys(h.catalog)) {
		for _, f := range h.discover(k) {
			if st.match(k, f, "") != "" {
				continue
			}
			e := harnessEntry{ID: id(), Kind: k, Name: h.catalog[k].Name, Source: "scan", BindingVersion: id(), file: f}
			st.Entries = append(st.Entries, e)
			added = append(added, e.ID)
		}
	}
	return added
}

func (h *HarnessService) publish(state catalogState) {
	for i, e := range state.Entries {
		if e.adapter == nil {
			state.Entries[i].adapter = h.catalog[e.Kind].Bind(harness.Target{EntryID: e.ID, Label: e.Name, File: e.file})
		}
	}
	if state.Config.Models == nil {
		state.Config.Models = map[string]string{}
	}
	h.state = state
}

var errChanged = errors.New("助手设置已更新，请检查后重试")

// Called under configMu. Each new authorization is durable before the
// compare-and-swap. A failed write leaves the previous generation usable.
func (h *HarnessService) commit(next catalogState) error {
	next.Revision++
	if next.Config.Models == nil {
		next.Config.Models = map[string]string{}
	}
	data, err := json.Marshal(next)
	if err != nil {
		return err
	}
	old := map[string]bool{}
	for _, e := range h.state.Entries {
		if e.file.Path != "" {
			old[e.BindingVersion] = true
		}
	}
	var created []string
	committed := false
	defer func() {
		if !committed {
			for _, path := range created {
				_ = os.Remove(path)
			}
		}
	}()
	for _, e := range next.Entries {
		if e.file.Path == "" {
			continue
		}
		if old[e.BindingVersion] {
			delete(old, e.BindingVersion)
			continue
		}
		binding, _ := json.Marshal(localBinding{next.LibraryID, e.ID, e.Kind, e.file})
		path := h.bindingPath(e.BindingVersion)
		if err := atomicFile(path, binding); err != nil {
			return err
		}
		created = append(created, path)
	}
	// One statement is the full SQLite transaction including all references.
	result, err := h.store.DB.Exec(`INSERT INTO settings(key,value) VALUES('ai:catalog',?)
 ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE settings.value=?`, string(data), h.raw)
	if err != nil {
		return err
	}
	if count, err := result.RowsAffected(); err != nil || count != 1 {
		return errChanged
	}
	committed = true
	h.raw = string(data)
	h.publish(next)
	for version := range old {
		_ = os.Remove(h.bindingPath(version))
	}
	return nil
}
func (h *HarnessService) snapshot() catalogState {
	h.configMu.Lock()
	defer h.configMu.Unlock()
	return h.state
}
func (st catalogState) etag() string { return fmt.Sprintf(`"%d"`, st.Revision) }
func (st catalogState) entry(key string) harnessEntry {
	for _, e := range st.Entries {
		if e.ID == key {
			return e
		}
	}
	return harnessEntry{}
}
func (h *HarnessService) validAgent(key string) bool { return h.snapshot().entry(key).adapter != nil }
func (h *HarnessService) aiConfig() AIConfig {
	h.configMu.Lock()
	defer h.configMu.Unlock()
	return h.readAIConfig()
}
func (h *HarnessService) readAIConfig() AIConfig {
	c := h.state.Config
	c.entries = h.state.Entries
	return c
}
func (c AIConfig) entry(key string) harnessEntry { return catalogState{Entries: c.entries}.entry(key) }
func (c AIConfig) ready(key string) bool {
	a := c.entry(key).adapter
	return a != nil && a.Detect(context.Background()).Available
}

// Check both the requested location and its existing ancestor before
// MkdirAll. Harness bindings may follow aliases outside the library.
func privateDirectory(library, dir string, rejectLinks bool) (string, string, error) {
	unsafe := errors.New("本机配置目录必须位于库外")
	root, err := filepath.Abs(library)
	dir = filepath.Clean(dir)
	if err != nil || !filepath.IsAbs(dir) || containsPath(root, dir) {
		return "", "", unsafe
	}
	root, err = filepath.EvalSymlinks(root)
	if err != nil {
		return "", "", err
	}
	parent := dir
	for {
		_, err = os.Lstat(parent)
		if !errors.Is(err, os.ErrNotExist) || filepath.Dir(parent) == parent {
			break
		}
		parent = filepath.Dir(parent)
	}
	check := func(path string) (string, error) {
		real, err := filepath.EvalSymlinks(path)
		if err != nil {
			return "", err
		}
		if rejectLinks {
			// Windows junctions are ModeIrregular, not ModeSymlink. EvalSymlinks
			// alone does not resolve them. Require ordinary directory components
			// and compare identities in case the library itself uses an alias.
			libraryInfo, err := os.Stat(root)
			if err != nil {
				return "", err
			}
			for current := path; ; current = filepath.Dir(current) {
				info, err := os.Lstat(current)
				if err != nil || !info.IsDir() || os.SameFile(info, libraryInfo) {
					return "", unsafe
				}
				if filepath.Dir(current) == current {
					break
				}
			}
		}
		suffix, err := filepath.Rel(path, dir)
		if err != nil || containsPath(root, filepath.Join(real, suffix)) {
			return "", unsafe
		}
		return real, nil
	}
	real, err := check(parent)
	if err != nil {
		return "", "", err
	}
	if parent != dir {
		if err = os.MkdirAll(dir, 0700); err != nil {
			return "", "", err
		}
		real, err = check(dir)
		if err != nil {
			return "", "", err
		}
	}
	info, err := os.Stat(real)
	if err != nil || !info.IsDir() {
		return "", "", unsafe
	}
	return real, root, nil
}
