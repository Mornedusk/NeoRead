package neoread

import (
	"bytes"
	"encoding/json"
	"io"
	"mime"
	"mime/multipart"
	"neoread.local/server/internal/harness"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Seed before opening the server so unrelated tests never discover or
// authorize programs from the developer's PATH.
func seedTestCatalog(t *testing.T, store *Store) {
	t.Helper()
	state := catalogState{LibraryID: id(), Revision: 1}
	for k, def := range harness.Builtins() {
		state.Entries = append(state.Entries, harnessEntry{ID: string(k), Kind: k, Name: def.Name, Source: "scan"})
	}
	if _, err := store.DB.Exec("INSERT INTO settings(key,value) VALUES('ai:catalog',?)", jsonText(state)); err != nil {
		t.Fatal(err)
	}
}
func testServer(t *testing.T) *Server {
	t.Helper()
	store, e := OpenStore(t.TempDir())
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { store.DB.Close() })
	seedTestCatalog(t, store)
	server := NewServer(store, "test-secret", "")
	t.Cleanup(server.Close)
	return server
}
func request(t *testing.T, s *Server, method, path string, body io.Reader) *httptest.ResponseRecorder {
	t.Helper()
	r := httptest.NewRequest(method, "http://127.0.0.1:17840"+path, body)
	r.Header.Set("Authorization", "Bearer test-secret")
	if path == "/api/ai/config" && method == "PUT" {
		r.Header.Set("If-Match", s.snapshot().etag())
	}
	w := httptest.NewRecorder()
	s.Handler().ServeHTTP(w, r)
	return w
}
func upload(t *testing.T, s *Server, name string, data []byte) *httptest.ResponseRecorder {
	t.Helper()
	var body bytes.Buffer
	m := multipart.NewWriter(&body)
	f, _ := m.CreateFormFile("file", name)
	f.Write(data)
	m.Close()
	r := httptest.NewRequest("POST", "http://127.0.0.1:17840/api/documents", &body)
	r.Header.Set("Authorization", "Bearer test-secret")
	r.Header.Set("Content-Type", m.FormDataContentType())
	w := httptest.NewRecorder()
	s.Handler().ServeHTTP(w, r)
	return w
}

func uploadToFolder(t *testing.T, s *Server, name string, data []byte, folder string, smartID ...string) *httptest.ResponseRecorder {
	t.Helper()
	var body bytes.Buffer
	m := multipart.NewWriter(&body)
	_ = m.WriteField("folder", folder)
	if len(smartID) > 0 {
		_ = m.WriteField("smartCategory", smartID[0])
	}
	f, _ := m.CreateFormFile("file", name)
	_, _ = f.Write(data)
	_ = m.Close()
	r := httptest.NewRequest("POST", "http://127.0.0.1:17840/api/documents", &body)
	r.Header.Set("Authorization", "Bearer test-secret")
	r.Header.Set("Content-Type", m.FormDataContentType())
	w := httptest.NewRecorder()
	s.Handler().ServeHTTP(w, r)
	return w
}

func TestImportPaperIntoFolderKeepsExistingAssignment(t *testing.T) {
	s := testServer(t)
	data := sample(t, "reading-notes.pdf")
	first := uploadToFolder(t, s, "reading-notes.pdf", data, "Security/Web")
	if first.Code != 201 {
		t.Fatalf("import: %d %s", first.Code, first.Body.String())
	}
	var doc Document
	if err := json.Unmarshal(first.Body.Bytes(), &doc); err != nil {
		t.Fatal(err)
	}
	saved, err := s.Store.Document(doc.ID)
	if err != nil || len(saved.Folders) != 1 || saved.Folders[0] != "Security/Web" {
		t.Fatalf("folder not persisted: %+v %v", saved.Folders, err)
	}
	duplicate := uploadToFolder(t, s, "reading-notes.pdf", data, "Other")
	if duplicate.Code != 200 {
		t.Fatalf("duplicate: %d %s", duplicate.Code, duplicate.Body.String())
	}
	saved, err = s.Store.Document(doc.ID)
	if err != nil || len(saved.Folders) != 1 || saved.Folders[0] != "Security/Web" {
		t.Fatalf("duplicate changed folders: %+v %v", saved.Folders, err)
	}
	for _, folder := range []string{"Security/", " Security", strings.Repeat("x", 41)} {
		invalid := uploadToFolder(t, s, "reading-notes.pdf", data, folder)
		if invalid.Code != 400 {
			t.Fatalf("invalid folder %q: %d %s", folder, invalid.Code, invalid.Body.String())
		}
	}
	book := uploadToFolder(t, s, "book.pdf", testPDF(7), "Fiction/Novels")
	var imported Document
	_ = json.Unmarshal(book.Body.Bytes(), &imported)
	if book.Code != 201 || strings.Join(imported.Folders, ",") != "Fiction/Novels" {
		t.Fatalf("book folder: %d %s", book.Code, book.Body.String())
	}
}

func TestImportSmartCategoryTags(t *testing.T) {
	for _, source := range []string{"file", "reference"} {
		t.Run(source, func(t *testing.T) {
			s := testServer(t)
			scholarFixture(t, s)
			prefs := `{"papers":{"smartCategories":[{"id":"web","name":"Web Security","tags":["Security","Web","security"]}]}}`
			w := request(t, s, "PUT", "/api/preferences/library", strings.NewReader(prefs))
			if w.Code != 200 {
				t.Fatal(w.Body.String())
			}
			if source == "file" {
				w = uploadToFolder(t, s, "paper.pdf", testPDF(2), "", "web")
			} else {
				w = request(t, s, "POST", "/api/documents/resolve", strings.NewReader(`{"ref":"1706.03762","smartCategory":"web"}`))
			}
			if w.Code != 201 {
				t.Fatalf("import: %d %s", w.Code, w.Body.String())
			}
			var doc Document
			if err := json.Unmarshal(w.Body.Bytes(), &doc); err != nil {
				t.Fatal(err)
			}
			saved, err := s.Store.Document(doc.ID)
			if err != nil || len(saved.Tags) != 2 || saved.Tags[0] != "Security" || saved.Tags[1] != "Web" || len(saved.Folders) != 0 {
				t.Fatalf("smart category tags not persisted: %+v %v", saved, err)
			}
		})
	}
}

func TestInvalidSmartCategoryDoesNotImport(t *testing.T) {
	s := testServer(t)
	request(t, s, "PUT", "/api/preferences/library", strings.NewReader(`{"papers":{"smartCategories":[{"id":"empty","tags":[]}]}}`))
	for _, smartID := range []string{"missing", "empty"} {
		w := uploadToFolder(t, s, "paper.pdf", testPDF(2), "", smartID)
		if w.Code != 400 {
			t.Fatalf("invalid smart category: %d %s", w.Code, w.Body.String())
		}
	}
	var count int
	if err := s.Store.DB.QueryRow("SELECT count(*) FROM documents").Scan(&count); err != nil || count != 0 {
		t.Fatalf("failed import saved a document: count=%d error=%v", count, err)
	}
}
func sample(t *testing.T, name string) []byte {
	t.Helper()
	b, e := os.ReadFile(filepath.Join("../../../web/public/samples", name))
	if e != nil {
		t.Fatal(e)
	}
	return b
}
func TestLibraryRoundTrip(t *testing.T) {
	s := testServer(t)
	name := "reading-notes.pdf"
	t.Run(name, func(t *testing.T) {
		data := sample(t, name)
		w := upload(t, s, name, data)
		if w.Code != 201 {
			t.Fatalf("import: %d %s", w.Code, w.Body.String())
		}
		var doc Document
		if e := json.Unmarshal(w.Body.Bytes(), &doc); e != nil {
			t.Fatal(e)
		}
		if doc.LastOpenedAt != "" {
			t.Fatalf("unopened import has last opened time: %s", doc.LastOpenedAt)
		}
		if duplicate := upload(t, s, name, data); duplicate.Code != 200 {
			t.Fatalf("duplicate: %d", duplicate.Code)
		}
		progress := `{"type":"pdf","page":2}`
		w = request(t, s, "PATCH", "/api/documents/"+doc.ID, strings.NewReader(`{"favorite":true,"progress":`+progress+`,"percentage":0.5}`))
		if w.Code != 200 {
			t.Fatal(w.Body.String())
		}
		updated, err := s.Store.Document(doc.ID)
		if err != nil || updated.LastOpenedAt == "" || !updated.Favorite || updated.Percentage != .5 || !bytes.Equal(updated.Progress, []byte(progress)) {
			t.Fatalf("progress not persisted: %+v %v", updated, err)
		}
		ann := `{"kind":"note","location":` + progress + `,"quote":"evidence","note":"Check assumptions","color":"#ffff00"}`
		w = request(t, s, "POST", "/api/documents/"+doc.ID+"/annotations", strings.NewReader(ann))
		if w.Code != 201 {
			t.Fatal(w.Body.String())
		}
		var a Annotation
		json.Unmarshal(w.Body.Bytes(), &a)
		w = request(t, s, "GET", "/api/documents/"+doc.ID+"/annotations", nil)
		if !strings.Contains(w.Body.String(), "Check assumptions") {
			t.Fatal(w.Body.String())
		}
		r := httptest.NewRequest("GET", "http://127.0.0.1:17840/pub/test-secret/"+doc.ID+"/original.pdf", nil)
		r.Header.Set("Range", "bytes=0-4")
		w = httptest.NewRecorder()
		s.Handler().ServeHTTP(w, r)
		if w.Code != 206 || w.Body.String() != "%PDF-" {
			t.Fatalf("range: %d %s", w.Code, w.Body.String())
		}
		w = request(t, s, "DELETE", "/api/documents/"+doc.ID+"/annotations/"+a.ID, nil)
		if w.Code != 204 {
			t.Fatal(w.Code)
		}
	})
	docs, e := s.Store.Documents()
	if e != nil || len(docs) != 1 {
		t.Fatalf("library: %v %v", docs, e)
	}
}
func TestUnsupportedFormatsStayInStorageButAreNotOpened(t *testing.T) {
	s := testServer(t)
	if _, err := s.Store.DB.Exec(`INSERT INTO documents(id,type,title,author,size,created_at,last_opened_at,by_chapter) VALUES('old','epub','Old','',1,?,?,1)`, now(), now()); err != nil {
		t.Fatal(err)
	}
	if docs, err := s.Store.Documents(); err != nil || len(docs) != 0 {
		t.Fatal("unsupported format listed", docs, err)
	}
	for _, resource := range []string{"original.pdf", "manifest.json", "positions.json"} {
		if res := request(t, s, "GET", "/pub/test-secret/old/"+resource, nil); res.Code != 404 {
			t.Fatalf("unexpected resource status %s: %d", resource, res.Code)
		}
	}
	var count int
	if err := s.Store.DB.QueryRow("SELECT count(*) FROM documents WHERE id='old'").Scan(&count); err != nil || count != 1 {
		t.Fatal("original record was lost", err)
	}
}

func TestAuthBoundaries(t *testing.T) {
	s := testServer(t)
	for _, test := range []struct {
		name, host, origin, token string
		want                      int
	}{{"missing token", "127.0.0.1:17840", "", "", 401}, {"foreign origin", "127.0.0.1:17840", "https://evil.example", "test-secret", 403}, {"rebinding", "evil.example:17840", "", "test-secret", 403}, {"valid", "127.0.0.1:17840", "http://127.0.0.1:17840", "test-secret", 200}} {
		t.Run(test.name, func(t *testing.T) {
			r := httptest.NewRequest("GET", "http://"+test.host+"/api/documents", nil)
			r.Header.Set("Authorization", "Bearer "+test.token)
			r.Header.Set("Origin", test.origin)
			w := httptest.NewRecorder()
			s.Handler().ServeHTTP(w, r)
			if w.Code != test.want {
				t.Fatal(w.Code)
			}
		})
	}
}
func TestRejectInvalidImports(t *testing.T) {
	s := testServer(t)
	if w := upload(t, s, "bad.pdf", []byte("not pdf")); w.Code != 400 {
		t.Fatal(w.Code)
	}
	if w := upload(t, s, "book.epub", sample(t, "reading-notes.pdf")); w.Code != 400 || !strings.Contains(w.Body.String(), "仅支持 PDF") {
		t.Fatal(w.Code)
	}
	docs, _ := s.Store.Documents()
	if len(docs) != 0 {
		t.Fatal("invalid imports persisted")
	}
}
func TestLocationValidation(t *testing.T) {
	if validLocation([]byte(`{"type":"pdf","page":0}`), "pdf") {
		t.Fatal("zero page")
	}
}
func TestStoreReopen(t *testing.T) {
	root := t.TempDir()
	s, e := OpenStore(root)
	if e != nil {
		t.Fatal(e)
	}
	_, e = s.DB.Exec("INSERT INTO settings VALUES('neoread','{\"mode\":\"dark\"}')")
	if e != nil {
		t.Fatal(e)
	}
	s.DB.Close()
	s, e = OpenStore(root)
	if e != nil {
		t.Fatal(e)
	}
	defer s.DB.Close()
	var value string
	if e = s.DB.QueryRow("SELECT value FROM settings WHERE key='neoread'").Scan(&value); e != nil || !strings.Contains(value, "dark") {
		t.Fatal(value, e)
	}
}
func TestWebAssetsKeepModuleMIMETypes(t *testing.T) {
	// Windows MIME registrations can map ".mjs" to "text/plain", and Chromium
	// then refuses to load the ES module that starts the PDF.js worker.
	mime.AddExtensionType(".mjs", "text/plain; charset=utf-8")
	web := t.TempDir()
	for name, content := range map[string]string{"page.html": "<!doctype html>", "app.js": "export const ok = 1;", "app.mjs": "export const ok = 1;", "app.css": "body { margin: 0; }"} {
		if e := os.WriteFile(filepath.Join(web, name), []byte(content), 0o600); e != nil {
			t.Fatal(e)
		}
	}
	store, e := OpenStore(t.TempDir())
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { store.DB.Close() })
	server := NewServer(store, "test-secret", web)
	t.Cleanup(server.Close)
	for path, want := range map[string]string{"/app.mjs": "text/javascript; charset=utf-8", "/app.js": "text/javascript; charset=utf-8", "/app.css": "text/css; charset=utf-8", "/page.html": "text/html; charset=utf-8"} {
		response := request(t, server, "GET", path, nil)
		if response.Code != 200 || response.Header().Get("Content-Type") != want {
			t.Errorf("%s: status %d, Content-Type %q, want %q", path, response.Code, response.Header().Get("Content-Type"), want)
		}
	}
}

func TestOpeningImportRecordsTimeWithoutChangingAddedTime(t *testing.T) {
	s := testServer(t)
	w := upload(t, s, "reading-notes.pdf", sample(t, "reading-notes.pdf"))
	if w.Code != 201 {
		t.Fatal(w.Body.String())
	}
	var doc Document
	if err := json.Unmarshal(w.Body.Bytes(), &doc); err != nil {
		t.Fatal(err)
	}
	w = request(t, s, "PATCH", "/api/documents/"+doc.ID, strings.NewReader(`{"title":"Renamed"}`))
	if w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	renamed, err := s.Store.Document(doc.ID)
	if err != nil || renamed.LastOpenedAt != "" {
		t.Fatalf("rename marked import as opened: %+v %v", renamed, err)
	}
	w = request(t, s, "PATCH", "/api/documents/"+doc.ID, strings.NewReader(`{}`))
	if w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	opened, err := s.Store.Document(doc.ID)
	if err != nil || opened.LastOpenedAt == "" || opened.CreatedAt != doc.CreatedAt {
		t.Fatalf("incorrect open dates: %+v %v", opened, err)
	}
}
