package neoread

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestPaddleVLProtocol(t *testing.T) {
	p := newPaddleVL(&Server{})
	defer p.close()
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
		if jsonText(body) != `{"messages":[{"content":[{"image_url":{"url":"data:image/png;base64,AQID"},"type":"image_url"},{"text":"Formula Recognition:","type":"text"}],"role":"user"}],"model":"PaddleOCR-VL-1.8-0.9B","temperature":0}` {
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
	s := NewServer(nil, "", "")
	if s.paddle.cmd != nil {
		t.Fatal("started without recognition request")
	}
	s.Close()
	if _, err := s.recognize(t.Context(), "", nil, nil); err != context.Canceled {
		t.Fatal(err)
	}
}

// Run explicitly with NEOREAD_PADDLE_VL pointing at the prepared runtime.
func TestPaddleVLGPU(t *testing.T) {
	if os.Getenv("NEOREAD_PADDLE_VL") == "" {
		t.Skip("requires the Vulkan runtime and BF16 weights")
	}
	s := NewServer(nil, "", "")
	defer s.Close()
	for _, tc := range []struct{ file, label string }{
		{filepath.Join("example-paper", "analysis", "assets", "p4-b6.png"), "display_formula"},
		{os.Getenv("NEOREAD_NUMBERED_FORMULA"), "display_formula"},
		{os.Getenv("NEOREAD_SCAN_CROP"), "text"},
		{filepath.Join("example-paper", "analysis", "assets", "p6-b1.png"), "table"},
	} {
		if tc.file == "" {
			continue
		}
		data, err := os.ReadFile(tc.file)
		if err != nil {
			t.Fatal(err)
		}
		start := time.Now()
		var ready time.Time
		got, err := s.recognizeCrop(t.Context(), PDFBlock{Label: tc.label, Image: tc.file, OCR: tc.label == "text"}, data, func() { ready = time.Now() })
		if err != nil {
			t.Fatal(err)
		}
		if tc.file == os.Getenv("NEOREAD_NUMBERED_FORMULA") && (strings.Count(got, `\tag`) != 1 || !strings.Contains(got, `\tag*{(1)}`)) {
			t.Error("missing or duplicate equation (1)")
		}
		t.Logf("%s startup=%dms inference=%dms pid=%d\n%s", filepath.Base(tc.file), ready.Sub(start).Milliseconds(), time.Since(ready).Milliseconds(), s.paddle.cmd.Process.Pid, got)
	}
	s.Close()
	if s.paddle.cmd != nil {
		t.Error("server close left llama-server running")
	}
}
