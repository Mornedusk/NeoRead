package neoread

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestDocumentReadingSoftStopPreservesFailuresAndEvidence(t *testing.T) {
	_, a := originalDocumentFixture(t)
	if _, err := a.call(t.Context(), "read_passage", json.RawMessage(jsonText(map[string]string{"blockId": a.corpus.Passages[1].ID}))); err != nil {
		t.Fatal(err)
	}
	reading, stop := context.WithCancel(t.Context())
	stop()
	if _, err := a.call(reading, "get_outline", json.RawMessage(`{}`)); !errors.Is(err, context.Canceled) || a.fatal != nil {
		t.Fatal("ending only the reading phase poisoned the full request", err)
	}
	a.calls = documentToolCalls - 3
	raw, err := a.call(t.Context(), "get_outline", json.RawMessage(`{}`))
	if err != nil || !strings.Contains(string(raw), `"shouldFinish":true`) || !strings.Contains(string(raw), `"recommendedRemainingCalls":2`) {
		t.Fatal("missing advance budget feedback", err, string(raw))
	}
	a.bytes = (2 << 20) - 1
	if _, err = a.call(t.Context(), "read_passage", json.RawMessage(jsonText(map[string]string{"blockId": a.corpus.Passages[2].ID}))); err != nil || a.fatal != nil || len(a.Evidence) != 2 || a.readingStopped() {
		t.Fatal("former evidence budget blocked source", err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err = a.check(ctx); !errors.Is(err, context.Canceled) {
		t.Fatal("user cancellation was masked", err)
	}

}

func TestPartialCorpusDisclosesGapsWithoutBudgetStop(t *testing.T) {
	s, a := prepareConversationFixture(t)
	fixtureHarness(t, s, "codex", "")
	if err := os.WriteFile(filepath.Join(s.Store.Root, "cache", "doc", "b.xhtml"), []byte("<html><body></body></html>"), 0600); err != nil {
		t.Fatal(err)
	}
	var err error
	a.corpus, err = s.documentCorpus(t.Context(), "doc", nil)
	if err != nil || a.corpus.Coverage.Status != "partial" {
		t.Fatal("fixture did not lose a chapter", err)
	}

	r := conversationRequest(t, s, "codex", "请核对原文")
	if strings.Count(r.Body.String(), "event: done") != 1 {
		t.Fatal(r.Body)
	}
	if !strings.Contains(r.Body.String(), "无法检索的原文范围") || strings.Contains(r.Body.String(), "因结束阅读") {
		t.Fatal("gap notice missing or malformed", r.Body)
	}
	history, err := s.Store.chatHistory("doc")
	if err != nil || len(history) != 2 || !strings.Contains(history[1].Content, "无法检索的原文范围") {
		t.Fatal("notice not saved", err, history)
	}
}
