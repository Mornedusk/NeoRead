package harness

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"neoread.local/server/internal/fault"
)

func TestCLITerminalText(t *testing.T) {
	preview := strings.Repeat("段落\n", 1170) + "OK"
	if len(preview) != 8192 {
		t.Fatal(len(preview))
	}
	const suffix = "继续\n"
	for _, tc := range []struct {
		name  string
		parse func(*cliStream, []byte) error
		lines []string
		want  []string
	}{
		{"dsh", new(dshParser).parse, []string{
			`{"type":"status","phase":"step_start"}`,
			`{"type":"text","text":"checking"}`,
			`{"type":"tool_call","tool":"read"}`,
			`{"type":"status","phase":"step_end"}`,
			`{"type":"status","phase":"step_start"}`,
			`{"type":"text","truncated":true,"text":` + jsonText(preview) + `}`,
			`{"type":"text","text":"later block"}`,
			`{"type":"status","phase":"step_end"}`,
			`{"type":"final","reason":{"kind":"completed"},"text":` + jsonText(preview+suffix+"later block") + `}`,
		}, []string{preview, suffix + "later block"}},
		{"agy", parseAgy, []string{
			`{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"A"}}`,
			`{"event":"result","result":{"status":"SUCCESS","response":"AB"}}`,
		}, []string{"A", "B"}},
		{"claude", parseClaude, []string{
			`{"type":"assistant","message":{"content":[{"type":"text","text":"A"},{"type":"text","text":"B"}]}}`,
			`{"type":"assistant","message":{"content":[{"type":"text","text":"C"}]}}`,
			`{"type":"result","subtype":"success","result":"ABCD"}`,
		}, []string{"A", "B", "C", "D"}},
		{"claude result only", parseClaude, []string{`{"type":"result","subtype":"success","result":"answer"}`}, []string{"answer"}},
		{"claude trimmed result", parseClaude, []string{
			`{"type":"assistant","message":{"content":[{"type":"text","text":"hello\n"}]}}`,
			`{"type":"result","subtype":"success","result":"hello"}`,
		}, []string{"hello\n"}},
		{"codex", parseCodex, []string{
			`{"type":"item.completed","item":{"type":"agent_message","text":"A"}}`,
			`{"type":"item.completed","item":{"type":"agent_message","text":"B"}}`,
			`{"type":"turn.completed"}`,
		}, []string{"A", "B"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var got []string
			s := &cliStream{emit: func(e Event) error {
				if e.Text != "" {
					got = append(got, e.Text)
				}
				return nil
			}}
			for _, line := range tc.lines {
				if err := tc.parse(s, []byte(line)); err != nil {
					t.Fatal(err)
				}
			}
			if !s.done || !slices.Equal(got, tc.want) || s.text.String() != strings.Join(got, "") {
				t.Fatalf("done=%t, chunks=%d, bytes=%d", s.done, len(got), s.text.Len())
			}
		})
	}
}

func TestCLIFinishRejectsConflictAndFailedSuffix(t *testing.T) {
	for _, final := range []string{"other", "par", " partial answer", strings.Repeat("partial", cliTextLimit/7+1)} {
		s := &cliStream{}
		if err := s.send(Event{Text: "partial"}); err != nil {
			t.Fatal(err)
		}
		if err := s.finish(final); err == nil || fault.KindOf(err) != fault.ErrorProtocol || s.done || s.text.String() != "partial" {
			t.Fatal(err)
		}
	}
	failure := errors.New("consumer stopped")
	s := &cliStream{emit: func(Event) error { return failure }}
	if err := s.finish("answer"); err != failure || s.done {
		t.Fatal(err)
	}
}

func TestDSHStepUsage(t *testing.T) {
	var snapshots []*TokenCounts
	s := &cliStream{emit: func(e Event) error {
		for _, m := range e.Metrics {
			snapshots = append(snapshots, m.Tokens)
		}
		return nil
	}}
	p := new(dshParser)
	for _, line := range []string{
		`{"type":"status","phase":"step_end","usage":{"inputTokens":989,"outputTokens":39,"cacheReadTokens":5248,"cacheWriteTokens":0,"totalTokens":6276}}`,
		`{"type":"status","phase":"step_end","usage":{"inputTokens":207,"outputTokens":3,"cacheReadTokens":6144,"cacheWriteTokens":5,"reasoningTokens":2}}`,
		`{"type":"status","phase":"step_end","usage":{"inputTokens":-1,"outputTokens":1}}`,
		`{"type":"status","phase":"step_end"}`,
	} {
		if err := p.parse(s, []byte(line)); err != nil {
			t.Fatal(err)
		}
	}
	if len(snapshots) != 2 {
		t.Fatal(len(snapshots))
	}
	first, last := snapshots[0], snapshots[1]
	if first.InputTokens != 6237 || first.TotalTokens != 6276 || *first.CachedInputTokens != 5248 || *first.CacheWriteInputTokens != 0 || first.ReasoningOutputTokens != nil {
		t.Fatal(first)
	}
	if last.InputTokens != 12593 || last.OutputTokens != 42 || last.TotalTokens != 12635 || *last.CachedInputTokens != 11392 || *last.CacheWriteInputTokens != 5 || *last.ReasoningOutputTokens != 2 {
		t.Fatal(last)
	}
}

func TestCLIErrorDetails(t *testing.T) {
	for _, tc := range []struct {
		parse       func(*cliStream, []byte) error
		event, want string
	}{
		{parseAgy, `{"event":"result","result":{"status":"ERROR","error":{"code":503,"message":"model offline"}}}`, "model offline"},
		{parseAgy, `{"event":"error","error":"no capacity"}`, "no capacity"},
		{parseAgy, `{"event":"result","result":{"status":"ERROR","response":"rejected"}}`, "rejected"},
		{new(dshParser).parse, `{"type":"final","reason":{"kind":"error","error":{"code":"NEW","message":"slow down"}}}`, "NEW: slow down"},
		{new(dshParser).parse, `{"type":"error","error":{"message":"unavailable"}}`, "unavailable"},
		{new(dshParser).parse, `{"type":"error","code":429,"message":"try later"}`, "429: try later"},
		{parseCodex, `{"type":"error","message":"network down"}`, "network down"},
		{parseCodex, `{"type":"turn.failed","error":{"message":"out of quota"}}`, "out of quota"},
		{parseClaude, `{"type":"assistant","error":"authentication_failed","message":{"content":[{"type":"text","text":"Sign in again"}]}}`, "Sign in again"},
		{parseClaude, `{"type":"result","is_error":true,"result":"bad model"}`, "bad model"},
		{parseClaude, `{"type":"result","subtype":"error","message":"no connection"}`, "no connection"},
	} {
		s := &cliStream{}
		if err := tc.parse(s, []byte(tc.event)); err == nil || err.Error() != tc.want || s.text.Len() != 0 || s.done {
			t.Errorf("%s: got %v, want %q", tc.event, err, tc.want)
		}
	}
}

func TestFormatCLIError(t *testing.T) {
	if got := formatCLIError("test", "\x1b[31m  bad\x1b[0m\a\r\n \n  request  ", 3); got != "test: bad\nrequest" {
		t.Fatal(got)
	}
	if got := formatCLIError("test", strings.Repeat("错", 401), 1); got != "test: "+strings.Repeat("错", 399)+"…" {
		t.Fatal(got)
	}
}

func TestRunCLIError(t *testing.T) {
	const key = "NEOREAD_TEST_CLI_FAILURE"
	if mode := os.Getenv(key); mode != "" {
		if os.Getenv("NEOREAD_TOKEN") != "" || os.Getenv("NEOREAD_ENGINE_DIR") != "" {
			os.Exit(99)
		}
		switch mode {
		case "stderr":
			fmt.Fprint(os.Stderr, strings.Repeat("x", 1<<20), strings.Repeat(" ", stderrLimit), "\x1b[31mstderr detail\x1b[0m")
		case "empty":
			fmt.Println(`{"type":"turn.failed"}`)
			fmt.Fprintln(os.Stderr, "late detail")
		case "json":
			fmt.Println(`{"type":"error","message":"native detail"}`)
			fmt.Fprintln(os.Stderr, "secondary")
		case "stdout-plain":
			fmt.Println("Please run login first")
		case "startup":
			fmt.Println("startup failed")
			fmt.Fprintln(os.Stderr, "please sign in")
		case "conflict", "schema":
			fmt.Fprintln(os.Stderr, "[llm-deepseek-account] model listing loaded 2 model(s), skipped 0 row(s)")
			fmt.Println(`{"type":"text","text":"partial"}`)
			if mode == "conflict" {
				fmt.Println(`{"type":"final","reason":{"kind":"completed"},"text":"different"}`)
			} else {
				fmt.Println(`{"type":"text","text":42}`)
			}
			os.Exit(0)
		}
		os.Exit(7)
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	name := strings.TrimSuffix(filepath.Base(exe), filepath.Ext(exe))
	t.Setenv("NEOREAD_TOKEN", "private")
	t.Setenv("NEOREAD_ENGINE_DIR", "private")
	for mode, tc := range map[string]struct {
		kind fault.Kind
		want string
	}{
		"stderr":       {fault.ErrorUpstream, ": stderr detail"},
		"empty":        {fault.ErrorUpstream, ": late detail"},
		"json":         {fault.ErrorUpstream, ": native detail"},
		"stdout-plain": {fault.ErrorProtocol, ": Please run login first"},
		"startup":      {fault.ErrorProtocol, ": please sign in"},
		"silent":       {fault.ErrorUpstream, " 异常退出（exit 7）"},
	} {
		t.Run(mode, func(t *testing.T) {
			t.Setenv(key, mode)
			err := runCLI(t.Context(), Status{Available: true, Binary: exe}, "", "", []string{"-test.run=^TestRunCLIError$"}, func(line []byte) error { return parseCodex(&cliStream{}, line) })
			if err == nil || fault.KindOf(err) != tc.kind || err.Error() != name+tc.want {
				t.Fatalf("got %v, want %q (%s)", err, name+tc.want, tc.kind)
			}
		})
	}
	for mode, want := range map[string]string{
		"conflict": "助手最终回答与流式内容不一致",
		"schema":   "助手 JSON 事件字段格式无效",
	} {
		t.Run(mode, func(t *testing.T) {
			t.Setenv(key, mode)
			s := &cliStream{}
			parser := new(dshParser)
			err := runCLI(t.Context(), Status{Available: true, Binary: exe}, "", "", []string{"-test.run=^TestRunCLIError$"}, func(line []byte) error { return parser.parse(s, line) })
			if err == nil || fault.KindOf(err) != fault.ErrorProtocol || err.Error() != want {
				t.Fatalf("got %v, want %q", err, want)
			}
		})
	}
}
