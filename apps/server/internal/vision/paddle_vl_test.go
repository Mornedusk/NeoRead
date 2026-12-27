package vision

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
)

func TestPaddleVLProtocol(t *testing.T) {
	r := New(nil, nil)
	defer r.Close()
	p := r.runtime
	p.token = "local"
	finish := "stop"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" || r.URL.Path != "/v1/chat/completions" || r.Header.Get("Authorization") != "Bearer local" {
			t.Error("unexpected OCR endpoint or key")
		}
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error(err)
		}
		encoded, _ := json.Marshal(body)
		if string(encoded) != `{"messages":[{"content":[{"image_url":{"url":"data:image/png;base64,AQID"},"type":"image_url"},{"text":"Formula Recognition:","type":"text"}],"role":"user"}],"model":"PaddleOCR-VL-1.8-0.9B","temperature":0}` {
			t.Error(body)
		}
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"x"},"finish_reason":"` + finish + `"}]}`))
	}))
	defer server.Close()
	p.url = server.URL
	call := func() (string, error) { return p.complete(t.Context(), "Formula Recognition:", []byte{1, 2, 3}) }
	if got, err := call(); err != nil || got != "x" {
		t.Fatal(got, err)
	}
	finish = "length"
	if _, err := call(); err == nil {
		t.Fatal("accepted truncated response")
	}
}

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
