package harness

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"neoread.local/server/internal/fault"

	"go.yaml.in/yaml/v3"
)

func TestHarnessParsers(t *testing.T) {
	for _, tc := range []struct {
		name  string
		parse func(*cliStream, []byte) error
		lines []string
		kind  fault.Kind
	}{
		{"agy", parseAgy, []string{`{"event":"step_update","step_update":{"step_type":"user_input","text_delta":"ignore"}}`, `{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"OK"}}`, `{"event":"result","result":{"status":"SUCCESS","response":"OK"}}`}, ""},
		{"dsh", new(dshParser).parse, []string{`{"type":"thinking","text":"thought"}`, `{"type":"text","text":"OK"}`, `{"type":"final","reason":{"kind":"completed"},"text":"OK"}`}, ""},
		{"codex", parseCodex, []string{`{"type":"item.completed","item":{"type":"agent_message","text":"OK","phase":"final_answer"}}`, `{"type":"turn.completed","usage":{"input_tokens":12,"output_tokens":1}}`}, ""},
		{"claude", parseClaude, []string{`{"type":"assistant","message":{"content":[{"type":"thinking","thinking":"thought"},{"type":"text","text":"OK"}]}}`, `{"type":"result","subtype":"success","is_error":false,"result":"OK"}`}, ""},
		{"claude-login", parseClaude, []string{`{"type":"assistant","error":"authentication_failed","message":{"content":[{"type":"text","text":"Not logged in"}]}}`}, fault.ErrorAuthentication},
		{"claude-false-success", parseClaude, []string{`{"type":"result","subtype":"success","is_error":true}`}, fault.ErrorUpstream},
		{"dsh-login", new(dshParser).parse, []string{`{"type":"final","reason":{"kind":"error","error":{"code":"MISSING_CREDENTIAL"}},"text":""}`}, fault.ErrorAuthentication},
		{"dsh-account", new(dshParser).parse, []string{`{"type":"final","reason":{"kind":"error","error":{"code":"ACCOUNT_SIGN_IN_REQUIRED"}},"text":""}`}, fault.ErrorAuthentication},
		{"codex-failure", parseCodex, []string{`{"type":"turn.failed"}`}, fault.ErrorUpstream},
		{"agy-failure", parseAgy, []string{`{"event":"result","result":{"status":"ERROR"}}`}, fault.ErrorUpstream},
		{"malformed", parseCodex, []string{"{"}, fault.ErrorProtocol},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var text, reasoning strings.Builder
			s := &cliStream{emit: func(e Event) error { text.WriteString(e.Text); reasoning.WriteString(e.Reasoning); return nil }}
			var err error
			for _, line := range tc.lines {
				err = tc.parse(s, []byte(line))
				if err != nil {
					break
				}
			}
			if tc.kind != "" {
				if err == nil || fault.KindOf(err) != tc.kind || s.done || text.Len() != 0 {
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
	err := runCLI(ctx, Status{Available: true, Binary: exe}, "", "", []string{flag}, func(line []byte) error {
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
	r := Request{WorkDirectory: t.TempDir(), Images: [][]byte{img, img}, Prompt: "describe"}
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
		if err != nil || !bytes.Equal(img, data) || !strings.Contains(r.FullPrompt(), path) {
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
	for kind, def := range Builtins() {
		files := Discover(kind)
		if len(files) == 0 {
			continue
		}
		h := def.Bind(Target{string(kind), def.Name, files[0]})
		t.Run(h.ID(), func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 90*time.Second)
			defer cancel()
			result, err := h.Stream(ctx, Request{Images: [][]byte{harnessImage(t)}, Prompt: "What shapes and colors are on the left and right of the attached image? Reply in a single short English sentence."}, nil)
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

func TestAgyCatalogFailureKeepsDefaultAndError(t *testing.T) {
	models, err := (agyHarness{}).Models(t.Context())
	if err == nil || len(models) != 1 || models[0].ID != "" || models[0].Name != "CLI 默认" {
		t.Fatal(models, err)
	}
}

func TestCodexCatalogFailureKeepsLocalConfiguration(t *testing.T) {
	home := t.TempDir()
	t.Setenv("USERPROFILE", home)
	t.Setenv("HOME", home)
	dir := filepath.Join(home, ".codex")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "config.toml"), []byte("model = \"local-model\""), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "models_cache.json"), []byte("{"), 0600); err != nil {
		t.Fatal(err)
	}
	models, err := (codexHarness{}).Models(t.Context())
	if err == nil || len(models) != 2 || models[1].ID != "local-model" {
		t.Fatal(models, err)
	}
}

func TestHarnessTextOnlyTools(t *testing.T) {
	for _, tc := range []struct {
		req      Request
		restrict bool
	}{
		{Request{}, true},
		{Request{SourceOnly: true}, true},
		{Request{Images: [][]byte{{1}}}, false},
		{Request{WorkDirectory: t.TempDir()}, false},
		{Request{Chat: true}, false},
	} {
		data, err := (dshProfile{}).overlay(tc.req, "windows")
		if err != nil {
			t.Fatal(err)
		}
		type entry struct {
			ID     string
			Config struct{ Allow []string }
		}
		var entries []entry
		if err := yaml.Unmarshal(data, &entries); err != nil {
			t.Fatal(err)
		}
		i := slices.IndexFunc(entries, func(e entry) bool { return e.ID == "tool-registry-native" })
		if (i >= 0) != tc.restrict || i >= 0 && (entries[i].Config.Allow == nil || len(entries[i].Config.Allow) != 0) {
			t.Fatal(string(data))
		}
		claude, codex := claudeArgs(tc.req), codexArgs(tc.req)
		for _, check := range []struct{ args, flags []string }{
			{claude, []string{"--tools", "", "--strict-mcp-config"}},
			{codex, []string{"--web-search", "disabled", "--no-subagents"}},
		} {
			start := slices.Index(check.args, check.flags[0])
			if (start >= 0) != tc.restrict || start >= 0 && !slices.Equal(check.args[start:], check.flags) {
				t.Fatal(check.args)
			}
		}
	}
}

func TestHarnessDSHDesktopProfile(t *testing.T) {
	home := t.TempDir()
	t.Setenv("DSH_HOME", home)
	path := filepath.Join(home, "profiles", "desktop", "cordis.patch.yml")
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	h := dshHarness{}
	for _, empty := range []bool{false, true} {
		if empty {
			if err := os.WriteFile(path, nil, 0600); err != nil {
				t.Fatal(err)
			}
		}
		models, err := h.Models(t.Context())
		if err != nil || len(models) == 0 || models[0].ID != "deepseek-account/deepseek-flash" {
			t.Fatalf("empty profile: %+v %v", models, err)
		}
	}
	const desktop = `- id: agent-default-model
  config: {provider: local-llm, model: org/Qwen4-FP8, reasoningEffort: low}
- id: ui-chat
  config: {unrelated: true}
- id: llm-pi-ai
  config:
    providers:
      local-llm:
        baseUrl: http://localhost:9090
        models:
          - id: org/Qwen4-FP8
            name: 本机模型
            reasoningEfforts: {off: null, low: low, xhigh: high}
          - id: second
`
	if err := os.WriteFile(path, []byte(desktop), 0600); err != nil {
		t.Fatal(err)
	}
	models, err := h.Models(t.Context())
	if err != nil || len(models) != 4 || models[0].ID != "local-llm/org/Qwen4-FP8" || models[0].Name != "本机模型" || strings.Join(models[0].SupportedEfforts, ",") != "off,low,xhigh" || models[3].ID != "local-llm/second" {
		t.Fatalf("%+v %v", models, err)
	}
	p, err := readDSHProfile()
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		os, platform string
		request      Request
		want         dshModel
	}{
		{"windows", "win32", Request{}, dshModel{"local-llm", "org/Qwen4-FP8", "low"}},
		{"windows", "win32", Request{Model: models[0].ID, Effort: "off"}, dshModel{"local-llm", "org/Qwen4-FP8", "off"}},
		{"linux", "linux", Request{Model: "deepseek-account/deepseek-flash"}, dshModel{"deepseek-account", "deepseek-flash", ""}},
	} {
		data, err := p.overlay(tc.request, tc.os)
		if err != nil || bytes.HasPrefix(data, []byte{0xef, 0xbb, 0xbf}) || !bytes.Contains(data, []byte("http://localhost:9090")) {
			t.Fatalf("invalid overlay: %v", err)
		}
		var entries []struct {
			ID       string
			Disabled *bool
			Config   yaml.Node
		}
		if err := yaml.Unmarshal(data, &entries); err != nil || len(entries) != 6 {
			t.Fatalf("entries: %v", err)
		}
		for i, id := range []string{"authorization", "credentials", "deepseek-account"} {
			if e := entries[i]; e.ID != id || e.Disabled == nil || *e.Disabled {
				t.Fatalf("missing enabled %s", id)
			}
		}
		var config map[string]string
		var model dshModel
		if entries[2].Config.Decode(&config) != nil || config["desktopPlatform"] != tc.platform || entries[3].ID != "llm-pi-ai" || entries[4].ID != "agent-default-model" || entries[4].Config.Decode(&model) != nil || model != tc.want {
			t.Fatalf("incorrect overlay for %s: %+v", tc.os, model)
		}
	}
	if _, err := p.overlay(Request{Model: "missing-provider"}, "windows"); err == nil {
		t.Fatal("unqualified model accepted")
	}
	if after, err := os.ReadFile(path); err != nil || string(after) != desktop {
		t.Fatal("desktop configuration changed")
	}
}
