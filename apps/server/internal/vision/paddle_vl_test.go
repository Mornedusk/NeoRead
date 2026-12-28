package vision

import (
	"context"
	"neoread.local/server/internal/vision/internal/llama"
	"os/exec"
	"path/filepath"
	"sync"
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

func TestUnconfirmedExitBlocksReplacement(t *testing.T) {
	r := New(func() (Weights, error) { t.Fatal("started second instance"); return Weights{}, nil }, nil)
	p := r.runtime
	cmd := exec.Command("go", "version")
	if err := cmd.Run(); err != nil {
		t.Fatal(err)
	}
	// Delay publication of the wait result even though the OS process exited.
	p.cmd = cmd
	p.exited = make(chan struct{})
	p.client = llama.New(0, "", nil)
	killed := 0
	p.killGroup = sync.OnceFunc(func() { killed++ })
	p.stopWithin(0)
	if killed != 1 || p.cmd != cmd || !p.stopping || p.client == nil {
		t.Fatal("lost ownership before Wait")
	}
	if _, err := r.RecognizeText(t.Context(), nil, nil); ErrorCode(err) != "engine_stopping" {
		t.Fatal(err)
	}
	close(p.exited)
	r.Close()
	if killed != 1 || p.cmd != nil || p.client != nil || p.stopping {
		t.Fatal("did not reap process exactly once")
	}
}
