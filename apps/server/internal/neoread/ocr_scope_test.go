package neoread

import "testing"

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
	if err = s.processing.processTranslation(t.Context(), &p); err != nil || p.Status != "waiting" || p.WaitReason != ocrWait("p2-b1") {
		t.Fatal(p, err)
	}
}
