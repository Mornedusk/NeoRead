package vision

import (
	"context"
	"testing"
)

func TestRecognizeScan(t *testing.T) {
	for _, raw := range []string{"  正文  ", "~~~text\n正文\n~~~", "   "} {
		r := FromInference(func(_ context.Context, prompt string, _ []byte, _ func()) (string, error) {
			if prompt != "OCR:" {
				t.Fatal(prompt)
			}
			return raw, nil
		})
		text, err := r.RecognizeText(t.Context(), nil, nil)
		if raw == "   " {
			if err == nil {
				t.Fatal("empty OCR accepted")
			}
		} else if text != "正文" || err != nil {
			t.Fatal(text, err)
		}
	}
}

func TestTaskBudgets(t *testing.T) {
	for _, tc := range []struct {
		prompt string
		number bool
		limit  int
	}{{formulaTask, false, 1024}, {tableTask, false, 4096}, {"OCR:", false, 2048}, {"OCR:", true, 64}} {
		if limit, timeout := budget(tc.prompt, tc.number); limit != tc.limit || timeout <= 0 {
			t.Fatal(tc, limit, timeout)
		}
	}
}
