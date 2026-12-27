package neoread

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/png"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"
)

type testHarness struct {
	key string
	adapterFunc
}

func (h testHarness) ID() string   { return h.key }
func (h testHarness) Name() string { return "Test " + h.key }
func (h testHarness) Detect(context.Context) HarnessStatus {
	return HarnessStatus{Available: true, Binary: "fixture"}
}
func (h testHarness) Models(context.Context) ([]AgentModel, error) {
	return []AgentModel{{ID: "test", Name: "Test", SupportedEfforts: []string{"custom"}}}, nil
}
func (f adapterFunc) ID() string                                   { return "fixture" }
func (f adapterFunc) Name() string                                 { return "Fixture" }
func (f adapterFunc) Detect(context.Context) HarnessStatus         { return HarnessStatus{Available: true} }
func (f adapterFunc) Models(context.Context) ([]AgentModel, error) { return nil, nil }

func installHarness(t *testing.T, key string, f adapterFunc) {
	t.Helper()
	registry.Lock()
	old := append([]Harness(nil), registry.entries...)
	registry.Unlock()
	t.Cleanup(func() { registry.Lock(); registry.entries = old; registry.Unlock() })
	h := testHarness{key, f}
	registry.Lock()
	for i, existing := range registry.entries {
		if existing.ID() == key {
			registry.entries[i] = h
			registry.Unlock()
			return
		}
	}
	registry.Unlock()
	RegisterHarness(h)
}
func harnessReply(emit func(ProviderEvent) error, text string) (GenerateResult, error) {
	err := emit(ProviderEvent{Text: text})
	return GenerateResult{Text: text, FinishReason: "stop"}, err
}
func fixtureHarness(t *testing.T, s *Server, p, mode string) {
	installHarness(t, p, func(ctx context.Context, r HarnessRequest, emit func(ProviderEvent) error) (GenerateResult, error) {
		if mode == "cancel" {
			_ = emit(ProviderEvent{Text: "partial"})
			<-ctx.Done()
			return GenerateResult{}, ctx.Err()
		}
		_ = emit(ProviderEvent{Metrics: []ModelTokens{{Model: "fixture", Tokens: &TokenCounts{InputTokens: 10, OutputTokens: 20, TotalTokens: 30}}}})
		return harnessReply(emit, "OK")
	})
	if err := s.writeAIConfig(AIConfig{Primary: p}); err != nil {
		t.Fatal(err)
	}
}
func testPNG() ([]byte, string, error) {
	var buf bytes.Buffer
	err := png.Encode(&buf, image.NewRGBA(image.Rect(0, 0, 32, 32)))
	return buf.Bytes(), "", err
}

type apiRoundTripper func(*http.Request) (*http.Response, error)

func (f apiRoundTripper) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// Test-only transport for the concurrent/interruptible processing fixtures.
// Each line carries a text chunk, followed by a separate completion record.
func configureTestStream(t *testing.T, s *Server, url, imageURL string) {
	installHarness(t, "codex", func(ctx context.Context, r HarnessRequest, emit func(ProviderEvent) error) (GenerateResult, error) {
		target := url
		if len(r.Input.images()) > 0 {
			if imageURL == "" {
				return GenerateResult{}, generationError(ErrorCapability, "测试助手不支持图片")
			}
			target = imageURL
		}
		body := jsonText(map[string]any{"model": r.Model, "messages": []any{map[string]string{"role": "system", "content": r.Input.systemPrompt()}, map[string]string{"role": "user", "content": r.Input.Prompt}}})
		request, err := http.NewRequestWithContext(ctx, "POST", target, strings.NewReader(body))
		if err != nil {
			return GenerateResult{}, err
		}
		res, err := http.DefaultClient.Do(request)
		if err != nil {
			return GenerateResult{}, err
		}
		defer res.Body.Close()
		switch res.StatusCode {
		case 401:
			return GenerateResult{}, generationError(ErrorAuthentication, "未登录")
		case 402:
			return GenerateResult{}, generationError(ErrorBilling, "额度不足")
		case 408, 504:
			return GenerateResult{}, context.DeadlineExceeded
		}
		var text strings.Builder
		scan := bufio.NewScanner(res.Body)
		scan.Buffer(nil, 8<<20)
		for scan.Scan() {
			if scan.Text() == "done" {
				return GenerateResult{Text: text.String(), FinishReason: "stop"}, nil
			}
			var chunk string
			if err := json.Unmarshal(scan.Bytes(), &chunk); err != nil {
				return GenerateResult{}, err
			}
			text.WriteString(chunk)
			if err := emit(ProviderEvent{Text: chunk}); err != nil {
				return GenerateResult{}, err
			}
		}
		return GenerateResult{}, errors.New("missing terminal")
	})
	if err := s.writeAIConfig(AIConfig{Primary: "codex", Models: map[string]string{"codex": "test"}}); err != nil {
		t.Fatal(err)
	}
}
func writeTestReply(w http.ResponseWriter, text string) {
	fmt.Fprintln(w, jsonText(text))
	fmt.Fprintln(w, "done")
}
func TestHarnessLive(t *testing.T) {
	if os.Getenv("NEOREAD_LIVE_HARNESSES") != "1" {
		t.Skip("requires local CLI accounts")
	}
	for _, h := range AllHarnesses() {
		t.Run(h.ID(), func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 90*time.Second)
			defer cancel()
			var text strings.Builder
			result, err := h.Stream(ctx, HarnessRequest{Input: AIInput{Prompt: "Reply with OK only"}}, func(e ProviderEvent) error { text.WriteString(e.Text); return nil })
			if err != nil {
				t.Fatal(err)
			}
			if strings.TrimSpace(result.Text) != "OK" || text.String() != result.Text {
				t.Fatal("unexpected response")
			}
		})
	}
}
func createSessionTest(t *testing.T, s *Server) ChatSession {
	t.Helper()
	out := request(t, s, "POST", "/api/documents/doc/chat-sessions", strings.NewReader(`{"provider":"codex"}`))
	if out.Code != 201 {
		t.Fatal(out.Code, out.Body.String())
	}
	var session ChatSession
	if err := json.Unmarshal(out.Body.Bytes(), &session); err != nil {
		t.Fatal(err)
	}
	return session
}
func startSessionTest(t *testing.T, s *Server, session ChatSession, question string) ChatRun {
	t.Helper()
	out := request(t, s, "POST", "/api/documents/doc/chat-sessions/"+session.ID+"/chat", strings.NewReader(jsonText(map[string]any{"provider": "codex", "prompt": question, "context": "", "userMessageId": id()})))
	if out.Code != 202 {
		t.Fatal(out.Code, out.Body.String())
	}
	var run ChatRun
	if err := json.Unmarshal(out.Body.Bytes(), &run); err != nil {
		t.Fatal(err)
	}
	return run
}
func awaitRunTest(t *testing.T, s *Server, run ChatRun) chatRunRecord {
	t.Helper()
	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		record, err := s.Store.readChatRun(run.SessionID, run.ID)
		if err != nil {
			t.Fatal(err)
		}
		if record.Status != "running" {
			return record
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("run did not settle")
	return chatRunRecord{}
}
