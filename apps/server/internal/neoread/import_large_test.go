package neoread

import (
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestLongPDFImportsDirectly(t *testing.T) {
	s := testServer(t)
	for _, pages := range []int{chapterPageThreshold, chapterPageThreshold + 1} {
		w := upload(t, s, "math.pdf", testPDF(pages))
		var d Document
		if w.Code != 201 || json.Unmarshal(w.Body.Bytes(), &d) != nil || d.ByChapter != (pages > chapterPageThreshold) {
			t.Fatal(w.Code, w.Body)
		}
	}
}

func TestUnifiedLibraryMigration(t *testing.T) {
	root := t.TempDir()
	store, err := OpenStore(root)
	if err != nil {
		t.Fatal(err)
	}
	_, err = store.DB.Exec(`ALTER TABLE documents DROP COLUMN by_chapter;
 ALTER TABLE documents ADD COLUMN library TEXT NOT NULL DEFAULT 'books' CHECK(library IN ('books','papers'));
 INSERT INTO documents(id,type,title,author,size,created_at,last_opened_at,library,folders,tags,percentage) VALUES
 ('a','pdf','A','',10,'t','t','books','["math/forms"]','["ml"]',0.5),
 ('b','pdf','B','',10,'t','t','papers','[]','[]',0);
 INSERT INTO settings VALUES('preferences:library','{"mode":"books","books":{"pinned":["doc:a"],"categories":["math"]},"papers":{"pinned":["doc:b"],"categories":["math","physics"]}}');`)
	if err != nil {
		t.Fatal(err)
	}
	store.DB.Close()
	for range 2 {
		store, err = OpenStore(root)
		if err != nil {
			t.Fatal(err)
		}
		docs, err := store.Documents()
		if err != nil || len(docs) != 2 {
			t.Fatal(docs, err)
		}
		a, err := store.Document("a")
		if err != nil || !a.ByChapter || a.Percentage != 0.5 || strings.Join(a.Folders, ",") != "math/forms" || strings.Join(a.Tags, ",") != "ml" {
			t.Fatal(a, err)
		}
		var prefs string
		if err = store.DB.QueryRow("SELECT value FROM settings WHERE key='preferences:library'").Scan(&prefs); err != nil || prefs != `{"papers":{"categories":["math","physics"],"pinned":["doc:b","doc:a"]}}` {
			t.Fatal(prefs, err)
		}
		store.DB.Close()
	}
}

// Keep test manifests small while exercising incremental chapter processing.
func uploadChapterFixture(t *testing.T, s *Server, name string, data []byte) *httptest.ResponseRecorder {
	t.Helper()
	w := upload(t, s, name, data)
	var d Document
	if w.Code != 201 || json.Unmarshal(w.Body.Bytes(), &d) != nil {
		t.Fatal(w.Code, w.Body)
	}
	if _, err := s.Store.DB.Exec("UPDATE documents SET by_chapter=1 WHERE id=?", d.ID); err != nil {
		t.Fatal(err)
	}
	d.ByChapter = true
	if err := s.Store.saveProcessing(initialDocumentProcessing(d, "")); err != nil {
		t.Fatal(err)
	}
	w.Body.Reset()
	if err := json.NewEncoder(w.Body).Encode(d); err != nil {
		t.Fatal(err)
	}
	return w
}
