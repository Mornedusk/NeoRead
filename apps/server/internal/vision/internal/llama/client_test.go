package llama

import (
	"encoding/json"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestPaddleVLProtocol(t *testing.T) {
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
	p := New(server.Listener.Addr().(*net.TCPAddr).Port, "local", func(slog.Level, string, ...any) {})
	defer p.Close()
	call := func() (string, error) { return p.Complete(t.Context(), "Formula Recognition:", []byte{1, 2, 3}) }
	if got, err := call(); err != nil || got != "x" {
		t.Fatal(got, err)
	}
	finish = "length"
	if _, err := call(); err == nil {
		t.Fatal("accepted truncated response")
	}
}

func TestRefuseInferenceRedirect(t *testing.T) {
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Error("redirect leaked inference request")
	}))
	defer target.Close()
	source := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, target.URL, http.StatusTemporaryRedirect)
	}))
	defer source.Close()
	p := New(source.Listener.Addr().(*net.TCPAddr).Port, "local", func(slog.Level, string, ...any) {})
	defer p.Close()
	if p.Ready(t.Context()) {
		t.Fatal("redirect counted as healthy")
	}
	if _, err := p.Complete(t.Context(), "OCR:", []byte("private")); err == nil {
		t.Fatal("accepted redirect")
	}
}
