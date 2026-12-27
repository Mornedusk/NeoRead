package harness

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"neoread.local/server/internal/fault"
)

func TestCLIErrorDetails(t *testing.T) {
	for _, tc := range []struct {
		parse       func(*cliStream, []byte) error
		event, want string
	}{
		{parseAgy, `{"event":"result","result":{"status":"ERROR","error":{"code":503,"message":"model offline"}}}`, "model offline"},
		{parseAgy, `{"event":"error","error":"no capacity"}`, "no capacity"},
		{parseAgy, `{"event":"result","result":{"status":"ERROR","response":"rejected"}}`, "rejected"},
		{parseDSH, `{"type":"final","reason":{"kind":"error","error":{"code":"NEW","message":"slow down"}}}`, "NEW: slow down"},
		{parseDSH, `{"type":"error","error":{"message":"unavailable"}}`, "unavailable"},
		{parseDSH, `{"type":"error","code":429,"message":"try later"}`, "429: try later"},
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
		if os.Getenv("NEOREAD_TOKEN") != "" {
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
		}
		os.Exit(7)
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	name := strings.TrimSuffix(filepath.Base(exe), filepath.Ext(exe))
	t.Setenv("NEOREAD_TOKEN", "private")
	for mode, tc := range map[string]struct {
		kind fault.Kind
		want string
	}{
		"stderr":       {fault.ErrorUpstream, ": stderr detail"},
		"empty":        {fault.ErrorUpstream, ": late detail"},
		"json":         {fault.ErrorUpstream, ": native detail"},
		"stdout-plain": {fault.ErrorProtocol, ": Please run login first"},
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
}
