package harness

import (
	"os"
	"path/filepath"
	"testing"
)

func TestBatchLaunchLiteralPath(t *testing.T) {
	for _, ext := range []string{".cmd", ".bat"} {
		dir := filepath.Join(t.TempDir(), "助手 (v1) & 空格 ! %PATH% ^")
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
		path := filepath.Join(dir, "run (1) & 2"+ext)
		if err := os.WriteFile(path, []byte("@echo off\r\necho %1\r\necho %2\r\n"), 0600); err != nil {
			t.Fatal(err)
		}
		file, err := Inspect(path)
		if err != nil {
			t.Fatal(err)
		}
		var lines []string
		err = runCLI(t.Context(), Target{File: file}.Detect(t.Context()), "", "", []string{"--model", "one & two (alpha) ! %PATH%"}, func(b []byte) error { lines = append(lines, string(b)); return nil })
		if err != nil || len(lines) != 2 || lines[0] != `"--model"` || lines[1] != `"one & two (alpha) ! %PATH%"` {
			t.Fatal(err, lines)
		}
	}
}
