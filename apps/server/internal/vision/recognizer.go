package vision

import (
	"context"
	"errors"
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
		err = errors.New("未返回完整的扫描文字")
	}
	return text, err
}

func (r *Recognizer) RecognizeTable(ctx context.Context, crop []byte, ready func()) (string, error) {
	raw, err := r.infer(ctx, tableTask, crop, ready)
	if err != nil {
		return "", err
	}
	return normalizeTable(raw)
}

func (r *Recognizer) RecognizeFormula(ctx context.Context, crop []byte, source string, display bool, ready func()) (string, error) {
	crop, original := formulaCrop(crop)
	raw, err := r.infer(ctx, formulaTask, crop, ready)
	if err != nil {
		return "", err
	}
	text, err := normalizeFormula(raw, source)
	if err != nil || !display || formulaTag.MatchString(text) {
		return text, err
	}
	if label := equationNumberCrop(original); label != nil {
		n, readErr := r.infer(ctx, "OCR:", label, func() {})
		if readErr != nil {
			return "", readErr
		}
		n = strings.Join(strings.Fields(n), "")
		if ValidFormulaNumber(n) {
			return normalizeFormula(raw, n)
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
