package vision

import (
	"bytes"
	"context"
	"log/slog"
	"strings"
	"unicode"
)

// Recognizer normalizes image-first responses from a local inference backend.
type Recognizer struct {
	runtime *paddleVL
	infer   inference
}

// FromInference applies the same decoding rules to an externally managed backend.
func FromInference(infer inference) *Recognizer {
	return &Recognizer{infer: infer}
}

func (r *Recognizer) RecognizeText(ctx context.Context, crop []byte, ready func()) (string, error) {
	infer, release, err := r.lease(ctx)
	if err != nil {
		return "", err
	}
	defer release()
	raw, err := infer(ctx, "OCR:", crop, ready)
	if err != nil {
		return "", err
	}
	for _, ch := range raw {
		if ch == unicode.ReplacementChar || unicode.IsControl(ch) && !strings.ContainsRune("\r\n\t", ch) {
			return "", &Failure{Code: "invalid_format", Message: "识别文字含无效字符"}
		}
	}
	text := unfenceOCR(raw)
	if text == "" || !balancedOCR(text) {
		return "", &Failure{Code: "invalid_format", Message: "识别文字为空或定界符不完整"}
	}
	return text, nil
}

func (r *Recognizer) RecognizeTable(ctx context.Context, crop []byte, ready func()) (string, error) {
	infer, release, err := r.lease(ctx)
	if err != nil {
		return "", err
	}
	defer release()
	raw, err := infer(ctx, tableTask, crop, ready)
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
	infer, release, err := r.lease(ctx)
	if err != nil {
		return "", err
	}
	defer release()
	raw, err := infer(ctx, formulaTask, crop, ready)
	if err != nil {
		return "", err
	}
	text, err := normalizeFormula(raw, source)
	// A margin can also distort a delimiter. Retry once on the same lease
	// with only the edge rules removed, keeping the successful raw for tags.
	if err == unbalanced && original != nil && ctx.Err() == nil {
		plain := formulaPNG(original)
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
		if plain == nil || bytes.Equal(plain, crop) {
			return "", err
		}
		if r.runtime != nil {
			stats, _ := ctx.Value(metricsKey{}).(*Metrics)
			if stats == nil {
				stats = &Metrics{}
			}
			r.runtime.log(slog.LevelWarn, "paddle_vl.formula_retry", "documentId", stats.DocumentID, "blockId", stats.BlockID,
				"attempt", stats.Attempt, "substage", "unpadded", "reasonCode", ErrorCode(err), "usage", stats.Usage())
		}
		raw, err = infer(ctx, formulaTask, plain, func() {})
		if err != nil {
			return "", err
		}
		text, err = normalizeFormula(raw, source)
	}
	if ctx.Err() != nil {
		return "", ctx.Err()
	}
	if err != nil || !display || strings.Contains(text, `\tag*{`) {
		return text, err
	}
	if label := equationNumberCrop(original); label != nil {
		stats := &Metrics{Number: true}
		if parent, ok := ctx.Value(metricsKey{}).(*Metrics); ok {
			stats.DocumentID, stats.BlockID, stats.Attempt = parent.DocumentID, parent.BlockID, parent.Attempt
		}
		n, readErr := infer(WithMetrics(ctx, stats), "OCR:", label, func() {})
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
		if readErr == context.Canceled {
			return "", readErr
		}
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
