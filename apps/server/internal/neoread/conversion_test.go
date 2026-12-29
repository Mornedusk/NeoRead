package neoread

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"neoread.local/server/internal/vision"
)

func (s *processingService) queueConversions(documentID string, blocks []PDFBlock, explicit bool) error {
	defer s.Store.processingLocks.lock(documentID)()
	return s.queueConversionsLocked(documentID, blocks, explicit)
}

func writeConversionRow(tx *sql.Tx, documentID string, t TranslationBlock) error {
	// The reader reads an entry's sentences unguarded: keep them an array.
	t.Target, t.Table = "", nil
	body, err := json.Marshal(t)
	if err != nil {
		return err
	}

	if _, err = tx.Exec(`INSERT INTO translations(document_id,block_id,source_hash,status,body,priority) VALUES(?,?,?,?,?,?)
ON CONFLICT(document_id,block_id,source_hash) DO UPDATE SET status=excluded.status,body=excluded.body,priority=excluded.priority`, documentID, t.BlockID, t.SourceHash, t.Status, string(body), t.Priority); err != nil {
		return err
	}
	return conversionSideEffects(tx, documentID, t)
}

// Seed a row independently of the worker to simulate interrupted commits.
func (s *processingService) saveConversionRow(doc string, row TranslationBlock) error {
	defer s.Store.processingLocks.lock(doc)()
	tx, err := s.Store.DB.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err = writeConversionRow(tx, doc, row); err != nil {
		return err
	}
	if err = tx.Commit(); err != nil {
		return err
	}
	s.translation.publishChanges(doc, []TranslationBlock{row})
	return nil
}

// Low-level tests drive readiness and commit independently of convertImage.
func (s *processingService) claimForTest(t *testing.T) (string, PDFBlock, conversionClaim, bool) {
	t.Helper()
	doc, b, c, ok := s.claimConversion(t.Context())
	if ok {
		t.Cleanup(c.release)
	}
	return doc, b, c, ok
}

func drainConversions(t *testing.T, s *Server) {
	t.Helper()
	for i := 0; i < 10; i++ {
		doc, b, row, ok := s.processing.claimConversion(t.Context())
		if !ok {
			return
		}
		s.processing.convertImage(doc, b, row)
	}
	t.Fatal("conversion queue did not drain")
}

func conversionStatus(t *testing.T, s *Server, block PDFBlock) TranslationBlock {
	t.Helper()
	row, ok := conversionItem(block)
	if !ok {
		t.Fatal(block.ID)
	}
	var body string
	if err := s.Store.DB.QueryRow("SELECT body FROM translations WHERE document_id='doc' AND block_id=? AND source_hash=?", block.ID, row.SourceHash).Scan(&body); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal([]byte(body), &row); err != nil {
		t.Fatal(err)
	}
	return row
}

func TestConversionOfflineAfterLayout(t *testing.T) {
	for _, manual := range []bool{true, false} {
		s, p, m := formulaFixture(t)
		if manual {
			limit := 0
			p.AutoTranslateMaxPages = &limit
		}
		if err := s.processing.learnPDF(t.Context(), &p); err != nil {
			t.Fatal(err)
		}
		if p.Converting == nil || p.Converting.Status != "queued" || p.ConversionsTotal != 2 {
			t.Fatal(p)
		}
		if !manual {
			if err := s.processing.processTranslation(t.Context(), &p); err != nil || p.Status != "waiting" {
				t.Fatal(p, err)
			}
		} else if p.Enabled || p.Status != "paused" {
			t.Fatal(p)
		}
		status := p.Status
		s.processing.vision = vision.FromInference(func(ctx context.Context, prompt string, crop []byte, ready func()) (string, error) {
			ready()
			current, err := s.Store.processing("doc")
			if err != nil || current.Converting.Status != "running" || current.Status != status || string(crop) != "fixture" {
				t.Fatal(current, err)
			}
			switch prompt {
			case "Formula Recognition:":
				return "x=1", nil
			case "Table Recognition:":
				return "<table><tr><td>A</td></tr><tr><td>1</td></tr></table>", nil
			}
			t.Fatal(prompt)
			return "", nil
		})
		drainConversions(t, s)
		p, _ = s.Store.processing("doc")
		if p.Status != status || p.Converting.Status != "complete" || p.ConversionsDone != 2 || p.ConversionsTotal != 2 {
			t.Fatal(p)
		}
		if conversionStatus(t, s, m.Blocks[0]).FormulaMarkdown != "$$\nx=1\n$$\n" || conversionStatus(t, s, m.Blocks[1]).TableMarkdown != tableResult {
			t.Fatal("missing OCR results")
		}
	}
}

func TestConversionPauseDoesNotInterruptImage(t *testing.T) {
	s, p, m := formulaFixture(t)
	if err := s.processing.learnPDF(t.Context(), &p); err != nil {
		t.Fatal(err)
	}
	s.processing.vision = vision.FromInference(func(ctx context.Context, prompt string, crop []byte, ready func()) (string, error) {
		ready()
		controlRequest(t, s, stageTranslation, "pause")
		return "x=1", ctx.Err()
	})
	doc, b, row, ok := s.processing.claimConversion(t.Context())
	if !ok {
		t.Fatal("missing conversion")
	}
	s.processing.convertImage(doc, b, row)
	if conversionStatus(t, s, m.Blocks[0]).Status != "complete" {
		t.Fatal("text pause interrupted OCR")
	}
	if _, _, _, ok = s.processing.claimForTest(t); !ok {
		t.Fatal("text pause blocked OCR")
	}
	s.processing.recoverConversions()
	if conversionStatus(t, s, m.Blocks[1]).Status != "pending" {
		t.Fatal("interrupted recognition not recovered")
	}
}

func TestConversionFailureDoesNotWaitForAgent(t *testing.T) {
	s, _, m := formulaFixture(t)
	s.processing.vision = vision.FromInference(func(context.Context, string, []byte, func()) (string, error) {
		return "", errors.New("unavailable")
	})
	if err := s.processing.queueConversions("doc", []PDFBlock{m.Blocks[0]}, true); err != nil {
		t.Fatal(err)
	}
	drainConversions(t, s)
	s.processing.queue.wakeProcessing()
	if got := conversionStatus(t, s, m.Blocks[0]); got.Status != "failed" || got.Error != "unavailable" {
		t.Fatal(got)
	}
	if _, _, _, ok := s.processing.claimForTest(t); ok {
		t.Fatal("unexpected retry")
	}
}

func TestConversionScanOCR(t *testing.T) {
	s, _, m := formulaFixture(t)
	b := m.Blocks[0]
	b.OCR, b.Label, b.Text = true, "text", ""
	m.Blocks = []PDFBlock{b}
	if err := os.WriteFile(filepath.Join(s.analysisDir("doc"), "manifest.json"), []byte(jsonText(m)), 0600); err != nil {
		t.Fatal(err)
	}
	s.processing.vision = vision.FromInference(func(ctx context.Context, prompt string, data []byte, ready func()) (string, error) {
		if prompt != "OCR:" || string(data) != "fixture" {
			t.Fatal(prompt)
		}
		ready()
		return "  扫描正文  ", nil
	})
	if err := s.processing.queueConversions("doc", m.Blocks, false); err != nil {
		t.Fatal(err)
	}
	drainConversions(t, s)
	p, err := s.Store.processing("doc")
	if err != nil || p.LayoutRevision != "" {
		t.Fatal("OCR changed layout revision", err)
	}
	w := request(t, s, "GET", "/api/documents/doc/blocks", nil)
	var blocks []PDFBlock
	if err = json.Unmarshal(w.Body.Bytes(), &blocks); err != nil || len(blocks) != 1 || blocks[0].Image != "" || blocks[0].Text != "扫描正文" {
		t.Fatal(w.Code, w.Body)
	}
	got, err := s.readLayout("doc")
	if err != nil || got.Blocks[0].Text != "扫描正文" || translationSource(got.Blocks[0]) != "扫描正文" || len(got.Blocks[0].OCRLines) != 1 {
		t.Fatal(got, err)
	}
	rows, err := s.translations("doc", got)
	if err != nil || len(rows) != 1 || rows[0].OCRText != "扫描正文" || rows[0].FormulaMarkdown != "" {
		t.Fatal(rows, err)
	}
	if done, total := conversionCounts(rows); done != 1 || total != 1 {
		t.Fatal(rows)
	}
}

func TestConversionRetryTransientOnly(t *testing.T) {
	s, p, m := formulaFixture(t)
	if err := s.processing.learnPDF(t.Context(), &p); err != nil {
		t.Fatal(err)
	}
	calls := map[string]int{}
	s.processing.vision = vision.FromInference(func(_ context.Context, prompt string, _ []byte, _ func()) (string, error) {
		calls[prompt]++
		if prompt == "Table Recognition:" {
			return "", &vision.Failure{Code: "truncated", Message: "截断"}
		}
		return "", &vision.Failure{Code: "transport", Retry: true, Message: "连接中断"}
	})
	drainConversions(t, s)
	if calls["Formula Recognition:"] != 3 || calls["Table Recognition:"] != 1 || conversionStatus(t, s, m.Blocks[0]).Status != "failed" {
		t.Fatal(calls)
	}
}

func TestNativeOCRTranslationDependency(t *testing.T) {
	for _, raw := range []string{`Let \(x\in\mathbb{R}^3\).`, `Let \(x`} {
		s, p, m := formulaFixture(t)
		b := m.Blocks[0]
		b.Label, b.Text, b.OCR = "text", "Let x R3.", true
		m.Blocks = []PDFBlock{b}
		if err := os.WriteFile(filepath.Join(s.analysisDir("doc"), "manifest.json"), []byte(jsonText(m)), 0600); err != nil {
			t.Fatal(err)
		}
		p.LayoutRevision = "layout"
		p.Phase = "translating"
		if err := s.Store.saveProcessing(p); err != nil {
			t.Fatal(err)
		}
		if isImageAsset(b) {
			t.Fatal("crop treated as an asset")
		}
		if err := s.processing.queueConversions("doc", m.Blocks, false); err != nil {
			t.Fatal(err)
		}
		doc, crop, claim, ok := s.processing.claimConversion(t.Context())
		if !ok || claim.Conversion != conversionOCR {
			t.Fatal(claim)
		}
		if _, err := s.translation.submitTranslation(translationRequest{document: doc, block: b.ID, replace: true}); err != nil {
			t.Fatal(err)
		}
		p, err := s.Store.processing(doc)
		if err != nil {
			t.Fatal(err)
		}
		if err = s.processing.processTranslation(t.Context(), &p); err != nil || p.Status != "waiting" || p.WaitReason != "ocr" {
			t.Fatal(p, err)
		}
		s.processing.queue.wakeProcessing()
		if v := processingSnapshot(t, s); v.Status != "waiting" || v.WaitReason != "ocr" {
			t.Fatal("assistant change disturbed local OCR wait", v)
		}
		_, q, unsubscribe, err := s.translation.subscribeTranslations(doc)
		if err != nil {
			t.Fatal(err)
		}
		defer unsubscribe()
		s.processing.vision = vision.FromInference(func(_ context.Context, _ string, _ []byte, ready func()) (string, error) { ready(); return raw, nil })
		s.processing.convertImage(doc, crop, claim)
		p, err = s.Store.processing(doc)
		if err != nil || p.LayoutRevision != "layout" || p.Status != "queued" {
			t.Fatal(p, err)
		}
		want, status, source := raw, "complete", raw
		if raw == `Let \(x` {
			want, status, source = "", "failed", b.Text
		}
		check := func(item TranslationBlock) {
			t.Helper()
			if item.BlockID != b.ID || item.OCRText != want || item.OCRStatus != status || item.SourceHash != translationHash(source) || item.Status != "pending" {
				t.Fatal(item)
			}
		}
		select {
		case item := <-q.ch:
			check(item)
		case <-time.After(time.Second):
			t.Fatal("missing OCR delta")
		}
		snapshot, _, stop, err := s.translation.subscribeTranslations(doc)
		if err != nil || len(snapshot) != 1 {
			t.Fatal(snapshot, err)
		}
		stop()
		check(snapshot[0])
		got, err := s.readTranslationBlocks(doc, []string{b.ID})
		if err != nil || got.Blocks[0].Text != b.Text || len(got.Blocks[0].OCRLines) != 0 {
			t.Fatal(got, err)
		}
		paras := got.translationParagraphs()
		if len(paras) != 1 || paras[0].Source != source || paras[0].SourceHash != translationHash(source) {
			t.Fatal(paras)
		}
		w := request(t, s, "GET", "/api/documents/doc/blocks", nil)
		var blocks []PDFBlock
		if err = json.Unmarshal(w.Body.Bytes(), &blocks); err != nil || len(blocks) != 1 || blocks[0].Text != b.Text || blocks[0].Image != "" {
			t.Fatal(w.Body)
		}
	}
}

func TestChapterWaitsForScanBeforeCreatingTextRow(t *testing.T) {
	s, _, m := formulaFixture(t)
	b := m.Blocks[0]
	b.Label, b.OCR, b.Text = "text", true, ""
	m.Blocks = []PDFBlock{b}
	if err := os.WriteFile(filepath.Join(s.analysisDir("doc"), "manifest.json"), []byte(jsonText(m)), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Store.DB.Exec("UPDATE documents SET by_chapter=1 WHERE id='doc'"); err != nil {
		t.Fatal(err)
	}
	if err := s.processing.queueConversions("doc", m.Blocks, false); err != nil {
		t.Fatal(err)
	}
	result, err := s.translation.submitTranslation(translationRequest{document: "doc", chapter: &PageRange{From: 1, To: 1}})
	if err != nil || result.Queued != 1 {
		t.Fatal(result, err)
	}
	p, err := s.Store.processing("doc")
	if err != nil || len(p.TranslationBlocks) != 1 {
		t.Fatal(p, err)
	}
	if err = s.processing.processTranslation(t.Context(), &p); err != nil || p.Status != "waiting" {
		t.Fatal(p, err)
	}
	drainConversions(t, s)
	p, err = s.Store.processing("doc")
	if err != nil || p.Status != "queued" {
		t.Fatal(p, err)
	}
	input, err := s.readTranslationBlocks("doc", p.TranslationBlocks)
	if err != nil {
		t.Fatal(err)
	}
	rows, err := s.translation.textTranslations("doc", input)
	if err != nil || len(rows) != 1 || rows[0].Status != "pending" || rows[0].SourceHash != translationHash("x_t=yx") {
		t.Fatal(rows, err)
	}
	batches := translationBatches(input, rows, 100)
	if len(batches) != 1 || batches[0].Paragraphs[0].Source != "x_t=yx" {
		t.Fatal(batches)
	}
}

func serveOCRTranslation(t *testing.T, s *Server, source string) {
	t.Helper()
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		input := readTranslationInput(t, r)
		w.Header().Set("Content-Type", "text/event-stream")
		for _, para := range input.Batch.Paragraphs {
			unmasked := para.Source
			for _, part := range para.Protected {
				unmasked = strings.Replace(unmasked, part.Token, part.Value, 1)
			}
			if unmasked != source {
				t.Errorf("wrong input %q", para.Source)
			}
			sendTranslationDelta(w, translationParagraphLine(para))
		}
		finishTranslationStream(w)
	}))
	t.Cleanup(provider.Close)
	configureTranslationTest(t, s, provider.URL)
}

func TestDeferredOCRReplacePreservesHistory(t *testing.T) {
	for _, success := range []bool{true, false} {
		s, p, m := formulaFixture(t)
		b := m.Blocks[0]
		b.OCR, b.Label, b.Text = true, "text", "Native text."
		m.Blocks = []PDFBlock{b}
		if err := os.WriteFile(filepath.Join(s.analysisDir("doc"), "manifest.json"), []byte(jsonText(m)), 0600); err != nil {
			t.Fatal(err)
		}
		p.Phase = "translating"
		if err := s.Store.saveProcessing(p); err != nil {
			t.Fatal(err)
		}
		source := b.Text
		if success {
			source = `Let \(x\) be real.`
		}
		serveOCRTranslation(t, s, source)
		old := TranslationBlock{BlockID: b.ID, SourceHash: translationHash(source), Status: "complete", Target: "旧译文。"}
		if err := s.translation.saveTranslation("doc", old, layoutManifest{}); err != nil {
			t.Fatal(err)
		}
		if err := s.processing.queueConversions("doc", m.Blocks, true); err != nil {
			t.Fatal(err)
		}
		if _, err := s.translation.submitTranslation(translationRequest{document: "doc", block: b.ID, replace: true}); err != nil {
			t.Fatal(err)
		}
		p, err := s.Store.processing("doc")
		if err != nil || !p.deferredOCR[b.ID] {
			t.Fatal(p, err)
		}
		if err = s.processing.processTranslation(t.Context(), &p); err != nil || p.Status != "waiting" {
			t.Fatal(p, err)
		}
		s.processing.vision = vision.FromInference(func(_ context.Context, _ string, _ []byte, ready func()) (string, error) {
			ready()
			if !success {
				return `\(`, nil
			}
			return source, nil
		})
		drainConversions(t, s)
		rows, err := loadTranslationRows(s.Store.DB, "doc", nil, true)
		if err != nil || rows.current[old.key()].Status != "pending" || rows.previous[old.key()].Status != "complete" {
			t.Fatal(rows, err)
		}
		p, err = s.Store.processing("doc")
		if err != nil || len(p.deferredOCR) != 0 || p.Status != "queued" {
			t.Fatal(p, err)
		}
		if err = s.processing.processTranslation(t.Context(), &p); err != nil || p.Status != "complete" {
			t.Fatal(p, err)
		}
		rows, err = loadTranslationRows(s.Store.DB, "doc", nil, true)
		got := rows.current[old.key()]
		want := "译文。"
		if success {
			want += `\(x\)`
		}
		if err != nil || got.Status != "complete" || got.Target != want || len(rows.previous) != 0 {
			t.Fatal(rows, err)
		}
	}
}

func TestPublishedCropAdmissionSerializesTranslation(t *testing.T) {
	s, p := processingFixture(t)
	p.Phase = "translating"
	if err := s.Store.saveProcessing(p); err != nil {
		t.Fatal(err)
	}
	work := t.TempDir()
	b := PDFBlock{ID: "p1-b2", Page: 1, Label: "text", Text: "Native.", OCR: true, Image: "assets/p1-b2.png", Bounds: pdfPageBounds{Width: 1, Height: 1}}
	m := layoutManifest{Pages: 1, Blocks: []PDFBlock{b}}
	for name, body := range map[string]string{"manifest.json": jsonText(m), b.Image: "crop"} {
		if err := atomicFile(filepath.Join(work, name), []byte(body)); err != nil {
			t.Fatal(err)
		}
	}
	// Hold the single SQLite writer across the rename. A concurrent request
	// must wait on the document lock, never plan against the old SQL rows.
	tx, err := s.Store.DB.Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	published := make(chan error, 1)
	go func() { published <- s.processing.publishLayout(t.Context(), "doc", work, layoutTarget{pages: 1}) }()
	deadline := time.Now().Add(3 * time.Second)
	for {
		current, err := s.cachedLayout("doc")
		if err == nil && len(current.Blocks) == 1 && current.Blocks[0].ID == b.ID {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("manifest was not published", err)
		}
		time.Sleep(time.Millisecond)
	}
	submitted := make(chan error, 1)
	go func() {
		_, err := s.translation.submitTranslation(translationRequest{document: "doc", block: b.ID})
		submitted <- err
	}()
	locks := &s.Store.processingLocks
	for {
		locks.mu.Lock()
		entry := locks.entries["doc"]
		blocked := entry != nil && entry.users >= 2
		locks.mu.Unlock()
		if blocked {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("translation did not join the publication lock")
		}
		time.Sleep(time.Millisecond)
	}
	if err = tx.Rollback(); err != nil {
		t.Fatal(err)
	}
	if err = <-published; err != nil {
		t.Fatal(err)
	}
	if err = <-submitted; err != nil {
		t.Fatal(err)
	}
	p, err = s.Store.processing("doc")
	if _, ok := p.deferredOCR[b.ID]; err != nil || !ok {
		t.Fatal(p, err)
	}
	rows, err := loadTranslationRows(s.Store.DB, "doc", nil, false)
	if err != nil || len(rows.current) != 1 {
		t.Fatal(rows, err)
	}
	for _, item := range rows.current {
		if item.Conversion != conversionOCR || item.Status != "pending" {
			t.Fatal(item)
		}
	}
}

func TestBookPublishedBeforeConversionCommit(t *testing.T) {
	for _, mode := range []string{"startup", "chapter"} {
		t.Run(mode, func(t *testing.T) {
			s, p := processingFixture(t)
			if _, err := s.Store.DB.Exec("UPDATE documents SET by_chapter=1"); err != nil {
				t.Fatal(err)
			}
			work := t.TempDir()
			b := PDFBlock{ID: "p1-b1", Page: 1, Label: "text", OCR: true, Image: "assets/p1-b1.png", Bounds: pdfPageBounds{Width: 1, Height: 1}}
			formula := b
			formula.ID, formula.Label, formula.Image, formula.OCR = "p1-b2", "display_formula", "assets/p1-b2.png", false
			m := layoutManifest{Pages: 1, Blocks: []PDFBlock{b, formula}}
			for name, body := range map[string]string{"manifest.json": jsonText(m), b.Image: "scan", formula.Image: "formula"} {
				if err := atomicFile(filepath.Join(work, name), []byte(body)); err != nil {
					t.Fatal(err)
				}
			}
			// Abort the counter write after the rename and both row inserts.
			if _, err := s.Store.DB.Exec(`CREATE TRIGGER abort_progress BEFORE UPDATE ON document_processing BEGIN SELECT RAISE(ABORT,'interrupted'); END`); err != nil {
				t.Fatal(err)
			}
			if err := s.processing.publishLayout(t.Context(), "doc", work, layoutTarget{pages: 1}); err == nil {
				t.Fatal("expected interrupted publication")
			}
			if _, err := s.Store.DB.Exec("DROP TRIGGER abort_progress"); err != nil {
				t.Fatal(err)
			}
			if rows, err := loadTranslationRows(s.Store.DB, "doc", nil, false); err != nil || len(rows.current) != 0 {
				t.Fatal("partial admission", rows, err)
			}
			if mode == "startup" {
				p.Phase, p.Status, p.WaitReason = "translating", "waiting", "ocr:"+b.ID
				p.Translating = &ProcessingStage{Status: "waiting"}
				p.TranslationBlocks = []string{b.ID}
				if err := s.Store.saveProcessing(p); err != nil {
					t.Fatal(err)
				}
				s.processing.recoverConversions()
				s.processing.recoverConversions()
			} else {
				if result, err := s.translation.submitTranslation(translationRequest{document: "doc", chapter: &PageRange{1, 1}}); err != nil || result.Queued != 1 {
					t.Fatal(result, err)
				}
			}
			p, err := s.Store.processing("doc")
			if err != nil || p.ConversionsTotal != 2 || p.ConversionsDone != 0 || mode == "startup" && p.Status != "waiting" {
				t.Fatal(p, err)
			}
			var required int
			if err = s.Store.DB.QueryRow("SELECT count(*) FROM translations WHERE ocr_required=1 AND block_id=?", b.ID).Scan(&required); err != nil || required != 1 {
				t.Fatal(required, err)
			}
			doc, block, claim, ok := s.processing.claimForTest(t)
			if !ok || block.ID != b.ID {
				t.Fatal(block)
			}
			if _, err := s.Store.DB.Exec("DELETE FROM translations WHERE block_id=?", formula.ID); err != nil {
				t.Fatal(err)
			}
			if _, err := s.translation.submitTranslation(translationRequest{document: doc, chapter: &PageRange{1, 1}}); err != nil {
				t.Fatal(err)
			}
			if err := s.processing.conversionReady(doc, claim); err != nil {
				t.Fatal("live claim revoked", err)
			}
			if _, block, _, ok := s.processing.claimForTest(t); !ok || block.ID != formula.ID {
				t.Fatal("missing formula", block)
			}
		})
	}
}

func TestMixedChapterIncludesAlreadyFailedScan(t *testing.T) {
	s, _, m := formulaFixture(t)
	scan, plain := m.Blocks[0], m.Blocks[1]
	scan.Label, scan.Text, scan.OCR = "text", "", true
	plain.Label, plain.Text, plain.Image = "text", "Ready.", ""
	m.Blocks = []PDFBlock{scan, plain}
	if err := os.WriteFile(filepath.Join(s.analysisDir("doc"), "manifest.json"), []byte(jsonText(m)), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Store.DB.Exec("UPDATE documents SET by_chapter=1 WHERE id='doc'"); err != nil {
		t.Fatal(err)
	}
	failed, _ := conversionItem(scan)
	failed.Status = "failed"
	if err := s.processing.saveConversionRow("doc", failed); err != nil {
		t.Fatal(err)
	}
	serveOCRTranslation(t, s, plain.Text)
	result, err := s.translation.submitTranslation(translationRequest{document: "doc", chapter: &PageRange{From: 1, To: 1}})
	if err != nil || result.Queued != 2 {
		t.Fatal(result, err)
	}
	p, err := s.Store.processing("doc")
	if err != nil || len(p.TranslationBlocks) != 2 {
		t.Fatal(p, err)
	}
	if err = s.processing.processTranslation(t.Context(), &p); err != nil || p.Status != "waiting" || p.TranslationsDone != 1 || p.TranslationsTotal != 2 {
		t.Fatal(p, err)
	}
	doc, block, claim, ok := s.processing.claimForTest(t)
	if !ok || block.ID != scan.ID {
		t.Fatal("scan retry missing", block)
	}
	row := claim.TranslationBlock
	row.Status = "failed"
	if err = s.processing.finishConversion(doc, claim, row); err != nil {
		t.Fatal(err)
	}
	p, err = s.Store.processing(doc)
	if err != nil || p.Status != "queued" {
		t.Fatal(p, err)
	}
	if err = s.processing.processTranslation(t.Context(), &p); err == nil || p.Status != "failed" || p.TranslationsDone != 1 || p.TranslationsTotal != 2 {
		t.Fatal(p, err)
	}
}
