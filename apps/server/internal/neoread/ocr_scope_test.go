package neoread

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"neoread.local/server/internal/vision"
)

func TestFailedScanRetryAndScopeIsolation(t *testing.T) {
	for _, mode := range []string{"retry", "same chapter", "other chapter", "before finalization", "paragraph"} {
		t.Run(mode, func(t *testing.T) {
			s, m := poolFixture(t, true, 1, 2)
			if _, err := s.Store.DB.Exec("UPDATE documents SET by_chapter=1"); err != nil {
				t.Fatal(err)
			}
			if code, r := requestRange(t, s, 1, 1); code != 202 || r.Queued != 1 {
				t.Fatal(code, r)
			}
			doc, _, first, ok := s.processing.claimForTest(t)
			if !ok || first.BlockID != m.Blocks[0].ID {
				t.Fatal(first)
			}
			row := first.TranslationBlock
			row.Status = "failed"
			if err := s.processing.finishConversion(doc, first, row); err != nil {
				t.Fatal(err)
			}
			p, err := s.Store.processing(doc)
			if err != nil {
				t.Fatal(err)
			}
			if mode != "before finalization" && (s.processing.processTranslation(t.Context(), &p) == nil || p.Status != "failed") {
				t.Fatal(p, err)
			}
			page := 1
			switch mode {
			case "retry":
				if _, err := s.Store.DB.Exec(`CREATE TRIGGER abort_retry BEFORE UPDATE ON document_processing BEGIN SELECT RAISE(ABORT,'interrupted'); END`); err != nil {
					t.Fatal(err)
				}
				if _, err := s.processing.retryDocument(doc); err == nil || conversionStatus(t, s, m.Blocks[0]).Status != "failed" {
					t.Fatal("retry was not atomic", err)
				}
				if _, err := s.Store.DB.Exec("DROP TRIGGER abort_retry"); err != nil {
					t.Fatal(err)
				}
				if _, err = s.processing.retryDocument(doc); err != nil {
					t.Fatal(err)
				}
			case "same chapter", "other chapter", "before finalization":
				if mode != "same chapter" {
					page = 2
				}
				if code, r := requestRange(t, s, page, page); code != 202 || r.Queued != 1 {
					t.Fatal(code, r)
				}
			case "paragraph":
				page = 2
				if _, err = s.translation.submitTranslation(translationRequest{document: doc, block: m.Blocks[1].ID}); err != nil {
					t.Fatal(err)
				}
			}
			want := m.Blocks[page-1].ID
			p, err = s.Store.processing(doc)
			if _, deferred := p.deferredOCR[want]; err != nil || !deferred || !slices.Equal(p.TranslationBlocks, []string{want}) {
				t.Fatal(p, err)
			}
			if page == 1 && (p.Status != "waiting" || p.WaitReason != "ocr") {
				t.Fatal("retry not waiting for crop", p)
			}
			if err = s.processing.processTranslation(t.Context(), &p); err != nil || p.Status != "waiting" {
				t.Fatal(p, err)
			}
			doc, b, claim, ok := s.processing.claimConversion(t.Context())
			if !ok || b.ID != want || claim.token == first.token {
				t.Fatal("wrong lease", b)
			}
			calls := 0
			s.processing.vision = vision.FromInference(func(_ context.Context, _ string, _ []byte, ready func()) (string, error) {
				calls++
				ready()
				return "Recovered.", nil
			})
			s.processing.convertImage(doc, b, claim)
			serveOCRTranslation(t, s, "Recovered.")
			p, err = s.Store.processing(doc)
			if err != nil || calls != 1 || p.Status != "queued" || len(p.deferredOCR) != 0 || p.ConversionsDone != 1 || page == 1 && p.Converting.Status == "complete" {
				t.Fatal(p, calls, err)
			}
			if err = s.processing.processTranslation(t.Context(), &p); err != nil || p.Status != "complete" || len(p.TranslationBlocks) != 0 || p.TranslationsDone != 1 {
				t.Fatal(p, err)
			}
		})
	}
}

func TestFailedOptionalOCRUsesNativeText(t *testing.T) {
	s, m := poolFixture(t, true, 1)
	m.Blocks[0].Text = "Native."
	if err := os.WriteFile(filepath.Join(s.analysisDir("doc"), "manifest.json"), []byte(jsonText(m)), 0600); err != nil {
		t.Fatal(err)
	}
	s.manifests.invalidate("doc")
	doc, _, c, ok := s.processing.claimForTest(t)
	if !ok {
		t.Fatal("missing crop")
	}
	row := c.TranslationBlock
	row.Status = "failed"
	if err := s.processing.finishConversion(doc, c, row); err != nil {
		t.Fatal(err)
	}
	if code, r := requestRange(t, s, 1, 1); code != 202 || r.Queued != 1 {
		t.Fatal(code, r)
	}
	if _, _, _, ok := s.processing.claimForTest(t); ok {
		t.Fatal("retried optional crop")
	}
	serveOCRTranslation(t, s, "Native.")
	p, err := s.Store.processing(doc)
	if err != nil || s.processing.processTranslation(t.Context(), &p) != nil || p.Status != "complete" {
		t.Fatal(p, err)
	}
}

func TestOCRScopeExtensionAndLegacyRecovery(t *testing.T) {
	s, m := poolFixture(t, true, 1, 2, 3)
	p, err := s.Store.processing("doc")
	if err != nil {
		t.Fatal(err)
	}
	p.Phase, p.Status, p.LayoutRevision = "translating", "running", "layout"
	p.Translating = &ProcessingStage{Status: "running"}
	p.TranslationScopeKind = "chapter"
	p.TranslationBlocks = []string{m.Blocks[0].ID}
	p.TranslationsTotal = 1
	if err = s.Store.saveProcessing(p); err != nil {
		t.Fatal(err)
	}
	// The claimed snapshot has only A. Append B before A finalizes.
	if code, result := requestRange(t, s, 2, 2); code != 202 || result.Queued != 1 {
		t.Fatal(code, result)
	}
	if err = s.processing.processTranslation(t.Context(), &p); err != nil || p.Status != "waiting" {
		t.Fatal(p, err)
	}
	check := func() {
		t.Helper()
		var count int
		if err := s.Store.DB.QueryRow("SELECT count(*) FROM translations WHERE ocr_required=1 AND document_id='doc' AND conversion_page IN (1,2)").Scan(&count); err != nil || count != 2 {
			t.Fatal(count, err)
		}
	}
	check()
	if _, err = s.Store.DB.Exec("UPDATE translations SET ocr_required=NULL"); err != nil {
		t.Fatal(err)
	}
	if err = s.processing.recoverDocumentConversions("doc"); err != nil {
		t.Fatal(err)
	}
	check()
	for i := range 2 {
		doc, b, c, ok := s.processing.claimForTest(t)
		if !ok || b.Page != i+1 {
			t.Fatal(b)
		}
		row := c.TranslationBlock
		row.Status = "failed"
		if err = s.processing.finishConversion(doc, c, row); err != nil {
			t.Fatal(err)
		}
		p, err = s.Store.processing(doc)
		if err != nil || i == 0 && p.Status != "waiting" || i == 1 && p.Status != "queued" {
			t.Fatal(p, err)
		}
	}
	if err = s.processing.processTranslation(t.Context(), &p); err == nil || p.Status != "failed" {
		t.Fatal("missing final failure", p, err)
	}
}

func TestFailedOCRStillWaitsForRemainingCrops(t *testing.T) {
	s, _ := poolFixture(t, true, 1, 2)
	doc, _, first, ok := s.processing.claimForTest(t)
	if !ok {
		t.Fatal("missing first crop")
	}
	row := first.TranslationBlock
	row.Status = "failed"
	if err := s.processing.finishConversion(doc, first, row); err != nil {
		t.Fatal(err)
	}
	p, err := s.Store.processing(doc)
	if err != nil {
		t.Fatal(err)
	}
	p.Phase, p.Status = "translating", "queued"
	p.Translating = &ProcessingStage{Status: "queued"}
	if err = s.Store.saveProcessing(p); err != nil {
		t.Fatal(err)
	}
	if err = s.processing.processTranslation(t.Context(), &p); err != nil || p.Status != "waiting" || p.WaitReason != "ocr" {
		t.Fatal(p, err)
	}
	var block string
	if err = s.Store.DB.QueryRow("SELECT block_id FROM translations WHERE ocr_required=1").Scan(&block); err != nil || block != "p2-b1" {
		t.Fatal("wrong outstanding dependency", block, err)
	}
}
