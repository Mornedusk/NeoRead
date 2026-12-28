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
	"slices"
	"strings"
	"testing"
	"time"

	"neoread.local/server/internal/fault"
	"neoread.local/server/internal/harness"
)

type testHarness struct {
	key string
	adapterFunc
}

func (h testHarness) ID() string   { return h.key }
func (h testHarness) Name() string { return "Test " + h.key }
func (h testHarness) Detect(context.Context) harness.Status {
	return harness.Status{Available: true, Binary: "fixture"}
}
func (h testHarness) Models(context.Context) ([]harness.Model, error) {
	return []harness.Model{{ID: "test", Name: "Test", SupportedEfforts: []string{"custom"}}}, nil
}
func (f adapterFunc) ID() string                                      { return "fixture" }
func (f adapterFunc) Name() string                                    { return "Fixture" }
func (f adapterFunc) Detect(context.Context) harness.Status           { return harness.Status{Available: true} }
func (f adapterFunc) Models(context.Context) ([]harness.Model, error) { return nil, nil }

func installHarness(t *testing.T, s *Server, key string, f adapterFunc) {
	t.Helper()
	s.configMu.Lock()
	defer s.configMu.Unlock()
	a := testHarness{key, f}
	entry := harnessEntry{ID: key, Name: a.Name(), Kind: harness.Kind(key), Source: "manual", adapter: a}
	entries := slices.Clone(s.state.Entries)
	for i, e := range entries {
		if e.ID == key {
			entries[i] = entry
			s.state.Entries = entries
			return
		}
	}
	s.state.Entries = append(entries, entry)
}
func (s *Server) writeAIConfig(c AIConfig) error {
	s.configMu.Lock()
	defer s.configMu.Unlock()
	st := s.state
	c.entries = nil
	st.Config = c
	st.Entries = slices.Clone(st.Entries)
	return s.commit(st)
}
func harnessReply(emit func(harness.Event) error, text string) (harness.Result, error) {
	err := emit(harness.Event{Text: text})
	return harness.Result{Text: text, FinishReason: "stop"}, err
}
func fixtureHarness(t *testing.T, s *Server, p, mode string) {
	installHarness(t, s, p, func(ctx context.Context, r harness.Request, emit func(harness.Event) error) (harness.Result, error) {
		if mode == "cancel" {
			_ = emit(harness.Event{Text: "partial"})
			<-ctx.Done()
			return harness.Result{}, ctx.Err()
		}
		_ = emit(harness.Event{Metrics: []harness.ModelTokens{{Model: "fixture", Tokens: &harness.TokenCounts{InputTokens: 10, OutputTokens: 20, TotalTokens: 30}}}})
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
func testStream(url, imageURL string) adapterFunc {
	return func(ctx context.Context, r harness.Request, emit func(harness.Event) error) (harness.Result, error) {
		target := url
		if len(r.Images) > 0 {
			if imageURL == "" {
				return harness.Result{}, fault.New(fault.ErrorCapability, "测试助手不支持图片")
			}
			target = imageURL
		}
		body := jsonText(map[string]any{"model": r.Model, "messages": []any{map[string]string{"role": "system", "content": r.SystemPrompt}, map[string]string{"role": "user", "content": r.Prompt}}})
		request, err := http.NewRequestWithContext(ctx, "POST", target, strings.NewReader(body))
		if err != nil {
			return harness.Result{}, err
		}
		res, err := http.DefaultClient.Do(request)
		if err != nil {
			return harness.Result{}, err
		}
		defer res.Body.Close()
		switch res.StatusCode {
		case 401:
			return harness.Result{}, fault.New(fault.ErrorAuthentication, "未登录")
		case 402:
			return harness.Result{}, fault.New(fault.ErrorBilling, "额度不足")
		case 408, 504:
			return harness.Result{}, context.DeadlineExceeded
		}
		var text strings.Builder
		scan := bufio.NewScanner(res.Body)
		scan.Buffer(nil, 8<<20)
		for scan.Scan() {
			if scan.Text() == "done" {
				return harness.Result{Text: text.String(), FinishReason: "stop"}, nil
			}
			var chunk string
			if err := json.Unmarshal(scan.Bytes(), &chunk); err != nil {
				return harness.Result{}, err
			}
			text.WriteString(chunk)
			if err := emit(harness.Event{Text: chunk}); err != nil {
				return harness.Result{}, err
			}
		}
		return harness.Result{}, errors.New("missing terminal")
	}
}
func configureTestStream(t *testing.T, s *Server, url, imageURL string) {
	installHarness(t, s, "codex", testStream(url, imageURL))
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
	for kind, def := range harness.Builtins() {
		files := harness.Discover(kind)
		if len(files) == 0 {
			continue
		}
		h := def.Bind(harness.Target{EntryID: string(kind), Label: def.Name, File: files[0]})
		t.Run(h.ID(), func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 90*time.Second)
			defer cancel()
			var text strings.Builder
			result, err := h.Stream(ctx, harness.Request{Prompt: "Reply with OK only", SystemPrompt: readerSystemPrompt}, func(e harness.Event) error { text.WriteString(e.Text); return nil })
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
