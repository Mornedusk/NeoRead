package neoread

import (
	"context"
	"encoding/json"
	"os"
	"testing"
)

func TestReparseRejectsBusyDocumentWithoutStoppingItsTask(t *testing.T) {
	s := testServer(t)
	response := upload(t, s, "reading-notes.pdf", sample(t, "reading-notes.pdf"))
	if response.Code != 201 {
		t.Fatal(response.Code, response.Body.String())
	}
	var d Document
	json.Unmarshal(response.Body.Bytes(), &d)
	work, finish, err := s.beginDocumentTask(context.Background(), d.ID)
	if err != nil {
		t.Fatal(err)
	}
	defer finish()
	response = request(t, s, "POST", "/api/documents/"+d.ID+"/reparse", nil)
	if response.Code != 409 || work.Err() != nil {
		t.Fatalf("active task was disrupted: %d %v", response.Code, work.Err())
	}
}

func TestReparsePDFPublishesNewLayoutAndKeepsTranslations(t *testing.T) {
	for _, library := range []string{"papers", "books"} {
		t.Run(library, func(t *testing.T) {
			s, _, old := completedTranslationFixture(t)
			prepareReparseDocument(t, s)
			if library == "books" {
				if _, err := s.Store.DB.Exec("UPDATE documents SET by_chapter=1 WHERE id='doc'"); err != nil {
					t.Fatal(err)
				}
			}
			fresh := old
			fresh.Blocks = append([]PDFBlock(nil), old.Blocks...)
			fresh.Blocks[0].Text = "Newly parsed text."
			calls := reparseFixture(t, fresh)
			response := request(t, s, "POST", "/api/documents/doc/reparse", nil)
			if response.Code != 202 {
				t.Fatalf("reparse: %d %s", response.Code, response.Body.String())
			}
			finishQueuedReparse(t, s, "doc")
			parsed, err := s.readLayout("doc")
			if err != nil || parsed.Blocks[0].Text != "Newly parsed text." {
				t.Fatal("new layout not published", err)
			}
			if data, err := os.ReadFile(calls); err != nil || string(data) != "parse\n" {
				t.Fatal("expected one full parse", err, string(data))
			}
			var count int
			if err = s.Store.DB.QueryRow("SELECT count(*) FROM translations WHERE document_id='doc'").Scan(&count); err != nil || count != 3 {
				t.Fatal("translations were deleted", count, err)
			}
			if library == "books" {
				var status string
				if err = s.Store.DB.QueryRow("SELECT status FROM book_layout_jobs WHERE document_id='doc'").Scan(&status); err != nil || status != "complete" {
					t.Fatal("book layout job not complete", status, err)
				}
			}
		})
	}
}

func TestFailedPDFReparseKeepsPublishedLayout(t *testing.T) {
	s, _, old := completedTranslationFixture(t)
	prepareReparseDocument(t, s)
	reparseFixture(t, old)
	t.Setenv("NEOREAD_REPARSE_TEST_CHILD", "fail")
	response := request(t, s, "POST", "/api/documents/doc/reparse", nil)
	if response.Code != 202 {
		t.Fatalf("expected parse failure: %d %s", response.Code, response.Body.String())
	}
	p, _ := s.Store.processing("doc")
	if err := s.processing.processTranslation(t.Context(), &p); err == nil || p.Status != "failed" {
		t.Fatal("parse failure was not persisted", p, err)
	}
	parsed, err := s.readLayout("doc")
	if err != nil || parsed.Blocks[0].Text != old.Blocks[0].Text {
		t.Fatal("failed parse replaced old layout", err)
	}
}

func finishQueuedReparse(t *testing.T, s *Server, documentID string) {
	t.Helper()
	p, err := s.Store.processing(documentID)
	if err != nil || !p.Retranslating || p.Status != "queued" {
		t.Fatal("reparse did not persist a restart", p, err)
	}
	if err = s.processing.refreshRetranslationLayout(t.Context(), &p); err != nil {
		t.Fatal(err)
	}
	input, err := s.readLayout(documentID)
	if err != nil {
		t.Fatal(err)
	}
	items, err := s.translations(documentID, input)
	if err != nil || len(items) == 0 {
		t.Fatal("no persisted translation work", err)
	}
	d, err := s.Store.Document(documentID)
	if err != nil {
		t.Fatal(err)
	}
	expected := "pending"
	if d.ByChapter {
		expected = "idle"
	}
	for _, item := range items {
		var status string
		if err = s.Store.DB.QueryRow("SELECT status FROM translations WHERE document_id=? AND block_id=? AND source_hash=?", documentID, item.BlockID, item.SourceHash).Scan(&status); err != nil {
			t.Fatal("new unit not persisted", item, err)
		}
		// Image conversions are their own queue: they are admitted pending by
		// a translating run, or stay unrequested.
		if item.Conversion != "" {
			if status != "pending" && status != "idle" {
				t.Fatal("reparsed conversion kept its old result", item, status)
			}
			continue
		}
		if status != expected {
			t.Fatal("new unit not queued", item, status)
		}
	}
}
