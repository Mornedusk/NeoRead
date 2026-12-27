package neoread

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestHarnessRegistryAPI(t *testing.T) {
	s := testServer(t)
	var requests []HarnessRequest
	installHarness(t, "new-cli", func(ctx context.Context, req HarnessRequest, emit func(ProviderEvent) error) (GenerateResult, error) {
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
	if w := request(t, s, "POST", "/api/ai/test/new-cli", nil); w.Code != 200 || len(requests) != 1 || requests[0].Input.Prompt != "Reply with OK only" || requests[0].Model != "chat" || requests[0].Effort != "high" {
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
	w := request(t, s, "PATCH", "/api/documents/doc/chat-sessions/"+session.ID, strings.NewReader(jsonText(map[string]string{"mode": "work", "workDirectory": dir})))
	if w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	received := make(chan HarnessRequest, 1)
	installHarness(t, "codex", func(ctx context.Context, req HarnessRequest, emit func(ProviderEvent) error) (GenerateResult, error) {
		received <- req
		return harnessReply(emit, "OK")
	})
	record := awaitRunTest(t, s, startSessionTest(t, s, session, "inspect this document"))
	if record.Status != "completed" {
		t.Fatal(record.Error)
	}
	req := <-received
	want, _ := resolveChatWorkDirectory(dir)
	if req.WorkDirectory != want || !strings.Contains(req.prompt(), "inspect this document") || !strings.Contains(req.prompt(), "serial transactions") {
		t.Fatal("missing workspace, question or passages")
	}
}

func TestHarnessParsers(t *testing.T) {
	for _, tc := range []struct {
		name  string
		parse func(*cliStream, []byte) error
		lines []string
		kind  ErrorKind
	}{
		{"agy", parseAgy, []string{`{"event":"step_update","step_update":{"step_type":"user_input","text_delta":"ignore"}}`, `{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"OK"}}`, `{"event":"result","result":{"status":"SUCCESS","response":"OK"}}`}, ""},
		{"dsh", parseDSH, []string{`{"type":"thinking","text":"thought"}`, `{"type":"text","text":"OK"}`, `{"type":"final","reason":{"kind":"completed"},"text":"OK"}`}, ""},
		{"codex", parseCodex, []string{`{"type":"item.completed","item":{"type":"agent_message","text":"OK","phase":"final_answer"}}`, `{"type":"turn.completed","usage":{"input_tokens":12,"output_tokens":1}}`}, ""},
		{"claude", parseClaude, []string{`{"type":"assistant","message":{"content":[{"type":"thinking","thinking":"thought"},{"type":"text","text":"OK"}]}}`, `{"type":"result","subtype":"success","is_error":false,"result":"OK"}`}, ""},
		{"claude-login", parseClaude, []string{`{"type":"assistant","error":"authentication_failed","message":{"content":[{"type":"text","text":"Not logged in"}]}}`}, ErrorAuthentication},
		{"claude-false-success", parseClaude, []string{`{"type":"result","subtype":"success","is_error":true}`}, ErrorUpstream},
		{"dsh-login", parseDSH, []string{`{"type":"final","reason":{"kind":"error","error":{"code":"MISSING_CREDENTIAL"}},"text":""}`}, ErrorAuthentication},
		{"codex-failure", parseCodex, []string{`{"type":"turn.failed"}`}, ErrorUpstream},
		{"agy-failure", parseAgy, []string{`{"event":"result","result":{"status":"ERROR"}}`}, ErrorUpstream},
		{"malformed", parseCodex, []string{"{"}, ErrorProtocol},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var text, reasoning strings.Builder
			s := &cliStream{emit: func(e ProviderEvent) error { text.WriteString(e.Text); reasoning.WriteString(e.Reasoning); return nil }}
			var err error
			for _, line := range tc.lines {
				err = tc.parse(s, []byte(line))
				if err != nil {
					break
				}
			}
			if tc.kind != "" {
				if err == nil || errorKind(err) != tc.kind || s.done || text.Len() != 0 {
					t.Fatal(err)
				}
				return
			}
			if err != nil || !s.done || text.String() != "OK" {
				t.Fatal(err, text.String())
			}
			if (tc.name == "dsh" || tc.name == "claude") && reasoning.String() != "thought" {
				t.Fatal(reasoning.String())
			}
		})
	}
}

func TestHarnessCancellationKillsTree(t *testing.T) {
	exe, _ := os.Executable()
	flag := "-test.run=^TestHarnessCancellationKillsTree$"
	switch os.Getenv("NEOREAD_TEST_TREE") {
	case "child":
		cmd := exec.Command(exe, flag)
		cmd.Env = append(os.Environ(), "NEOREAD_TEST_TREE=leaf")
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		fmt.Println(cmd.Process.Pid)
		_ = cmd.Wait()
		return
	case "leaf":
		time.Sleep(30 * time.Second)
		return
	}
	t.Setenv("NEOREAD_TEST_TREE", "child")
	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
	defer cancel()
	var pid int
	err := runCLI(ctx, HarnessStatus{Available: true, Binary: exe}, "", "", []string{flag}, func(line []byte) error {
		pid, _ = strconv.Atoi(string(line))
		cancel()
		return nil
	})
	if !errors.Is(err, context.Canceled) || pid == 0 {
		t.Fatal(pid, err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for processAlive(pid) && time.Now().Before(deadline) {
		time.Sleep(25 * time.Millisecond)
	}
	if processAlive(pid) {
		t.Fatalf("descendant %d survived cancellation", pid)
	}
}

func harnessImage(t *testing.T) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 560, 300))
	for y := range 300 {
		for x := range 560 {
			c := color.RGBA{255, 255, 255, 255}
			if (x-140)*(x-140)+(y-150)*(y-150) < 100*100 {
				c = color.RGBA{255, 0, 0, 255}
			}
			if x >= 320 && x < 520 && y >= 50 && y < 250 {
				c = color.RGBA{0, 0, 255, 255}
			}
			img.SetRGBA(x, y, c)
		}
	}
	var b bytes.Buffer
	if err := png.Encode(&b, img); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}
func TestHarnessImageDirectory(t *testing.T) {
	img := harnessImage(t)
	r := HarnessRequest{WorkDirectory: t.TempDir(), Input: AIInput{Images: [][]byte{img, img}, Prompt: "describe"}}
	args, cleanup, err := r.attachImageDirectory(nil)
	if err != nil {
		t.Fatal(err)
	}
	defer cleanup()
	if len(args) != 2 || args[0] != "--add-dir" || strings.HasPrefix(args[1], r.WorkDirectory) {
		t.Fatal(args)
	}
	for _, name := range []string{"1.png", "2.png"} {
		path := filepath.Join(args[1], name)
		data, err := os.ReadFile(path)
		if err != nil || !bytes.Equal(img, data) || !strings.Contains(r.prompt(), path) {
			t.Fatal(name, err)
		}
	}
	cleanup()
	if _, err := os.Stat(args[1]); !os.IsNotExist(err) {
		t.Fatal("attachment directory not removed")
	}
}

func TestHarnessLiveImage(t *testing.T) {
	if os.Getenv("NEOREAD_LIVE_HARNESSES") != "1" {
		t.Skip("requires local CLI accounts")
	}
	for _, h := range AllHarnesses() {
		t.Run(h.ID(), func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 90*time.Second)
			defer cancel()
			result, err := h.Stream(ctx, HarnessRequest{Input: AIInput{Image: harnessImage(t), Prompt: "What shapes and colors are on the left and right of the attached image? Reply in a single short English sentence."}}, nil)
			if err != nil {
				t.Fatal(err)
			}
			t.Log(result.Text)
			for _, word := range []string{"red", "circle", "left", "blue", "square", "right"} {
				if !strings.Contains(strings.ToLower(result.Text), word) {
					t.Fatalf("missing %s", word)
				}
			}
		})
	}
}
