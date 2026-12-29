package neoread

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"
)

func TestCorpusRejectsBuildOvertakenByLastOCR(t *testing.T) {
	s, _ := poolFixture(t, true, 1)
	doc, _, claim, ok := s.processing.claimForTest(t)
	if !ok {
		t.Fatal("missing scan")
	}
	p, err := s.Store.processing(doc)
	if err != nil {
		t.Fatal(err)
	}
	p.Phase, p.Status = "ready", "complete"
	if err = s.Store.saveProcessing(p); err != nil {
		t.Fatal(err)
	}
	if _, err = s.Store.DB.Exec("UPDATE document_corpus_jobs SET status='running' WHERE document_id=?", doc); err != nil {
		t.Fatal(err)
	}
	// The old builder owns corpusMu and has read the empty overlay. Neither
	// the PDF nor the manifest changes when the final crop commits.
	snapshot := make(chan struct{})
	resume := make(chan struct{})
	done := make(chan error, 1)
	go func() {
		_, err := s.processing.documentCorpus(t.Context(), doc, func() error {
			close(snapshot)
			select {
			case <-resume:
				return nil
			case <-t.Context().Done():
				return t.Context().Err()
			}
		})
		done <- err
	}()
	select {
	case <-snapshot:
	case err := <-done:
		t.Fatal("build did not reach snapshot", err)
	case <-time.After(5 * time.Second):
		t.Fatal("build stalled")
	}
	row := claim.TranslationBlock
	row.Status, row.OCRText = "complete", "Freshly recognized zephyr."
	if _, err := s.Store.DB.Exec(`CREATE TRIGGER abort_corpus_queue BEFORE INSERT ON document_corpus_jobs BEGIN SELECT RAISE(ABORT,'interrupted'); END`); err != nil {
		t.Fatal(err)
	}
	if err := s.processing.finishConversion(doc, claim, row); err == nil {
		t.Fatal("OCR committed without a durable rebuild")
	}
	if _, err := s.Store.DB.Exec("DROP TRIGGER abort_corpus_queue"); err != nil {
		t.Fatal(err)
	}
	err = s.processing.finishConversion(doc, claim, row)
	close(resume)
	if buildErr := <-done; err != nil || !errors.Is(buildErr, errCorpusBusy) {
		t.Fatal("stale publication accepted", err, buildErr)
	}
	var status string
	var entries int
	if err = s.Store.DB.QueryRow("SELECT status,(SELECT count(*) FROM document_corpora) FROM document_corpus_jobs WHERE document_id=?", doc).Scan(&status, &entries); err != nil || status != "queued" || entries != 0 {
		t.Fatal("lost rebuild", status, entries, err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	stopped := make(chan struct{})
	go func() { defer close(stopped); s.processing.corpusWorker(ctx) }()
	defer func() { cancel(); <-stopped }()
	deadline := time.Now().Add(5 * time.Second)
	for {
		if err = s.Store.DB.QueryRow("SELECT count(*) FROM document_corpus_jobs WHERE document_id=?", doc).Scan(&entries); err != nil {
			t.Fatal(err)
		}
		if entries == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("rebuild did not settle")
		}
		time.Sleep(10 * time.Millisecond)
	}
	c, err := s.processing.documentCorpus(t.Context(), doc, func() error {
		t.Error("rebuilt index missed cache")
		return nil
	})
	if err != nil || c.OCRFingerprint == "" || len(c.Passages) != 1 || c.Passages[0].Text != row.OCRText {
		t.Fatal(c, err)
	}
	agent := &documentAgent{server: s.chat, corpus: c, ctx: t.Context(), ID: id()}
	raw, err := agent.call(t.Context(), "search_document", json.RawMessage(`{"query":"zephyr"}`))
	if err != nil || !strings.Contains(string(raw), c.Passages[0].ID) {
		t.Fatal("chat search missed current OCR", string(raw), err)
	}
}

func TestOCRRedoInvalidatesCorpusWithoutLayoutChange(t *testing.T) {
	s, m := poolFixture(t, true, 1)
	drainConversions(t, s)
	old, err := s.processing.documentCorpus(t.Context(), "doc", nil)
	if err != nil || len(old.Passages) != 1 {
		t.Fatal(old, err)
	}
	if code, msg := s.processing.enqueueConversion("doc", m.Blocks[0].ID); code != 202 {
		t.Fatal(code, msg)
	}
	doc, _, c, ok := s.processing.claimForTest(t)
	if !ok {
		t.Fatal("missing redo")
	}
	row := c.TranslationBlock
	row.Status, row.OCRText = "complete", "Updated scan."
	if err := s.processing.finishConversion(doc, c, row); err != nil {
		t.Fatal(err)
	}
	current, err := s.processing.documentCorpus(t.Context(), doc, nil)
	if err != nil || current.Fingerprint != old.Fingerprint || current.OCRFingerprint == old.OCRFingerprint || current.Revision == old.Revision || len(current.Passages) != 1 || current.Passages[0].Text != row.OCRText {
		t.Fatal(old, current, err)
	}
	d, err := s.Store.Document(doc)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = s.processing.publishCorpus(t.Context(), d, old); !errors.Is(err, errCorpusBusy) {
		t.Fatal("old OCR replaced newer publication", err)
	}
	var revision, content string
	if err = s.Store.DB.QueryRow("SELECT revision,content FROM document_passages_fts WHERE document_id=?", doc).Scan(&revision, &content); err != nil || revision != current.Revision || content != row.OCRText {
		t.Fatal(revision, content, err)
	}
}

func waitPreparedCorpus(t *testing.T, s *Server, documentID string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		var count int
		if s.Store.DB.QueryRow("SELECT count(*) FROM document_corpora WHERE document_id=?", documentID).Scan(&count) == nil && count == 1 {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("imported original text was not indexed before chat")
}

func TestDocumentCorpusPreparedAfterImportWithoutChat(t *testing.T) {
	s := testServer(t)
	w := upload(t, s, "reading-notes.pdf", sample(t, "reading-notes.pdf"))
	if w.Code != 201 {
		t.Fatal(w.Body.String())
	}
	var d Document
	if err := json.Unmarshal(w.Body.Bytes(), &d); err != nil {
		t.Fatal(err)
	}
	var status string
	if err := s.Store.DB.QueryRow("SELECT status FROM document_corpus_jobs WHERE document_id=?", d.ID).Scan(&status); err != nil || status != "queued" {
		t.Fatalf("import did not queue indexing: %s %v", status, err)
	}
	writeCorpusPDF(t, s, d.ID, []string{"PDF source"})
	ctx, cancel := context.WithCancel(t.Context())
	stop := s.StartProcessing(ctx)
	defer func() { cancel(); stop() }()
	waitPreparedCorpus(t, s, d.ID)
	corpus, err := s.processing.documentCorpus(t.Context(), d.ID, func() error {
		t.Error("cached import index displayed a preparation activity")
		return nil
	})
	if err != nil || len(corpus.Passages) == 0 {
		t.Fatalf("imported original text unavailable: %v", err)
	}
}

func TestDocumentCorpusPreparedDuringPDFParsing(t *testing.T) {
	s, p := processingFixture(t)
	t.Setenv("NEOREAD_NODE", "/nonexistent-node")
	t.Setenv("NEOREAD_CORPUS_PROCESSOR", "/nonexistent-worker")
	if err := s.processing.learnPDF(t.Context(), &p); err != nil {
		t.Fatal(err)
	}
	var count int
	if err := s.Store.DB.QueryRow("SELECT count(*) FROM document_corpora WHERE document_id='doc'").Scan(&count); err != nil || count != 1 {
		t.Fatal("PDF parsing did not publish its original-text index", err)
	}
	// An unrelated import preparing its index must not block a cached document.
	s.processing.corpusMu.Lock()
	defer s.processing.corpusMu.Unlock()
	if _, err := s.processing.documentCorpus(t.Context(), "doc", func() error {
		t.Error("cached PDF displayed preparation or attempted to rebuild")
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

func TestDocumentCorpusRecoveryAndJobDeletion(t *testing.T) {
	s, _ := processingFixture(t)
	if err := s.Store.queueDocumentCorpus("doc"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Store.DB.Exec("UPDATE document_corpus_jobs SET status='running' WHERE document_id='doc'"); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	s.StartProcessing(ctx)()
	var status string
	if err := s.Store.DB.QueryRow("SELECT status FROM document_corpus_jobs WHERE document_id='doc'").Scan(&status); err != nil || status != "queued" {
		t.Fatalf("interrupted indexing not recovered: %s %v", status, err)
	}
	if code, message := s.purgeDocument(t.Context(), "doc"); code != 204 {
		t.Fatal(code, message)
	}
	var count int
	s.Store.DB.QueryRow("SELECT count(*) FROM document_corpus_jobs").Scan(&count)
	if count != 0 {
		t.Fatal("document deletion left an indexing job")
	}
}
