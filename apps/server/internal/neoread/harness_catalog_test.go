package neoread

import (
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func executableFixture(t *testing.T, dir, name string) string {
	t.Helper()
	if runtime.GOOS == "windows" {
		name += ".cmd"
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, name)
	if err := os.WriteFile(path, []byte("fixture"), 0700); err != nil {
		t.Fatal(err)
	}
	return path
}
func freshCatalog(t *testing.T, dirs ...string) *Server {
	t.Helper()
	store, err := OpenStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { store.DB.Close() })
	t.Setenv("NEOREAD_HARNESS_DIR", t.TempDir())
	t.Setenv("PATH", strings.Join(dirs, string(os.PathListSeparator)))
	for _, key := range []string{"APPDATA", "LOCALAPPDATA", "USERPROFILE", "HOME"} {
		t.Setenv(key, t.TempDir())
	}
	srv := NewServer(store, "test-secret", "")
	t.Cleanup(srv.Close)
	return srv
}
func catalogCall(t *testing.T, s *Server, method, path, tag string, body any, code int) providerSnapshot {
	t.Helper()
	r := httptest.NewRequest(method, "http://127.0.0.1:17840"+path, strings.NewReader(jsonText(body)))
	r.Header.Set("Authorization", "Bearer test-secret")
	if tag != "" {
		r.Header.Set("If-Match", tag)
	}
	w := httptest.NewRecorder()
	s.Handler().ServeHTTP(w, r)
	if w.Code != code {
		t.Fatalf("%s %s = %d: %s", method, path, w.Code, w.Body.String())
	}
	var result providerSnapshot
	if code < 300 {
		if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil {
			t.Fatal(err)
		}
		if w.Header().Get("ETag") != s.snapshot().etag() || result.Revision != s.snapshot().Revision {
			t.Fatal("inconsistent ETag")
		}
	}
	return result
}
func TestHarnessCatalogInitialDiscovery(t *testing.T) {
	first, second := t.TempDir(), t.TempDir()
	a := executableFixture(t, first, "codex")
	b := executableFixture(t, second, "codex")
	c := executableFixture(t, first, "claude")
	s := freshCatalog(t, first, second, first)
	if s.loadErr != nil || s.snapshot().Revision != 1 || s.aiConfig().Primary != "" {
		t.Fatal("unexpected initial catalog", s.loadErr, s.snapshot())
	}
	list := func() map[string]string {
		t.Helper()
		before := s.snapshot().etag()
		resp := request(t, s, "GET", "/api/providers", nil)
		var providers []providerView
		if resp.Code != 200 || json.Unmarshal(resp.Body.Bytes(), &providers) != nil || s.snapshot().etag() != before {
			t.Fatal("expected a read-only provider list", resp.Body.String())
		}
		ids := map[string]string{}
		for _, p := range providers {
			if !p.Available || p.Source != "scan" || p.ID == "" || ids[p.Binary] != "" {
				t.Fatal("unexpected initial provider", p)
			}
			ids[p.Binary] = p.ID
		}
		return ids
	}
	initial := list()
	if initial[a] == "" || initial[b] == "" || initial[c] == "" || initial[a] == initial[b] {
		t.Fatal("missing installations before opening settings", initial)
	}
	catalogCall(t, s, "DELETE", "/api/providers/"+initial[a], s.snapshot().etag(), nil, 200)
	if current := list(); current[a] != "" || current[b] != initial[b] || current[c] != initial[c] {
		t.Fatal("GET changed membership", current)
	}
	scan := catalogCall(t, s, "POST", "/api/providers/scan", s.snapshot().etag(), nil, 200)
	if current := list(); len(scan.AddedIDs) != 1 || current[a] != scan.AddedIDs[0] || current[a] == initial[a] || current[b] != initial[b] {
		t.Fatal("rescan did not restore only the missing program", current)
	}
}

func TestHarnessCatalogScanAndDelete(t *testing.T) {
	s := freshCatalog(t)
	initial := request(t, s, "GET", "/api/providers", nil).Body.String()
	if len(s.snapshot().Entries) == 0 && strings.TrimSpace(initial) != "[]" {
		t.Fatal("empty catalog must be an array", initial)
	}
	dir := filepath.Join(t.TempDir(), "工具 (A) & B ! %PATH%")
	a := executableFixture(t, dir, "codex")
	b := executableFixture(t, t.TempDir(), "other")
	t.Setenv("PATH", dir+string(os.PathListSeparator)+dir)
	tag := s.snapshot().etag()
	if w := request(t, s, "GET", "/api/providers", nil); w.Code != 200 || w.Body.String() != initial || s.snapshot().etag() != tag {
		t.Fatal(w.Body.String())
	}
	if w := request(t, s, "GET", "/api/providers/candidates?kind=codex", nil); !strings.Contains(w.Body.String(), "codex") || s.snapshot().etag() != tag {
		t.Fatal(w.Body.String())
	}
	catalogCall(t, s, "POST", "/api/providers/scan", "", nil, 428)
	snap := catalogCall(t, s, "POST", "/api/providers/scan", tag, nil, 200)
	var key string
	for _, p := range snap.Providers {
		if p.Binary == a {
			key = p.ID
		}
	}
	if key == "" {
		t.Fatal(snap)
	}
	catalogCall(t, s, "DELETE", "/api/providers/"+key, tag, nil, 412)
	tag = s.snapshot().etag()
	second := catalogCall(t, s, "POST", "/api/providers/scan", tag, nil, 200)
	if second.Revision != snap.Revision || len(second.AddedIDs) != 0 {
		t.Fatal(second)
	}
	catalogCall(t, s, "POST", "/api/providers", tag, map[string]string{"kind": "codex", "path": a}, 409)
	c := AIConfig{Primary: key, Models: map[string]string{key: "chat"}, TranslationModels: map[string]string{key: "t"}, Efforts: map[string]map[string]string{key: {"chat": "high"}}}
	catalogCall(t, s, "PUT", "/api/ai/config", tag, c, 200)
	old := s.aiConfig()
	options := snapshotTranslationOptions(old)
	rename := catalogCall(t, s, "PATCH", "/api/providers/"+key, s.snapshot().etag(), map[string]string{"name": "custom"}, 200)
	if rename.Config.Models[key] != "chat" || s.snapshot().entry(key).BindingVersion != options.BindingVersion {
		t.Fatal(rename)
	}
	change := catalogCall(t, s, "PATCH", "/api/providers/"+key, s.snapshot().etag(), map[string]string{"path": b}, 200)
	if len(change.Config.Models)+len(change.Config.Efforts)+len(change.Config.TranslationModels) != 0 || change.Config.Primary != key || options.apply(s.aiConfig()).translationProvider() != "" {
		t.Fatal(change)
	}
	if old.entry(key).adapter.Detect(t.Context()).Binary != a {
		t.Fatal("changed a running generation")
	}
	scan := catalogCall(t, s, "POST", "/api/providers/scan", s.snapshot().etag(), nil, 200)
	if len(scan.AddedIDs) != 1 || scan.AddedIDs[0] == key || s.snapshot().entry(key).Name != "custom" || s.snapshot().entry(key).file.Path != b {
		t.Fatal(scan)
	}
	replacement := scan.AddedIDs[0]
	c = AIConfig{Primary: replacement, TranslationProvider: key, Models: map[string]string{key: "m"}}
	catalogCall(t, s, "PUT", "/api/ai/config", s.snapshot().etag(), c, 200)
	catalogCall(t, s, "DELETE", "/api/providers/"+key+"?replaceTranslation="+key, s.snapshot().etag(), nil, 409)
	deleted := catalogCall(t, s, "DELETE", "/api/providers/"+key, s.snapshot().etag(), nil, 200)
	if !deleted.Config.TranslationPaused || deleted.Config.translationProvider() != "" || deleted.Config.Primary != replacement || len(deleted.Config.Models) != 0 {
		t.Fatal(deleted)
	}
	catalogCall(t, s, "DELETE", "/api/providers/"+replacement, s.snapshot().etag(), nil, 200)
	if reopened := newHarnessService(s.Store, s.directory); reopened.snapshot().entry(replacement).adapter != nil || reopened.aiConfig().Primary != "" || reopened.loadErr != nil {
		t.Fatal("revived on restart", reopened.loadErr)
	}
	rescan := catalogCall(t, s, "POST", "/api/providers/scan", s.snapshot().etag(), nil, 200)
	if len(rescan.AddedIDs) != 1 || rescan.AddedIDs[0] == replacement || rescan.Config.Primary != "" {
		t.Fatal(rescan)
	}
}
func TestHarnessBindingsAndAtomicReplacement(t *testing.T) {
	s := freshCatalog(t)
	add := func(name string) string {
		p := executableFixture(t, t.TempDir(), name)
		return catalogCall(t, s, "POST", "/api/providers", s.snapshot().etag(), map[string]string{"path": p, "kind": "claude"}, 201).AddedIDs[0]
	}
	a, b, c := add("one"), add("two"), add("three")
	config := AIConfig{Primary: a, TranslationProvider: a}
	catalogCall(t, s, "PUT", "/api/ai/config", s.snapshot().etag(), config, 200)
	tag := s.snapshot().etag()
	catalogCall(t, s, "DELETE", "/api/providers/"+a+"?replaceChat="+b+"&replaceTranslation=unknown", tag, nil, 409)
	if s.aiConfig().Primary != a || !s.validAgent(a) {
		t.Fatal("partial update")
	}
	snap := catalogCall(t, s, "DELETE", "/api/providers/"+a+"?replaceChat="+b+"&replaceTranslation="+c, tag, nil, 200)
	if snap.Config.Primary != b || snap.Config.translationProvider() != c || len(snap.Affected) != 2 {
		t.Fatal(snap)
	}
	if !newHarnessService(s.Store, s.directory).aiConfig().ready(b) {
		t.Fatal("binding not restored")
	}
	if newHarnessService(s.Store, t.TempDir()).aiConfig().ready(b) {
		t.Fatal("trusted imported binding")
	}
	if strings.Contains(s.raw, ".cmd") || strings.Contains(s.raw, "\"Path\"") {
		t.Fatal("stored execution path in library")
	}
	file := s.snapshot().entry(b).file.Path
	if err := os.WriteFile(file, []byte("replaced program"), 0700); err != nil {
		t.Fatal(err)
	}
	if s.aiConfig().ready(b) {
		t.Fatal("executed replacement")
	}
	catalogCall(t, s, "POST", "/api/providers", s.snapshot().etag(), map[string]string{"kind": "claude", "path": "claude --flag"}, 422)
	catalogCall(t, s, "POST", "/api/providers", s.snapshot().etag(), map[string]string{"kind": "claude", "path": t.TempDir()}, 422)
	catalogCall(t, s, "POST", "/api/providers", s.snapshot().etag(), map[string]string{"kind": "claude", "path": file, "bindingVersion": "untrusted"}, 400)
}
func TestHarnessMigration(t *testing.T) {
	s := freshCatalog(t)
	legacy := filepath.Join(s.Store.Root, "harnesses.json")
	if _, err := s.Store.DB.Exec("DELETE FROM settings WHERE key='ai:catalog'"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(legacy, []byte("{"), 0600); err != nil {
		t.Fatal(err)
	}
	if newHarnessService(s.Store, s.directory).loadErr == nil {
		t.Fatal("accepted corrupt legacy file")
	}
	dir := t.TempDir()
	path := executableFixture(t, dir, "codex")
	other := t.TempDir()
	second := executableFixture(t, other, "codex")
	unreferenced := executableFixture(t, dir, "claude")
	t.Setenv("PATH", dir+string(os.PathListSeparator)+other)
	if err := os.WriteFile(legacy, []byte(`{"primary":"codex","models":{"codex":"fast"},"translationProvider":"dsh","translationPrompt":"abc","path":"not trusted"}`), 0600); err != nil {
		t.Fatal(err)
	}
	h := newHarnessService(s.Store, s.directory)
	if h.loadErr != nil || h.aiConfig().Primary != "codex" || h.aiConfig().Models["codex"] != "fast" || *h.aiConfig().TranslationPrompt != "abc" || h.snapshot().entry("codex").file.Path != path || !h.validAgent("dsh") {
		t.Fatal(h.loadErr, h.state)
	}
	counts := map[string]int{}
	for _, e := range h.snapshot().Entries {
		counts[e.file.Path]++
	}
	if counts[path] != 1 || counts[second] != 1 || counts[unreferenced] != 1 {
		t.Fatal("migration lost or duplicated a discovered installation", counts)
	}
	t.Setenv("PATH", "")
	if again := newHarnessService(s.Store, s.directory); again.loadErr != nil || again.raw != h.raw || !again.aiConfig().ready("codex") {
		t.Fatal(again.loadErr)
	}
}

func TestHarnessConsentAndConflict(t *testing.T) {
	s := freshCatalog(t)
	initial := len(s.snapshot().Entries)
	path := executableFixture(t, t.TempDir(), "chosen")
	link := filepath.Join(filepath.Dir(path), "alias"+filepath.Ext(path))
	if err := os.Link(path, link); err != nil {
		t.Fatal(err)
	}
	create := map[string]string{"path": path, "kind": "claude"}
	added := catalogCall(t, s, "POST", "/api/providers", s.snapshot().etag(), create, 201)
	key := added.AddedIDs[0]
	create["path"] = link
	catalogCall(t, s, "POST", "/api/providers", s.snapshot().etag(), create, 409)
	config := AIConfig{Primary: key}
	catalogCall(t, s, "PUT", "/api/ai/config", s.snapshot().etag(), config, 200)
	old := s.generationService(s.aiConfig())
	for method, path := range map[string]string{"POST": "/api/ai/test/" + key + "?bindingVersion=stale", "GET": "/api/ai/models?provider=" + key + "&bindingVersion=stale"} {
		if resp := request(t, s, method, path, nil); resp.Code != 409 {
			t.Fatal("stale binding accepted", method, resp.Code)
		}
	}
	chat := request(t, s, "POST", "/api/documents/missing/chat", strings.NewReader(jsonText(map[string]string{"context": "", "prompt": "test", "provider": key, "bindingVersion": "old"})))
	if chat.Code != 409 {
		t.Fatal("stale chat admitted", chat.Code)
	}
	result := catalogCall(t, s, "DELETE", "/api/providers/"+key, s.snapshot().etag(), nil, 200)
	if result.Config.Primary != "" || result.Config.translationProvider() != "" || len(result.Affected) != 2 || old.ValidateInput(AIInput{}, false) == nil {
		t.Fatal("deleted binding still admitted", result)
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatal("deleted program")
	}
	if _, err := s.Store.DB.Exec("UPDATE settings SET value='changed' WHERE key='ai:catalog'"); err != nil {
		t.Fatal(err)
	}
	catalogCall(t, s, "POST", "/api/providers", s.snapshot().etag(), create, 412)
	files, err := os.ReadDir(s.directory)
	if err != nil || len(files) != initial || len(s.snapshot().Entries) != initial {
		t.Fatal("failed write leaked authorization", files, err)
	}
}
