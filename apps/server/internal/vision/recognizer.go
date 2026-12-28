package vision

import (
	"context"
	"log/slog"
	"strings"
)

// Recognizer normalizes image-first responses from a local inference backend.
type Recognizer struct {
	runtime *paddleVL
	infer   func(context.Context, string, []byte, func()) (string, error)
}

// FromInference applies the same decoding rules to an externally managed backend.
func FromInference(infer func(context.Context, string, []byte, func()) (string, error)) *Recognizer {
	return &Recognizer{infer: infer}
}

func (r *Recognizer) RecognizeText(ctx context.Context, crop []byte, ready func()) (string, error) {
	raw, err := r.infer(ctx, "OCR:", crop, ready)
	text := unfenceOCR(raw)
	if err == nil && text == "" {
		err = &Failure{Code: "empty", Message: "未返回完整的扫描文字"}
	}
	return text, err
}

func (r *Recognizer) RecognizeTable(ctx context.Context, crop []byte, ready func()) (string, error) {
	raw, err := r.infer(ctx, tableTask, crop, ready)
	if err != nil {
		return "", err
	}
	text, err := normalizeTable(raw)
	if err != nil {
		return "", &Failure{Code: "invalid_format", Message: err.Error()}
	}
	return text, nil
}

func (r *Recognizer) RecognizeFormula(ctx context.Context, crop []byte, source string, display bool, ready func()) (string, error) {
	crop, original := formulaCrop(crop)
	raw, err := r.infer(ctx, formulaTask, crop, ready)
	if err != nil {
		return "", err
	}
	text, err := normalizeFormula(raw, source)
	if err != nil || !display || strings.Contains(text, `\tag*{`) {
		return text, err
	}
	if label := equationNumberCrop(original); label != nil {
		stats := &Metrics{Number: true}
		if parent, ok := ctx.Value(metricsKey{}).(*Metrics); ok {
			stats.DocumentID, stats.BlockID, stats.Attempt = parent.DocumentID, parent.BlockID, parent.Attempt
		}
		n, readErr := r.infer(WithMetrics(ctx, stats), "OCR:", label, func() {})
		n = strings.Join(strings.Fields(n), "")
		if readErr == nil && ValidFormulaNumber(n) {
			return normalizeFormula(raw, n)
		}
		if readErr == nil {
			readErr = &Failure{Code: "invalid_format", Message: "公式编号无效"}
		}
		if r.runtime != nil {
			r.runtime.log(slog.LevelWarn, "paddle_vl.number_failed", "documentId", stats.DocumentID, "blockId", stats.BlockID, "attempt", stats.Attempt, "substage", "number", "reasonCode", ErrorCode(readErr), "finishReason", stats.FinishReason, "usage", stats.Usage())
		}
	}
	return text, nil
}

func unfenceOCR(raw string) string {
	text := strings.TrimSpace(raw)
	for _, fence := range []string{"```", "~~~"} {
		if strings.HasPrefix(text, fence) && strings.HasSuffix(text, fence) {
			if _, body, ok := strings.Cut(text, "\n"); ok {
				return strings.TrimSpace(strings.TrimSuffix(body, fence))
			}
		}
	}
	return text
}
