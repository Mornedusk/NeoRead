package vision

import (
	"context"
	"path/filepath"
	"testing"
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
