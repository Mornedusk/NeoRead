package neoread

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"neoread.local/server/internal/harness"
)

func TestHarnessRegistryAPI(t *testing.T) {
	s := testServer(t)
	var requests []harness.Request
	installHarness(t, s, "new-cli", func(ctx context.Context, req harness.Request, emit func(harness.Event) error) (harness.Result, error) {
		requests = append(requests, req)
		return harnessReply(emit, "OK")
	})
	get := func(path string) string {
		out := request(t, s, "GET", path, nil)
		if out.Code != 200 {
			t.Fatal(out.Body.String())
		}
		return out.Body.String()
	}
	var providers []struct {
		ID, Name, Binary string
		Available        bool
	}
	if err := json.Unmarshal([]byte(get("/api/providers")), &providers); err != nil {
		t.Fatal(err)
	}
	found := false
	for _, p := range providers {
		if p.ID == "new-cli" && p.Name == "Test new-cli" && p.Available && p.Binary == "fixture" {
			found = true
		}
	}
	if !found {
		t.Fatal(providers)
	}
	if !strings.Contains(get("/api/ai/models?provider=new-cli"), "custom") {
		t.Fatal("missing effort")
	}
	config := AIConfig{Primary: "new-cli", Models: map[string]string{"new-cli": "chat"}, Efforts: map[string]map[string]string{"new-cli": {"chat": "high"}}, TranslationProvider: "codex", TranslationModels: map[string]string{"codex": "fast"}, TranslationEfforts: map[string]map[string]string{"codex": {"fast": "low"}}}
	if w := request(t, s, "PUT", "/api/ai/config", strings.NewReader(jsonText(config))); w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	var saved AIConfig
	if err := json.Unmarshal([]byte(get("/api/ai/config")), &saved); err != nil {
		t.Fatal(err)
	}
	g := s.taskGenerationService(saved, taskTranslation)
	if g.primary != "codex" || g.model != "fast" || g.effort != "low" {
		t.Fatal("translation used chat preference")
	}
	if w := request(t, s, "POST", "/api/ai/test/new-cli", nil); w.Code != 200 || len(requests) != 1 || requests[0].Prompt != "Reply with OK only" || requests[0].Model != "chat" || requests[0].Effort != "high" {
		t.Fatal(w.Body.String(), requests)
	}
	for _, bad := range []string{`{"primary":"unknown"}`, `{"primary":"codex","models":{"codex":"test&bad"}}`, `{"api":{"key":"no"}}`} {
		if w := request(t, s, "PUT", "/api/ai/config", strings.NewReader(bad)); w.Code != 400 {
			t.Fatal("accepted invalid config", bad)
		}
	}
}

func TestHarnessWorkSession(t *testing.T) {
	s, _ := prepareConversationFixture(t)
	session := createSessionTest(t, s)
	dir := t.TempDir()
	w := request(t, s, "PATCH", "/api/documents/doc/chat-sessions/"+session.ID, strings.NewReader(jsonText(map[string]string{"workDirectory": dir})))
	if w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	received := make(chan harness.Request, 1)
	installHarness(t, s, "codex", func(ctx context.Context, req harness.Request, emit func(harness.Event) error) (harness.Result, error) {
		received <- req
		return harnessReply(emit, "OK")
	})
	record := awaitRunTest(t, s, startSessionTest(t, s, session, "inspect this document"))
	if record.Status != "completed" {
		t.Fatal(record.Error)
	}
	req := <-received
	want, _ := resolveChatWorkDirectory(dir)
	if req.WorkDirectory != want || !strings.Contains(req.FullPrompt(), "inspect this document") || !strings.Contains(req.FullPrompt(), "serial transactions") {
		t.Fatal("missing workspace, question or passages")
	}
}
