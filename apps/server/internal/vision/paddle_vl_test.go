package vision

import (
	"context"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

func TestPaddleVLClose(t *testing.T) {
	s := New(nil, nil)
	if s.runtime.cmd != nil {
		t.Fatal("started without recognition request")
	}
	s.Close()
	if _, err := s.RecognizeText(t.Context(), nil, nil); err != context.Canceled {
		t.Fatal(err)
	}
}

func TestPaddleCommand(t *testing.T) {
	dir := t.TempDir()
	weights := Weights{t.TempDir(), "model.gguf", "projection.gguf"}
	cmd := paddleCommand(dir, weights, "1234", "key")
	if cmd.Dir != dir || cmd.Path != filepath.Join(dir, "llama-server.exe") || cmd.Args[2] != filepath.Join(weights.Directory, weights.Model) || cmd.Args[4] != filepath.Join(weights.Directory, weights.Projection) {
		t.Fatal(cmd)
	}
}

func TestSingleSlotAfterAbortedStream(t *testing.T) {
	dir := t.TempDir()
	build := exec.CommandContext(t.Context(), "go", "build", "-o", filepath.Join(dir, "llama-server.exe"), "./testdata/slot.go")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatal(err, string(out))
	}
	t.Setenv("NEOREAD_PADDLE_VL", dir)
	r := New(func() (Weights, error) { return Weights{dir, "fake", "fake"}, nil }, nil)
	defer r.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if _, err := r.RecognizeText(ctx, nil, nil); ErrorCode(err) != "repetition" {
		t.Fatal(err)
	}
	if got, err := r.RecognizeFormula(ctx, nil, "", false, nil); err != nil || got != "$$\nx=1\n$$\n" {
		t.Fatal(got, err)
	}
}
