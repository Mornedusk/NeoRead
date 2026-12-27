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
