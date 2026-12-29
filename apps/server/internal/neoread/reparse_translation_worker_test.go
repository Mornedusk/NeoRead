package neoread

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func reparseTranslationProvider(t *testing.T, s *Server, paragraphs *atomic.Int32) func() {
	t.Helper()
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		batch := readTranslationInput(t, r).Batch
		var response strings.Builder
		for _, paragraph := range batch.Paragraphs {
			paragraphs.Add(1)
			response.WriteString(translationParagraphLine(paragraph))
		}
		writeTestReply(w, response.String())
	}))
	configureTranslationTest(t, s, provider.URL)
	return provider.Close
}

func queueReparseForTest(t *testing.T, s *Server, documentID string) Processing {
	t.Helper()
	response := request(t, s, "POST", "/api/documents/"+documentID+"/reparse", nil)
	var p Processing
	if response.Code != 202 || json.Unmarshal(response.Body.Bytes(), &p) != nil || p.DocumentID != documentID || p.Status != "queued" || !p.Retranslating {
		t.Fatal("reparse did not accept a persistent translation task", response.Code, response.Body.String())
	}
	return p
}

func waitForReparseTranslation(t *testing.T, s *Server, documentID string) Processing {
	t.Helper()
	deadline := time.NewTimer(15 * time.Second)
	defer deadline.Stop()
	tick := time.NewTicker(10 * time.Millisecond)
	defer tick.Stop()
	for {
		p, err := s.Store.processing(documentID)
		if err != nil || p.Status == "failed" || p.Status == "waiting" {
			t.Fatal("reparse translation did not finish", p, err)
		}
		if (p.Status == "complete" || p.Status == "paused") && !p.Retranslating {
			return p
		}
		select {
		case <-deadline.C:
			t.Fatal("reparse translation remained unfinished", p)
		case <-tick.C:
		}
	}
}

func TestReparseWorkerHonorsPDFTranslationScope(t *testing.T) {
	for _, library := range []string{"papers", "books"} {
		for _, missing := range []bool{false, true} {
			t.Run(library+"/missing="+jsonText(missing), func(t *testing.T) {
				s, p, old := completedTranslationFixture(t)
				prepareReparseDocument(t, s)
				reparseSettings(t, s, `{"autoTranslateMaxPages":150}`)
				if _, err := s.Store.DB.Exec("UPDATE documents SET by_chapter=?,classification_status='done' WHERE id='doc'", library == "books"); err != nil {
					t.Fatal(err)
				}
				fresh := old
				fresh.Blocks = append([]PDFBlock(nil), old.Blocks...)
				fresh.Blocks[0].ID, fresh.Blocks[1].ID = "p1-b9", "p1-b10"
				reparseFixture(t, fresh)
				if missing {
					if err := os.RemoveAll(s.analysisDir("doc")); err != nil {
						t.Fatal(err)
					}
					if _, err := s.Store.DB.Exec("DELETE FROM translations WHERE document_id='doc'"); err != nil {
						t.Fatal(err)
					}
				}
				limit := 0
				p.AutoTranslateMaxPages, p.ManualTranslation, p.Chapter = &limit, true, &PageRange{1, 1}
				if err := s.Store.saveProcessing(p); err != nil {
					t.Fatal(err)
				}
				var paragraphs atomic.Int32
				defer reparseTranslationProvider(t, s, &paragraphs)()
				queued := queueReparseForTest(t, s, "doc")
				if queued.Chapter != nil || queued.ManualTranslation || (library == "papers" && queued.AutoTranslateMaxPages == nil) || paragraphs.Load() != 0 {
					t.Fatal("queue retained a chapter cap or called the provider synchronously", queued)
				}
				stop := s.StartProcessing(t.Context())
				defer stop()
				finished := waitForReparseTranslation(t, s, "doc")
				expected := int32(2)
				if library == "books" {
					expected = 0
				}
				if paragraphs.Load() != expected || finished.TranslationsDone != int(expected) || finished.LayoutRevision == "" {
					t.Fatal("worker ignored automatic translation scope", paragraphs.Load(), finished)
				}
			})
		}
	}
}
