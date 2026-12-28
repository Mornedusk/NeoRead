package llama

import (
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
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
		if string(encoded) != `{"max_tokens":1024,"messages":[{"content":[{"image_url":{"url":"data:image/png;base64,AQID"},"type":"image_url"},{"text":"Formula Recognition:","type":"text"}],"role":"user"}],"model":"PaddleOCR-VL-1.8-0.9B","stream":true,"stream_options":{"include_usage":true},"temperature":0}` {
			t.Error(body)
		}
		_, _ = w.Write([]byte(`data: {"choices":[{"delta":{"content":"x"},"finish_reason":"` + finish + `"}]}` + "\n\n"))
	}))
	defer server.Close()
	p := New(server.Listener.Addr().(*net.TCPAddr).Port, 1, "local", func(slog.Level, string, ...any) {})
	defer p.Close()
	call := func() (string, error) {
		return p.Complete(t.Context(), "Formula Recognition:", []byte{1, 2, 3}, &Stats{MaxTokens: 1024})
	}
	if got, err := call(); err != nil || got != "x" {
		t.Fatal(got, err)
	}
	finish = "length"
	if _, err := call(); err == nil || err.(*Failure).Code != "truncated" {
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
	p := New(source.Listener.Addr().(*net.TCPAddr).Port, 1, "local", func(slog.Level, string, ...any) {})
	defer p.Close()
	if p.Ready(t.Context()) {
		t.Fatal("redirect counted as healthy")
	}
	if _, err := p.Complete(t.Context(), "OCR:", []byte("private"), &Stats{MaxTokens: 64}); err == nil {
		t.Fatal("accepted redirect")
	}
}

func TestStreamBoundaries(t *testing.T) {
	for code, input := range map[string]string{
		"invalid_choices":    "data: {}",
		"invalid_json":       "data: {",
		"response_too_large": strings.Repeat("x", 2<<20+1),
		"unexpected_finish":  `data: {"choices":[{"finish_reason":"private"}]}`,
		"empty":              `data: {"choices":[{"finish_reason":"stop"}]}`,
		"repetition":         `data: {"choices":[{"delta":{"content":"` + strings.Repeat("abcdefghijk", 64) + `"}}]}`,
		"transport":          "data: {\"choices\":[{\"delta\":{}}]}",
	} {
		_, err := decode(t.Context(), strings.NewReader(input+"\n"), &Stats{}, OCRPrompt)
		var failure *Failure
		if !errors.As(err, &failure) || failure.Code != code {
			t.Errorf("%s: %v", code, err)
		}
	}
	matrix := strings.Repeat(`0&0&1\\`, 200)
	data, _ := json.Marshal(matrix)
	stream := `data: {"choices":[{"delta":{"content":` + string(data) + `}}]}` + "\n" + `data: {"choices":[{"finish_reason":"stop"}]}` + "\n" + `data: {"choices":[],"usage":{"prompt_tokens":42,"completion_tokens":700}}` + "\ndata: [DONE]\n"
	stats := &Stats{}
	if got, err := decode(t.Context(), strings.NewReader(stream+"\n"), stats, FormulaPrompt); err != nil || got != matrix || stats.PromptTokens != 42 || stats.CompletionTokens != 700 {
		t.Fatal(err, stats)
	}
}

func TestRepetitionClosesRequest(t *testing.T) {
	released := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		_, _ = io.WriteString(w, `data: {"choices":[{"delta":{"content":"`+strings.Repeat("loop", 160)+`"}}]}`+"\n\n")
		w.(http.Flusher).Flush()
		<-r.Context().Done()
		close(released)
	}))
	defer server.Close()
	p := New(server.Listener.Addr().(*net.TCPAddr).Port, 1, "local", nil)
	defer p.Close()
	p.client.Timeout = 3 * time.Second
	_, err := p.Complete(t.Context(), "OCR:", nil, &Stats{MaxTokens: 2048})
	if f, ok := errors.AsType[*Failure](err); !ok || f.Code != "repetition" {
		t.Fatal(err)
	}
	select {
	case <-released:
	case <-time.After(time.Second):
		t.Fatal("stream remained open")
	}
}

func TestTableStructureIsNotAContentLoop(t *testing.T) {
	for _, row := range []string{"<ecel><fcel>0<nl>", "| 0 | 0 |\n", "<tr><td>0</td></tr>"} {
		if repeating(TablePrompt, strings.Repeat(row, 200)) {
			t.Fatal(row)
		}
	}
}

func TestStreamProgressAndReadErrors(t *testing.T) {
	if repeating(TablePrompt, strings.Repeat("<th></th>", 60)) {
		t.Fatal("valid header cells")
	}
	for _, task := range []string{TablePrompt, FormulaPrompt, OCRPrompt} {
		if !repeating(task, strings.Repeat("never advances\n", 80)) {
			t.Fatal("missed newline loop", task)
		}
	}
	for _, tc := range []struct {
		input string
		retry bool
		code  string
	}{
		{"data: {\"choices\":[", true, "transport"},
		{"data: {\n", false, "invalid_json"},
	} {
		_, err := decode(t.Context(), strings.NewReader(tc.input), &Stats{}, OCRPrompt)
		if f, ok := errors.AsType[*Failure](err); !ok || f.Retry != tc.retry || f.Code != tc.code {
			t.Fatal(err)
		}
	}
}
func TestRetryHTTPStatus(t *testing.T) {
	for _, status := range []int{400, 408, 429, 500, 501, 502, 503, 504} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(status) }))
		p := New(srv.Listener.Addr().(*net.TCPAddr).Port, 1, "local", nil)
		_, err := p.Complete(t.Context(), OCRPrompt, nil, &Stats{MaxTokens: 64})
		p.Close()
		srv.Close()
		if f, ok := errors.AsType[*Failure](err); !ok || f.Retry != (status >= 502 && status <= 504) {
			t.Fatal(status, err)
		}
	}
}

func TestStreamedTableHeadersAndLoop(t *testing.T) {
	for _, tc := range []struct {
		unit  string
		count int
		loop  bool
	}{{"<th></th>", 60, false}, {"row without cells\n", 50, true}, {"</td>", 150, true}} {
		var input strings.Builder
		data, _ := json.Marshal(tc.unit)
		for range tc.count {
			input.WriteString(`data: {"choices":[{"delta":{"content":` + string(data) + `}}]}` + "\n\n")
		}
		input.WriteString(`data: {"choices":[{"finish_reason":"stop"}]}` + "\n\n")
		got, err := decode(t.Context(), strings.NewReader(input.String()), &Stats{}, TablePrompt)
		if tc.loop {
			if f, ok := errors.AsType[*Failure](err); !ok || f.Code != "repetition" {
				t.Fatal(tc.unit, err)
			}
		} else if err != nil || got != strings.Repeat(tc.unit, tc.count) {
			t.Fatal(tc.unit, err)
		}
	}
}

func TestEmptyRowsDoNotAdvanceGeneration(t *testing.T) {
	for _, tc := range []struct{ prompt, unit string }{
		{FormulaPrompt, "\\\\\n"}, {FormulaPrompt, " & & \\\\ \n"},
		{TablePrompt, "<tr><td></td></tr>"}, {TablePrompt, "<ecel><ecel><nl>"}, {TablePrompt, "| | |\n"},
	} {
		if !repeating(tc.prompt, strings.Repeat(tc.unit, 200)) {
			t.Errorf("accepted empty rows %q", tc.unit)
		}
	}
	if repeating(FormulaPrompt, strings.Repeat("0&0&1\\\\\n", 200)) {
		t.Fatal("rejected populated matrix")
	}
}

func TestFormattedHeaderCellsStayInOneLogicalRow(t *testing.T) {
	row := "<tr>\n"
	for range 60 {
		row += "<th></th>\n"
		if repeating(TablePrompt, row) {
			t.Fatal("layout whitespace ended an HTML row")
		}
	}
	if !repeating(TablePrompt, strings.Repeat("<tr>\n<th></th>\n</tr>\n", 60)) {
		t.Fatal("missed empty logical rows")
	}
}
