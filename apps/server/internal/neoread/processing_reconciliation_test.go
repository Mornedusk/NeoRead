package neoread

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestScopedRetranslationCountsFromAdmissionThroughCompletion(t *testing.T) {
	for _, chapter := range []bool{false, true} {
		t.Run(fmt.Sprint("chapter=", chapter), func(t *testing.T) {
			s, p, m := completedTranslationFixture(t)
			p.TranslationsDone, p.TranslationsTotal = 500, 500
			if err := s.Store.saveProcessing(p); err != nil {
				t.Fatal(err)
			}
			provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				batch := readTranslationInput(t, r).Batch
				var text strings.Builder
				for _, para := range batch.Paragraphs {
					text.WriteString(translationParagraphLine(para))
				}
				writeTestReply(w, text.String())
			}))
			defer provider.Close()
			configureTranslationTest(t, s, provider.URL)
			req := translationRequest{document: "doc", block: m.Blocks[1].ID, replace: true}
			want := 1
			if chapter {
				if _, err := s.Store.DB.Exec("UPDATE documents SET by_chapter=1 WHERE id='doc'"); err != nil {
					t.Fatal(err)
				}
				req.block, req.chapter = "", &PageRange{1, 1}
				want = 2
			}
			if _, err := s.translation.submitTranslation(req); err != nil {
				t.Fatal(err)
			}
			p, err := s.Store.processing("doc")
			if err != nil || p.TranslationsDone != 0 || p.TranslationsTotal != want {
				t.Fatalf("admission %+v %v", p, err)
			}
			if err = s.processing.processTranslation(t.Context(), &p); err != nil {
				t.Fatal(err)
			}
			stage := s.Store.publishedTelemetry("doc").Translation
			if p.TranslationsDone != want || p.TranslationsTotal != want || stage.completed != want || stage.Samples[0].Done != 0 {
				t.Fatalf("scope %+v %+v", p, stage)
			}
			for _, sample := range stage.Samples {
				if sample.Done > want {
					t.Fatalf("global count leaked %+v", stage.Samples)
				}
			}
		})
	}
}

func TestRecoverConversionWithoutPendingWork(t *testing.T) {
	for _, book := range []bool{false, true} {
		t.Run(fmt.Sprint("book=", book), func(t *testing.T) {
			s, p, m := formulaFixture(t)
			if book {
				if _, err := s.Store.DB.Exec("UPDATE documents SET by_chapter=1 WHERE id='doc'"); err != nil {
					t.Fatal(err)
				}
				if err := s.Store.queueBookLayout(); err != nil {
					t.Fatal(err)
				}
			}
			row, _ := conversionItem(m.Blocks[0])
			row.Status = "complete"
			if err := s.processing.saveConversionRow("doc", row); err != nil {
				t.Fatal(err)
			}
			p.Converting = &ProcessingStage{Status: "running"}
			if err := s.Store.saveProcessing(p); err != nil {
				t.Fatal(err)
			}
			s.processing.recoverConversions()
			got, err := s.Store.processing("doc")
			if err != nil || got.ConversionsDone != 1 || got.ConversionsTotal != 1 {
				t.Fatal(got, err)
			}
			if book {
				if got.Converting.Status != "waiting" {
					t.Fatal(got)
				}
				if _, err = s.Store.DB.Exec("UPDATE book_layout_jobs SET status='complete' WHERE document_id='doc'"); err != nil {
					t.Fatal(err)
				}
				s.processing.recoverConversions()
				got, err = s.Store.processing("doc")
			}
			if err != nil || got.Converting.Status != "complete" {
				t.Fatal(got, err)
			}
		})
	}
}

func TestConversionClaimGenerationAndRecovery(t *testing.T) {
	s, _, m := formulaFixture(t)
	if err := s.processing.queueConversions("doc", m.Blocks[:1], false); err != nil {
		t.Fatal(err)
	}
	_, _, old, ok := s.processing.claimConversion(t.Context())
	if !ok {
		t.Fatal("claim")
	}
	if err := s.processing.conversionReady("doc", old); err != nil {
		t.Fatal(err)
	}
	s.processing.recoverConversions()
	p, err := s.Store.processing("doc")
	if err != nil || p.Converting.Status != "queued" {
		t.Fatal(p, err)
	}
	_, _, current, ok := s.processing.claimConversion(t.Context())
	if !ok {
		t.Fatal("reclaim")
	}
	assertStale := func(c conversionClaim) {
		t.Helper()
		if err := s.processing.conversionReady("doc", c); !errors.Is(err, errStaleConversion) {
			t.Fatalf("stale ready %v", err)
		}
		result := c.TranslationBlock
		result.Status = "complete"
		if err := s.processing.finishConversion("doc", c, result); !errors.Is(err, errStaleConversion) {
			t.Fatalf("stale result %v", err)
		}
	}
	assertStale(old)
	if err := s.processing.conversionReady("doc", current); err != nil {
		t.Fatal(err)
	}
	if s.Store.publishedTelemetry("doc").Vision.activeSince.IsZero() {
		t.Fatal("recovered worker has no clock")
	}
	write := func() {
		if err := os.WriteFile(filepath.Join(s.analysisDir("doc"), "manifest.json"), []byte(jsonText(m)), 0600); err != nil {
			t.Fatal(err)
		}
		s.manifests.invalidate("doc")
	}
	m.Run = id()
	write()
	assertStale(current)
	m.Run = current.generation
	original := m.Blocks[0]
	m.Blocks[0].Text = "replacement formula"
	write()
	assertStale(current)
	if row := conversionStatus(t, s, original); row.Status != "running" {
		t.Fatal(row)
	}
}

func TestTelemetryCompactionPreservesSameMillisecondExtrema(t *testing.T) {
	var stage stageTelemetry
	for i := 0; i < 500; i++ {
		rate := 5.
		if i == 2 {
			rate = 900
		}
		if i == 3 {
			rate = 0
		}
		stage.sample(rateSample{Done: i, ElapsedMs: 1, Rate: rate})
	}
	for _, done := range []int{0, 2, 3, 499} {
		if !slices.ContainsFunc(stage.Samples, func(s rateSample) bool { return s.Done == done }) {
			t.Fatal("lost extreme", done)
		}
	}
}

func TestFailedTelemetryCapacityAndImmutableViews(t *testing.T) {
	var store Store
	for i := 0; i < 256; i++ {
		doc := fmt.Sprint(i)
		store.recordLayout(doc, 0, true, false)
		store.recordLayout(doc, 0, false, false)
		p := Processing{DocumentID: doc, Status: "running", Translating: &ProcessingStage{Status: "running"}}
		store.recordProcessing(p, nil)
		old := store.publishedTelemetry(doc)
		p.Status, p.Translating.Status = "failed", "failed"
		store.recordProcessing(p, nil)
		if old.Translation.activeSince.IsZero() || store.publishedTelemetry(doc).retention() != 0 {
			t.Fatal("mutated snapshot or leaked failure")
		}
		if len(store.telemetry) > telemetryCapacity {
			t.Fatal("capacity exceeded")
		}
	}
}

func TestProcessingSnapshotsDoNotBlockOtherDocuments(t *testing.T) {
	s, _, _ := formulaFixture(t)
	unlock := s.Store.processingLocks.lock("doc")
	defer unlock()
	s.processing.queue.mu.Lock()
	defer s.processing.queue.mu.Unlock()
	s.processing.feed.mu.Lock()
	defer s.processing.feed.mu.Unlock()
	done := make(chan struct{})
	go func() {
		defer close(done)
		var wg sync.WaitGroup
		for i := 0; i < 12; i++ {
			wg.Go(func() {
				doc := fmt.Sprint(i)
				for n := 0; n < 100; n++ {
					s.Store.recordLayout(doc, n, true, true)
					snapshot := s.Store.publishedTelemetry(doc).snapshot(time.Now(), false)
					if _, err := json.Marshal(snapshot); err != nil {
						t.Error(err)
					}
				}
			})
		}
		for range 20 {
			views, err := s.processing.processingViews()
			if err != nil || len(views) != 1 {
				t.Error("list", err)
				return
			}
			data, err := json.Marshal(views[0])
			var fields map[string]json.RawMessage
			if err != nil || json.Unmarshal(data, &fields) != nil || fields["enabled"] == nil || fields["incomplete"] == nil {
				t.Error("missing required processing flags")
			}
		}
		wg.Wait()
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("polling took a scheduler lock")
	}
}

func TestReparseFailureReleasesTelemetry(t *testing.T) {
	s, p, m := completedTranslationFixture(t)
	prepareReparseDocument(t, s)
	t.Setenv("NEOREAD_PROCESSOR", "")
	if err := s.translation.queueRetranslation(p, m, translationRunOptions{}); err != nil {
		t.Fatal(err)
	}
	p, err := s.Store.processing("doc")
	if err != nil {
		t.Fatal(err)
	}
	if err = s.processing.processTranslation(t.Context(), &p); err == nil {
		t.Fatal("missing worker accepted")
	}
	state := s.Store.publishedTelemetry("doc")
	if state.reparsing || state.retention() != 0 {
		t.Fatalf("failed run retained %+v", state)
	}
}

func TestConversionCommitRollsBackWithProgress(t *testing.T) {
	s, _, m := formulaFixture(t)
	if code, msg := s.processing.enqueueConversion("doc", m.Blocks[0].ID); code != 202 {
		t.Fatal(code, msg)
	}
	_, _, claim, ok := s.processing.claimConversion(t.Context())
	if !ok {
		t.Fatal("no claim")
	}
	if err := s.processing.conversionReady("doc", claim); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Store.DB.Exec("CREATE TRIGGER reject_progress BEFORE UPDATE ON document_processing BEGIN SELECT RAISE(ABORT,'blocked'); END"); err != nil {
		t.Fatal(err)
	}
	row := claim.TranslationBlock
	row.Status = "complete"
	if err := s.processing.finishConversion("doc", claim, row); err == nil {
		t.Fatal("committed without progress")
	}
	if conversionStatus(t, s, m.Blocks[0]).Status != "running" || s.Store.publishedTelemetry("doc").Vision.completed != 0 {
		t.Fatal("partial result or telemetry escaped rollback")
	}
}

type stalledConversionResponse struct {
	*httptest.ResponseRecorder
	entered, release chan struct{}
}

func (w *stalledConversionResponse) WriteHeader(code int) {
	close(w.entered)
	<-w.release
	w.ResponseRecorder.WriteHeader(code)
}

func TestConversionResponseDoesNotHoldLocks(t *testing.T) {
	s, _, m := formulaFixture(t)
	req := httptest.NewRequest(http.MethodPost, "/", strings.NewReader(jsonText(map[string]string{"blockId": m.Blocks[0].ID})))
	req.SetPathValue("id", "doc")
	w := &stalledConversionResponse{httptest.NewRecorder(), make(chan struct{}), make(chan struct{})}
	finished := make(chan struct{})
	go func() { defer close(finished); s.processing.requestConversions(w, req) }()
	defer func() { close(w.release); <-finished }()
	select {
	case <-w.entered:
	case <-time.After(3 * time.Second):
		t.Fatal("no response")
	}
	if !s.processing.queue.mu.TryLock() {
		t.Fatal("queue held during response")
	}
	s.processing.queue.mu.Unlock()
	done := make(chan struct{})
	go func() { defer close(done); s.Store.recordLayout("doc", 1, true, true) }()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("document held during response")
	}
}
