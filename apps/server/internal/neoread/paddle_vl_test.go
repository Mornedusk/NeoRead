package neoread

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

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
		got, err := s.processing.recognizeCrop(t.Context(), PDFBlock{Label: tc.label, Image: tc.file, OCR: tc.label == "text"}, data, func() { ready = time.Now() })
		if err != nil {
			t.Fatal(err)
		}
		if tc.file == os.Getenv("NEOREAD_NUMBERED_FORMULA") && (strings.Count(got, `\tag`) != 1 || !strings.Contains(got, `\tag*{(1)}`)) {
			t.Error("missing or duplicate equation (1)")
		}
		t.Logf("%s startup=%dms inference=%dms\n%s", filepath.Base(tc.file), ready.Sub(start).Milliseconds(), time.Since(ready).Milliseconds(), got)
	}
	s.Close()
	if _, err := s.processing.vision.RecognizeText(t.Context(), nil, nil); err != context.Canceled {
		t.Fatal(err)
	}
}
