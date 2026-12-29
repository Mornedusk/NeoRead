package neoread

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func processingSnapshot(t *testing.T, s *Server) processingView {
	t.Helper()
	response := request(t, s, "GET", "/api/processing", nil)
	var views []processingView
	if response.Code != 200 || json.Unmarshal(response.Body.Bytes(), &views) != nil || len(views) != 1 {
		t.Fatal(response.Code, response.Body.String())
	}
	return views[0]
}

func TestProcessingShowsLiveReparseUntilBookPublication(t *testing.T) {
	s, p, m := completedTranslationFixture(t)
	prepareReparseDocument(t, s)
	if _, err := s.Store.DB.Exec(`UPDATE documents SET by_chapter=1 WHERE id='doc';
INSERT INTO book_layout_jobs(document_id,status,pages_done,pages_total) VALUES('doc','complete',470,470)`); err != nil {
		t.Fatal(err)
	}
	m.Pages = 470
	formula := m.Blocks[0]
	formula.ID, formula.Label, formula.Image, formula.Text = "p1-b3", "display_formula", "assets/p1-b3.png", "x"
	m.Blocks = append(m.Blocks, formula)
	if err := os.WriteFile(filepath.Join(s.analysisDir("doc"), "manifest.json"), []byte(jsonText(m)), 0600); err != nil {
		t.Fatal(err)
	}
	p.PagesDone, p.PagesTotal = m.Pages, m.Pages
	p.Converting = &ProcessingStage{Status: "complete"}
	p.ConversionsFailed, p.ConversionsTotal = 1, 1
	p.LayoutRevision = "previous"
	if err := s.Store.saveProcessing(p); err != nil {
		t.Fatal(err)
	}
	calls := reparseFixture(t, m)
	t.Setenv("NEOREAD_REPARSE_TEST_CHILD", "progress")
	queued := queueReparseForTest(t, s, "doc")
	if !queued.Reparsing || queued.PagesDone != 0 {
		t.Fatal("stale restart response", queued)
	}
	assertLayout := func(v processingView, status string, done int) {
		t.Helper()
		if !v.Reparsing || !v.Retranslating || v.Phase != "translating" || v.Status != status || v.PagesDone != done || v.PagesTotal != 470 || v.LayoutRevision != "previous" {
			t.Fatal("wrong reparse progress", v)
		}
		if v.Converting != nil || v.Translating != nil || v.ConversionsDone != 0 || v.ConversionsFailed != 0 || v.ConversionsTotal != 0 || v.TranslationsDone != 0 || v.TranslationsTotal != 0 || v.WaitReason != "" {
			t.Fatal("old generation leaked into restart", v)
		}
	}
	assertLayout(processingSnapshot(t, s), "queued", 0)
	// Startup may rediscover pending crops from the still-readable old manifest.
	if err := s.processing.recoverDocumentConversions("doc"); err != nil {
		t.Fatal(err)
	}
	assertLayout(processingSnapshot(t, s), "queued", 0)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	work, ctx, task, err := s.processing.queue.claim(ctx, "translating")
	if err != nil {
		t.Fatal(err)
	}
	defer s.processing.queue.finish("doc", task)
	assertLayout(processingSnapshot(t, s), "running", 0)
	finished := make(chan error, 1)
	go func() { finished <- s.processing.processTranslation(ctx, &work) }()
	var v processingView
	for {
		v = processingSnapshot(t, s)
		if v.PagesDone == 87 {
			break
		}
		select {
		case err := <-finished:
			t.Fatal("worker exited before page event", err)
		case <-ctx.Done():
			t.Fatal("no page event", v)
		case <-time.After(10 * time.Millisecond):
		}
	}
	assertLayout(v, "running", 87)
	if v.Telemetry == nil || v.Telemetry.Layout == nil || v.Telemetry.Vision != nil || v.Telemetry.Translation != nil {
		t.Fatal("unexpected stage clocks", v.Telemetry)
	}
	layout := v.Telemetry.Layout
	if !layout.TotalFinalized || len(layout.Samples) < 2 || layout.Samples[0].Done != 0 || layout.Samples[len(layout.Samples)-1].Done != 87 {
		t.Fatal("missing layout curve", layout)
	}
	if err := os.WriteFile(calls+".continue", nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err := <-finished; err != nil {
		t.Fatal(err)
	}
	v = processingSnapshot(t, s)
	if v.Reparsing || v.Retranslating || v.PagesDone != 470 || v.LayoutRevision == "previous" || v.Converting == nil || v.Converting.Status != "queued" || v.ConversionsTotal != 1 || v.Translating.Status != "paused" || v.Telemetry.Layout.RunID != layout.RunID {
		t.Fatal("incorrect handoff to book recognition", v)
	}
}

func TestProcessingReadsLegacyConversionFailuresAndWritesOnlyPublicCount(t *testing.T) {
	s, _, _ := completedTranslationFixture(t)
	if _, err := s.Store.DB.Exec(`UPDATE document_processing SET body=json_set(body,'$.conversionFailures',2,'$.conversionsTotal',2)`); err != nil {
		t.Fatal(err)
	}
	if v := processingSnapshot(t, s); v.ConversionsFailed != 2 {
		t.Fatal("legacy count missing from list", v)
	}
	p, err := s.Store.processing("doc")
	if err != nil || p.ConversionsFailed != 2 {
		t.Fatal(p, err)
	}
	if err = s.Store.saveProcessing(p); err != nil {
		t.Fatal(err)
	}
	var count int
	var legacy bool
	if err = s.Store.DB.QueryRow(`SELECT json_extract(body,'$.conversionsFailed'),json_type(body,'$.conversionFailures') IS NOT NULL FROM document_processing`).Scan(&count, &legacy); err != nil || count != 2 || legacy {
		t.Fatal(count, legacy, err)
	}
}

func TestLegacyOCRWaitIsLocalUntilItsDependenciesResolve(t *testing.T) {
	s, p, _ := completedTranslationFixture(t)
	p.awaitOCR()
	if err := s.Store.saveProcessing(p); err != nil {
		t.Fatal(err)
	}
	for _, reason := range []string{"ocr:", "ocr:p1-b1"} {
		if _, err := s.Store.DB.Exec(`UPDATE document_processing SET body=json_set(body,'$.waitReason',?)`, reason); err != nil {
			t.Fatal(err)
		}
		s.processing.queue.wakeProcessing()
		if v := processingSnapshot(t, s); v.Status != "waiting" || v.WaitReason != "ocr" {
			t.Fatal("legacy OCR wait exposed a block ID or woke as an assistant wait", v)
		}
	}
}
