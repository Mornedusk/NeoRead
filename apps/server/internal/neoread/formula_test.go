package neoread

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"neoread.local/server/internal/vision"
)

func TestImageAssetsTranslateOnlyCaption(t *testing.T) {
	for _, label := range []string{"table", "image", "chart"} {
		b := PDFBlock{Label: label, Image: "assets/p1-b1.png", Text: "INTERNAL CELLS", Caption: "Table 5. Results."}
		if translationSource(b) != b.Caption {
			t.Fatal("caption missing")
		}
		b.Caption = ""
		if translationSource(b) != "" {
			t.Fatal("asset body leaked")
		}
	}
}
func formulaFixture(t *testing.T) (*Server, Processing, layoutManifest) {
	t.Helper()
	s, p := processingFixture(t)
	s.Token = "test-secret"
	m, _ := s.readLayout("doc")
	formula := m.Blocks[0]
	formula.Label = "display_formula"
	formula.Text = "FORMULA OCR"
	table := formula
	table.ID = "p1-b2"
	table.Label = "table"
	table.Image = "assets/p1-b2.png"
	table.Text = "INTERNAL CELLS"
	table.Caption = "Table 5. Results."
	m.Blocks = []PDFBlock{formula, table}
	data, _ := json.Marshal(m)
	if err := os.WriteFile(filepath.Join(s.analysisDir("doc"), "manifest.json"), data, 0600); err != nil {
		t.Fatal(err)
	}
	for _, b := range m.Blocks {
		if err := os.WriteFile(filepath.Join(s.analysisDir("doc"), b.Image), []byte("fixture"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	s.processing.vision = vision.FromInference(func(ctx context.Context, prompt string, image []byte, ready func()) (string, error) {
		ready()
		if prompt == "Table Recognition:" {
			return tableResult, nil
		}
		return "x_t=yx", nil
	})
	return s, p, m
}
func configureFormulaTest(t *testing.T, s *Server, textURL, imageURL string) {
	t.Helper()
	configureTestStream(t, s, textURL, imageURL)
}

// The image queue and the text queue run side by side: a slow conversion never
// holds a caption back, and the caption never waits for it.
func TestConversionDoesNotBlockCaptionTranslation(t *testing.T) {
	s, p, m := formulaFixture(t)
	text := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		input := readTranslationInput(t, r)
		w.Header().Set("Content-Type", "text/event-stream")
		for _, para := range input.Batch.Paragraphs {
			sendTranslationDelta(w, translationParagraphLine(para))
		}
		finishTranslationStream(w)
	}))
	defer text.Close()
	configureTranslationTest(t, s, text.URL)
	if err := s.processing.learnPDF(context.Background(), &p); err != nil {
		t.Fatal(err)
	}
	// Only prose counts as translation work; images have their own counters.
	if p.TranslationsTotal != 1 {
		t.Fatalf("wrong translation total: %+v", p)
	}
	done := make(chan error, 1)
	go func() { done <- s.processing.processTranslation(context.Background(), &p) }()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	items, _ := s.translations("doc", m)
	if items[1].Status != "complete" || len(items[1].Sentences) == 0 {
		t.Fatalf("caption waited for the image queue: %+v", items[1])
	}
	if items[0].Conversion != conversionFormula || items[0].Table != nil || items[0].FormulaMarkdown != "" {
		t.Fatalf("conversion ran inside the text stage: %+v", items[0])
	}
	// The image queue converts it on its own.
	drainConversions(t, s)
	items, _ = s.translations("doc", m)
	if items[0].FormulaMarkdown != "$$\nx_t=yx\n$$\n" {
		t.Fatal(items)
	}
	for _, relative := range []string{"formulas", "transcripts/p1-b1.md"} {
		if _, err := os.Stat(filepath.Join(s.analysisDir("doc"), relative)); !os.IsNotExist(err) {
			t.Fatalf("obsolete formula artifact: %s", relative)
		}
	}
}

func TestProviderRejectionWaitsAndResumesAfterConnection(t *testing.T) {
	for _, tc := range []struct {
		status int
		reason string
	}{{401, "authentication"}, {402, "billing"}} {
		t.Run(tc.reason, func(t *testing.T) {
			s, p, m := formulaFixture(t)
			var accepted atomic.Bool
			reply := func(w http.ResponseWriter, r *http.Request, ok func()) {
				if !accepted.Load() {
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(tc.status)
					_, _ = w.Write([]byte(`{"error":{"message":"rejected"}}`))
					return
				}
				w.Header().Set("Content-Type", "text/event-stream")
				ok()
				finishTranslationStream(w)
			}
			text := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				reply(w, r, func() {
					for _, para := range readTranslationInput(t, r).Batch.Paragraphs {
						sendTranslationDelta(w, translationParagraphLine(para))
					}
				})
			}))
			defer text.Close()
			configureTranslationTest(t, s, text.URL)
			if err := s.processing.learnPDF(context.Background(), &p); err != nil {
				t.Fatal(err)
			}
			if err := s.processing.processTranslation(context.Background(), &p); err != nil {
				t.Fatal(err)
			}
			items, err := s.translations("doc", m)
			if err != nil || p.Status != "waiting" || p.WaitReason != tc.reason || items[0].Status != "pending" || items[1].Status != "pending" {
				t.Fatalf("rejection did not wait: %+v %+v %v", p, items, err)
			}
			accepted.Store(true)
			s.processing.queue.wakeProcessing()
			if p, err = s.Store.processing("doc"); err != nil {
				t.Fatal(err)
			}
			if p.WaitReason != "" {
				t.Fatalf("wake kept the wait reason: %+v", p)
			}
			if err := s.processing.processTranslation(context.Background(), &p); err != nil {
				t.Fatal(err)
			}
			items, _ = s.translations("doc", m)
			if p.Status != "complete" || items[1].Status != "complete" {
				t.Fatalf("translation did not resume: %+v %+v", p, items)
			}
		})
	}
}
func TestFormulaFailurePreservesCaptionAndCanRetry(t *testing.T) {
	s, p, m := formulaFixture(t)
	var valid atomic.Bool
	s.processing.vision = vision.FromInference(func(ctx context.Context, prompt string, crop []byte, ready func()) (string, error) {
		ready()
		if valid.Load() {
			return "x=1", nil
		}
		return "$$ $$", nil
	})
	text := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		input := readTranslationInput(t, r)
		w.Header().Set("Content-Type", "text/event-stream")
		for _, para := range input.Batch.Paragraphs {
			sendTranslationDelta(w, translationParagraphLine(para))
		}
		finishTranslationStream(w)
	}))
	defer text.Close()
	configureTranslationTest(t, s, text.URL)
	if err := s.processing.learnPDF(context.Background(), &p); err != nil {
		t.Fatal(err)
	}
	if err := s.processing.processTranslation(context.Background(), &p); err != nil {
		t.Fatalf("individual formula failure interrupted processing: %v", err)
	}
	if p.Status != "complete" || p.Phase != "ready" {
		t.Fatalf("a failed conversion should not fail the document: %+v", p)
	}
	if err := s.processing.queueConversions("doc", m.Blocks, false); err != nil {
		t.Fatal(err)
	}
	drainConversions(t, s)
	items, _ := s.translations("doc", m)
	if items[1].Status != "complete" || items[1].Table == nil {
		t.Fatalf("caption did not survive a failed conversion: %+v", items)
	}
	if row := conversionStatus(t, s, m.Blocks[0]); row.Status != "failed" || row.FormulaMarkdown != "" {
		t.Fatalf("%+v", row)
	}
	valid.Store(true)
	if w := request(t, s, "POST", "/api/documents/doc/conversions", strings.NewReader(`{"blockId":"p1-b1"}`)); w.Code != 202 {
		t.Fatalf("retry failed: %s", w.Body.String())
	}
	drainConversions(t, s)
	items, _ = s.translations("doc", m)
	if items[0].FormulaMarkdown != "$$\nx=1\n$$\n" {
		t.Fatalf("%+v", items)
	}
}

func TestAssetBodyExcludedFromTranslationFrontMatter(t *testing.T) {
	m := layoutManifest{Blocks: []PDFBlock{{ID: "p1-b1", Page: 1, Label: "table", Text: "PRIVATE TABLE CELLS", Caption: "Table caption."}, {ID: "p1-b2", Page: 1, Label: "display_formula", Text: "FORMULA OCR"}}}
	prompt := translationPrompt(Document{Title: "Test"}, m, translationBatch{}, "")
	if strings.Contains(prompt, "PRIVATE TABLE CELLS") || strings.Contains(prompt, "FORMULA OCR") {
		t.Fatal("asset body leaked through metadata context")
	}
}

func TestFormulaCancellationResumesWithoutSavingPartialResult(t *testing.T) {
	s, _, m := formulaFixture(t)
	m.Blocks = m.Blocks[:1]
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	s.processing.vision = vision.FromInference(func(ctx context.Context, prompt string, crop []byte, ready func()) (string, error) {
		ready()
		cancel()
		return "x=1", nil
	})
	if err := s.processing.queueConversions("doc", []PDFBlock{m.Blocks[0]}, false); err != nil {
		t.Fatal(err)
	}
	doc, b, row, ok := s.processing.claimConversion(ctx)
	if !ok {
		t.Fatal("not claimed")
	}
	s.processing.convertImage(ctx, doc, b, row)
	if item := conversionStatus(t, s, b); item.Status != "pending" || item.FormulaMarkdown != "" {
		t.Fatal(item)
	}
}

func TestFormulaExportNumberOnce(t *testing.T) {
	f := PDFBlock{ID: "p1-b1", Page: 1, Label: "display_formula", Bounds: pdfPageBounds{X: .3, Y: .4, Width: .4, Height: .1}}
	n := PDFBlock{ID: "p1-b2", Page: 1, Label: "formula_number", Text: "(1)", Bounds: pdfPageBounds{X: .8, Y: .42, Width: .03, Height: .05}}
	for _, md := range []string{"$$\nx=1\n$$\n", "$$\nx=1\n\\tag*{(1)}\n$$\n"} {
		out, err := translationExportMarkdown("test", layoutManifest{Pages: 1, Blocks: []PDFBlock{f, n}}, []TranslationBlock{{BlockID: f.ID, Status: "complete", FormulaMarkdown: md}}, &exportSourceAssets{}, nil)
		if err != nil || strings.Count(out, "(1)") != 1 {
			t.Fatal(out, err)
		}
	}
}
