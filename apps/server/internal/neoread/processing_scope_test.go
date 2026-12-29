package neoread

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"sync"
	"testing"
	"time"
)

func TestChapterExtensionDuringLearningFinalization(t *testing.T) {
	s, _, _, _ := chapterPreemptionFixture(t)
	d, err := s.Store.ActiveDocument("doc")
	if err != nil {
		t.Fatal(err)
	}
	p, err := s.Store.processing(d.ID)
	if err != nil {
		t.Fatal(err)
	}
	p.Chapter, p.Phase, p.Status, p.Translating = &PageRange{2, 2}, "learning", "running", nil
	if err := s.Store.saveProcessing(p); err != nil {
		t.Fatal(err)
	}
	if err := s.processing.learnBookChapter(t.Context(), d, &p); err != nil {
		t.Fatal(err)
	}
	// Capture A immediately before the unlocked corpus build. Admit B while
	// the build is preparing, then finish with the original worker snapshot.
	a, err := s.Store.processing(d.ID)
	if err != nil || !slices.Equal(a.TranslationBlocks, []string{"p2-b1"}) {
		t.Fatal(a, err)
	}
	if _, err = s.processing.documentCorpus(t.Context(), d.ID, func() error {
		if code, result := requestRange(t, s, 3, 3); code != 202 || result.Queued != 1 {
			t.Fatal(code, result)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if err = s.processing.finishLearning(d, &a); err != nil {
		t.Fatal(err)
	}
	if err = s.Store.updateProcessing(p, learningFailure); err != nil {
		t.Fatal(err)
	}
	claimed, _, task, err := s.processing.queue.claim(t.Context(), "translating")
	if err != nil {
		t.Fatal(err)
	}
	defer s.processing.queue.finish(d.ID, task)
	if claimed.Chapter != nil || claimed.TranslationsTotal != 2 || !slices.Equal(claimed.TranslationBlocks, []string{"p2-b1", "p3-b1"}) {
		t.Fatal("lost accepted chapter", claimed)
	}
}

func TestRunningChapterExtensionKeepsCumulativeProgress(t *testing.T) {
	checkChapterExtension(t, false)
}
func TestFailedChapterDoesNotAdvanceAppendedScope(t *testing.T) { checkChapterExtension(t, true) }
func checkChapterExtension(t *testing.T, failFirst bool) {
	var firstRequest sync.Once
	firstDone, terminal := 1, "complete"
	if failFirst {
		firstDone, terminal = 0, "failed"
	}
	s, _, _, _ := chapterPreemptionFixture(t)
	entered := make(chan string, 2)
	advance := make(chan struct{})
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		batch := readTranslationInput(t, r).Batch
		if len(batch.Paragraphs) != 1 {
			t.Errorf("unexpected batch %+v", batch)
			return
		}
		paragraph := batch.Paragraphs[0]
		gate := func() { entered <- paragraph.BlockID; <-advance }
		if failFirst && paragraph.BlockID == "p2-b1" {
			firstRequest.Do(gate)
			writeTestReply(w, "invalid paragraph")
			return
		}
		gate()
		writeTestReply(w, translationParagraphLine(paragraph))
	}))
	defer provider.Close()
	defer close(advance)
	configureTranslationTest(t, s, provider.URL)
	queue := s.processing.queue
	requestPage := func(page int) {
		t.Helper()
		if code, result := requestRange(t, s, page, page); code != 202 || result.Queued != 1 {
			t.Fatal(code, result)
		}
	}
	check := func(done, total int, status string) string {
		t.Helper()
		p, err := s.Store.processing("doc")
		if err != nil || p.Status != status || p.TranslationsDone != done || p.TranslationsTotal != total {
			t.Fatalf("want %s %d/%d, got %+v %v", status, done, total, p, err)
		}
		if status == "running" && p.Detail != translationProgressDetail(p) {
			t.Fatal("stale progress label", p.Detail)
		}
		stage := s.Store.publishedTelemetry("doc").Translation
		if stage == nil || stage.completed != done {
			t.Fatalf("incorrect work recorded %+v", stage)
		}
		last := 0
		for _, sample := range stage.Samples {
			if sample.Done < last || sample.Done > done {
				t.Fatalf("counter regressed %+v", stage.Samples)
			}
			last = sample.Done
		}
		return stage.RunID
	}
	run := func(page int) <-chan error {
		t.Helper()
		p, ctx, task, err := queue.claim(t.Context(), "translating")
		if err != nil {
			t.Fatal(err)
		}
		finished := make(chan error, 1)
		go func() {
			err := s.processing.processTranslation(ctx, &p)
			queue.finish("doc", task)
			finished <- err
		}()
		select {
		case block := <-entered:
			if block != fmt.Sprintf("p%d-b1", page) {
				t.Fatal(block)
			}
		case err := <-finished:
			t.Fatal("worker returned early", err)
		case <-time.After(5 * time.Second):
			t.Fatal("worker never entered provider")
		}
		return finished
	}
	requestPage(2)
	first := run(2)
	id := check(0, 1, "running")
	requestPage(3)
	if check(0, 2, "running") != id {
		t.Fatal("append changed generation")
	}
	advance <- struct{}{}
	if err := <-first; err != nil {
		t.Fatal(err)
	}
	if check(firstDone, 2, "queued") != id {
		t.Fatal("first completion changed generation")
	}
	second := run(3)
	if check(firstDone, 2, "running") != id {
		t.Fatal("continued worker changed generation")
	}
	advance <- struct{}{}
	if err := <-second; err != nil {
		t.Fatal(err)
	}
	if check(firstDone+1, 2, terminal) != id {
		t.Fatal("scope did not drain in one generation")
	}
}

func TestBookFailureClosesWaitingVisionUntilRetry(t *testing.T) {
	s, _, m := formulaFixture(t)
	saveCompleteTable(t, s, m.Blocks[1])
	if _, err := s.Store.DB.Exec("UPDATE documents SET by_chapter=1 WHERE id='doc'"); err != nil {
		t.Fatal(err)
	}
	if err := s.Store.queueBookLayout(); err != nil {
		t.Fatal(err)
	}
	if code, msg := s.processing.enqueueConversion("doc", m.Blocks[0].ID); code != 202 {
		t.Fatal(code, msg)
	}
	_, _, claim, ok := s.processing.claimForTest(t)
	if !ok {
		t.Fatal("missing claim")
	}
	if err := s.processing.conversionReady("doc", claim); err != nil {
		t.Fatal(err)
	}
	row := claim.TranslationBlock
	row.Status = "complete"
	if err := s.processing.finishConversion("doc", claim, row); err != nil {
		t.Fatal(err)
	}
	check := func(job, vision string, waiting bool) {
		t.Helper()
		views, err := s.processing.processingViews()
		if err != nil || len(views) != 1 {
			t.Fatal(err, views)
		}
		v := views[0]
		tr := s.Store.publishedTelemetry("doc")
		if v.BookLayout.Status != job || v.Converting.Status != vision || v.Telemetry.Vision.TotalFinalized == waiting || tr.waiting != waiting || (tr.retention() == 2) != waiting {
			t.Fatalf("job %+v vision %+v telemetry %+v", v.BookLayout, v.Converting, tr)
		}
	}
	check("queued", "waiting", true)
	s.processing.finishBookLayout("doc", "failed", bookLayoutProgress{PagesDone: 30, PagesTotal: 600})
	check("failed", "complete", false)
	s.processing.recoverConversions()
	check("failed", "complete", false)
	if err := s.processing.prioritizeBookLayout("doc"); err != nil {
		t.Fatal(err)
	}
	check("queued", "waiting", true)
	if err := os.Remove(filepath.Join(s.analysisDir("doc"), "manifest.json")); err != nil {
		t.Fatal(err)
	}
	s.processing.finishBookLayout("doc", "failed", bookLayoutProgress{})
	p, err := s.Store.processing("doc")
	if err != nil || p.Converting != nil || s.Store.publishedTelemetry("doc").waiting {
		t.Fatal("missing manifest left a phantom wait", p, err)
	}
}

func TestTranslationControlIsolatedAcrossDocuments(t *testing.T) {
	for _, command := range []string{"enqueue", "resume", "complete"} {
		t.Run(command, func(t *testing.T) {
			s, p, m := completedTranslationFixture(t)
			if _, err := s.Store.DB.Exec("INSERT INTO documents(id,type,title,author,size,created_at,last_opened_at,by_chapter) VALUES('other','pdf','second','',1,?,?,0)", now(), now()); err != nil {
				t.Fatal(err)
			}
			dir := s.analysisDir("other")
			if err := os.MkdirAll(dir, 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(dir, "manifest.json"), []byte(jsonText(m)), 0600); err != nil {
				t.Fatal(err)
			}
			p.DocumentID = "other"
			if err := s.Store.saveProcessing(p); err != nil {
				t.Fatal(err)
			}
			submit := func(doc string) error {
				if command == "complete" {
					row := newTranslation(m.Blocks[0])
					row.Status = "complete"
					row.Sentences = []TranslationSentence{{Source: m.Blocks[0].Text, Target: "新译文"}}
					return s.translation.saveTranslation(doc, row)
				}
				_, err := s.translation.submitTranslation(translationRequest{document: doc, block: m.Blocks[0].ID, replace: true})
				return err
			}
			unlock := s.Store.processingLocks.lock("doc")
			blocked := make(chan error, 1)
			go func() {
				if command == "resume" {
					_, err := s.processing.controlProcessing("doc", stageTranslation, "resume")
					blocked <- err
					return
				}
				blocked <- submit("doc")
			}()
			defer func() {
				unlock()
				if err := <-blocked; err != nil {
					t.Error(err)
				}
			}()
			deadline := time.Now().Add(3 * time.Second)
			for {
				locks := &s.processing.queue.control
				if command == "complete" {
					locks = &s.annotation.annotationWrites
				}
				release := locks.tryLock("doc")
				if release == nil {
					break
				}
				release()
				if time.Now().After(deadline) {
					t.Fatal("first command did not start")
				}
				runtime.Gosched()
			}
			finished := make(chan error, 1)
			go func() { finished <- submit("other") }()
			select {
			case err := <-finished:
				if err != nil {
					t.Fatal(err)
				}
			case <-time.After(3 * time.Second):
				t.Fatal("independent document blocked by control command")
			}
		})
	}
}
