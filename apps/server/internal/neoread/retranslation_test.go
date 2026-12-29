package neoread

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"neoread.local/server/internal/harness"
)

func completedTranslationFixture(t *testing.T) (*Server, Processing, layoutManifest) {
	t.Helper()
	s, p, m := translationFixture(t)
	for _, b := range m.Blocks {
		tx := newTranslation(b)
		tx.Status = "complete"
		tx.Sentences = []TranslationSentence{{Source: b.Text, Target: "旧译文"}}
		if err := s.translation.saveTranslation("doc", tx); err != nil {
			t.Fatal(err)
		}
	}
	p.Translating = &ProcessingStage{Status: "complete"}
	p.TranslationsDone, p.TranslationsTotal = 2, 2
	aggregateProcessing(&p)
	if err := s.Store.saveProcessing(p); err != nil {
		t.Fatal(err)
	}
	// A reachable fake provider is only needed by tests that actually generate.
	configureTranslationTest(t, s, "http://127.0.0.1:1")
	return s, p, m
}

func assertVisibleOldTranslation(t *testing.T, s *Server) {
	t.Helper()
	out := request(t, s, "GET", "/api/documents/doc/translations", nil)
	var items []TranslationBlock
	if out.Code != 200 || json.Unmarshal(out.Body.Bytes(), &items) != nil || len(items) < 2 {
		t.Fatal(out.Code, out.Body.String())
	}
	for _, item := range items[:2] {
		if item.Status != "complete" || len(item.Sentences) != 1 || item.Sentences[0].Target != "旧译文" {
			t.Fatalf("old translation lost: %+v", item)
		}
	}
}

func TestRetranslationPreservesTextFormulasAndSnapshotAcrossRestart(t *testing.T) {
	s, p, m := completedTranslationFixture(t)
	formula := m.Blocks[0]
	formula.ID, formula.Label, formula.Image, formula.Text = "p1-b3", "display_formula", "assets/p1-b3.png", "x"
	m.Blocks = append(m.Blocks, formula)
	if err := os.WriteFile(filepath.Join(s.analysisDir("doc"), "manifest.json"), []byte(jsonText(m)), 0600); err != nil {
		t.Fatal(err)
	}
	f := newTranslation(formula)
	f.Status, f.FormulaMarkdown = "complete", "$$x$$"
	if err := s.translation.saveTranslation("doc", f); err != nil {
		t.Fatal(err)
	}
	oldPrompt := "自然中文，保留术语"
	c := s.aiConfig()
	c.TranslationPrompt = &oldPrompt
	c.TranslationModels = map[string]string{"codex": "chosen-model"}
	if err := s.writeAIConfig(c); err != nil {
		t.Fatal(err)
	}
	p = assistanceRequest(t, s, "retranslate")
	if !p.Retranslating || p.Phase != "translating" || p.Status != "queued" {
		t.Fatal(p)
	}
	assertVisibleOldTranslation(t, s)
	items, _ := s.translations("doc", m)
	if items[0].Status != "complete" || items[2].Status != "complete" || items[2].FormulaMarkdown != "$$x$$" {
		t.Fatal(items)
	}
	if out := request(t, s, "POST", "/api/documents/doc/assistance", strings.NewReader(`{"action":"retranslate"}`)); out.Code != 409 {
		t.Fatal("duplicate restart accepted", out.Code)
	}
	p = controlRequest(t, s, stageLayout, "pause").Processing
	if !p.isPaused(stageLayout) || !p.Retranslating {
		t.Fatal(p)
	}
	store, err := OpenStore(s.Store.Root)
	if err != nil {
		t.Fatal(err)
	}
	defer store.DB.Close()
	reopened := NewServer(store, "test-secret", "")
	assertVisibleOldTranslation(t, reopened)
	options, err := reopened.translation.retranslationOptions(&p)
	if err != nil || options.Prompt != oldPrompt || options.Model != "chosen-model" {
		t.Fatal(options, err)
	}
	changed := "其他提示词"
	c.TranslationPrompt = &changed
	c.TranslationModels["codex"] = "other-model"
	frozen := options.apply(c)
	if *frozen.TranslationPrompt != oldPrompt || frozen.TranslationModels["codex"] != "chosen-model" || c.TranslationModels["codex"] != "other-model" {
		t.Fatal("snapshot not isolated")
	}
	p = controlRequest(t, reopened, stageLayout, "resume").Processing
	if p.Phase != "translating" || !p.Retranslating {
		t.Fatal("resume scheduled layout again", p)
	}
}

func TestRetranslationWaitsForProviderCompletionAndRetainsFailedOutput(t *testing.T) {
	for _, outcome := range []string{"success", "failure", "cancel"} {
		t.Run(outcome, func(t *testing.T) {
			s, _, m := completedTranslationFixture(t)
			prepareReparseDocument(t, s)
			reparseFixture(t, m)
			p := assistanceRequest(t, s, "retranslate")
			if err := s.processing.refreshRetranslationLayout(t.Context(), &p); err != nil {
				t.Fatal(err)
			}
			doc, _ := s.Store.Document("doc")
			items, _ := s.translations("doc", m)
			batch := translationBatches(m, items, translationBatchCharacters)[0]
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			invoked := false
			stream := &GenerationService{primary: "codex", harness: adapterFunc(func(_ context.Context, _ harness.Request, emit func(harness.Event) error) (harness.Result, error) {
				invoked = true
				text := translationLine(m.Blocks[0]) + translationLine(m.Blocks[1])
				if err := emit(harness.Event{Text: text}); err != nil {
					return harness.Result{}, err
				}
				assertVisibleOldTranslation(t, s)
				if outcome == "failure" {
					return harness.Result{}, errors.New("connection lost")
				}
				if outcome == "cancel" {
					cancel()
					return harness.Result{}, context.Canceled
				}
				return harness.Result{Text: text, FinishReason: "stop"}, nil
			})}
			attempt, err := s.translation.translationAttempt(ctx, doc, m, batch, stream, func() {})
			if !invoked {
				t.Fatal("provider path was not exercised")
			}
			if err != nil {
				t.Fatal(err)
			}
			if outcome != "success" {
				if attempt.err == nil || len(attempt.committed) != 0 || len(attempt.decoder.received) != 2 {
					t.Fatal("failed replacement considered complete", attempt)
				}
				assertVisibleOldTranslation(t, s)
			} else {
				visible, _ := s.visibleTranslations("doc", m)
				if attempt.err != nil || visible[0].Sentences[0].Target != "译文。" {
					t.Fatal(attempt.err, visible)
				}
				previous, _ := s.translation.translationPrevious("doc", m.translationParagraphs())
				if len(previous) != 0 {
					t.Fatal("successful replacement retained stale overlay")
				}
			}
		})
	}
}

func TestRetranslationQueueRollsBackAndJoinsOldWorker(t *testing.T) {
	s, p, m := completedTranslationFixture(t)
	if _, err := s.Store.DB.Exec(`CREATE TRIGGER reject_restart BEFORE INSERT ON translation_restarts BEGIN SELECT RAISE(FAIL,'disk failure'); END`); err != nil {
		t.Fatal(err)
	}
	if err := s.translation.queueRetranslation(p, m, snapshotTranslationOptions(s.aiConfig())); err == nil {
		t.Fatal("transaction failure not returned")
	}
	items, _ := s.translations("doc", m)
	previous, _ := s.translation.translationPrevious("doc", m.translationParagraphs())
	if items[0].Status != "complete" || len(previous) != 0 {
		t.Fatal("partially committed restart", items, previous)
	}
	if _, err := s.Store.DB.Exec("DROP TRIGGER reject_restart"); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	task := &documentTask{cancel: cancel, done: make(chan struct{})}
	s.processing.queue.active = map[string]*documentTask{"doc": task}
	go func() { <-ctx.Done(); s.processing.queue.finish("doc", task) }()
	assistanceRequest(t, s, "retranslate")
	select {
	case <-task.done:
	default:
		t.Fatal("old worker still active")
	}
	assertVisibleOldTranslation(t, s)
}

func TestRetranslationRunsThroughExistingLaneAndClearsRestartState(t *testing.T) {
	s, _, m := completedTranslationFixture(t)
	prepareReparseDocument(t, s)
	reparseFixture(t, m)
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		batch := readTranslationInput(t, r).Batch
		if len(batch.Paragraphs) != 2 {
			t.Error("missing retranslation scope")
		}
		writeTestReply(w, translationLine(m.Blocks[0])+translationLine(m.Blocks[1]))
	}))
	defer provider.Close()
	configureTranslationTest(t, s, provider.URL)
	p := assistanceRequest(t, s, "retranslate")
	if err := s.processing.processTranslation(t.Context(), &p); err != nil {
		t.Fatal(err)
	}
	if p.Status != "complete" || p.Retranslating || p.TranslationsDone != 2 {
		t.Fatal(p)
	}
	visible, _ := s.visibleTranslations("doc", m)
	if visible[0].Sentences[0].Target != "译文。" {
		t.Fatal(visible)
	}
}

func TestRetranslationFailureVisibleWithPreviousTranslationPreserved(t *testing.T) {
	s, _, m := completedTranslationFixture(t)
	assistanceRequest(t, s, "retranslate")
	item := newTranslation(m.Blocks[0])
	item.Status, item.Error = "failed", "原文句子未完整对应"
	_, events, stopStream, streamErr := s.translation.subscribeTranslations("doc")
	if streamErr != nil {
		t.Fatal(streamErr)
	}
	defer stopStream()
	if err := s.translation.saveTranslation("doc", item); err != nil {
		t.Fatal(err)
	}
	visible, err := s.visibleTranslations("doc", m)
	if err != nil || visible[0].Status != "failed" || visible[0].Error != item.Error {
		t.Fatalf("failure hidden: %+v, %v", visible, err)
	}
	if len(visible[0].Sentences) != 1 || visible[0].Sentences[0].Target != "旧译文" {
		t.Fatalf("failed replacement hid the previous text: %+v", visible[0])
	}
	select {
	case event := <-events.ch:
		if jsonText(event) != jsonText(visible[0]) {
			t.Fatalf("SSE differs from reloaded translation: %+v %+v", event, visible[0])
		}
	default:
		t.Fatal("failure did not publish a translation")
	}
	current, err := s.translations("doc", m)
	if err != nil || current[0].Status != "failed" {
		t.Fatalf("failed replacement no longer retryable: %+v %v", current, err)
	}
	previous, err := s.translation.translationPrevious("doc", m.translationParagraphs())
	if err != nil || !previous[item.key()] {
		t.Fatal("previous translation lost", err)
	}
}
