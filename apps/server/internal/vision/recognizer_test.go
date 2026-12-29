package vision

import (
	"bytes"
	"context"
	"image/png"
	"log/slog"
	"testing"
	"time"
)

func TestFormulaRetryKeepsTrimmedCropAndUsesSecondResultForNumber(t *testing.T) {
	var calls, notifications, retries int
	r := FromInference(func(_ context.Context, prompt string, data []byte, ready func()) (string, error) {
		calls++
		ready()
		cfg, err := png.DecodeConfig(bytes.NewReader(data))
		if err != nil {
			t.Fatal(err)
		}
		switch {
		case calls == 1 && prompt == formulaTask && cfg.Width == 508 && cfg.Height == 85:
			return `\[\frac{x\]`, nil
		case calls == 2 && prompt == formulaTask && cfg.Width == 500 && cfg.Height == 77:
			return `\[x=2\]`, nil
		case calls == 3 && prompt == "OCR:" && cfg.Width < 150 && cfg.Height == 77:
			return "(7.1)", nil
		default:
			t.Fatalf("unexpected call %d: %s %dx%d", calls, prompt, cfg.Width, cfg.Height)
			return "", nil
		}
	})
	r.runtime = &paddleVL{log: func(level slog.Level, event string, attrs ...any) {
		if level != slog.LevelWarn || event != "paddle_vl.formula_retry" {
			t.Fatal(level, event)
		}
		retries++
	}}
	ctx := WithMetrics(t.Context(), &Metrics{DocumentID: "doc", BlockID: "b", Attempt: 1})
	got, err := r.RecognizeFormula(ctx, numberedFormula(t), "", true, func() { notifications++ })
	if err != nil || got != "$$\nx=2\n\\tag*{(7.1)}\n$$\n" || calls != 3 || notifications != 1 || retries != 1 {
		t.Fatal(got, err, calls, notifications, retries)
	}
}

func TestFormulaRetryBoundaries(t *testing.T) {
	crop := numberedFormula(t)
	for _, tc := range []struct {
		first, second string
		crop          []byte
		cancel        bool
		want          string
	}{
		{`\[x`, `\[x`, crop, false, "unbalanced_delimiter"},
		{`\[x`, "Here is x=2", crop, false, "prose_output"},
		{`\[x`, "", nil, false, "unbalanced_delimiter"},
		{`\[x`, "", crop, true, "local_inference"},
		{"Here is x=2", "", crop, false, "prose_output"},
		{"$$ $$", "", crop, false, "empty_formula"},
		{`\[\boxed{x=2\]`, "", crop, false, ""},
	} {
		ctx, cancel := context.WithCancel(t.Context())
		calls := 0
		r := FromInference(func(_ context.Context, _ string, _ []byte, _ func()) (string, error) {
			calls++
			if tc.cancel {
				cancel()
			}
			if calls == 1 {
				return tc.first, nil
			}
			if calls != 2 || tc.second == "" {
				t.Fatalf("unexpected retry for %+v", tc.first)
			}
			return tc.second, nil
		})
		_, err := r.RecognizeFormula(ctx, tc.crop, "", false, nil)
		cancel()
		if ErrorCode(err) != tc.want || tc.cancel && err != context.Canceled || (calls == 2) != (tc.second != "") {
			t.Errorf("%q => %v after %d calls", tc.first, err, calls)
		}
	}
}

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
		prompt  string
		number  bool
		limit   int
		timeout time.Duration
	}{
		{formulaTask, false, 4096, 60 * time.Second},
		{tableTask, false, 4096, 90 * time.Second},
		{"OCR:", false, 2048, 60 * time.Second},
		{"OCR:", true, 64, 10 * time.Second},
	} {
		if limit, timeout := budget(tc.prompt, tc.number); limit != tc.limit || timeout != tc.timeout {
			t.Fatal(tc, limit, timeout)
		}
	}
}
