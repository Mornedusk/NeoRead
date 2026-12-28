package neoread

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"neoread.local/server/internal/vision"
)

func (s *processingService) queueConversions(documentID string, blocks []PDFBlock, explicit bool) error {
	defer s.Store.processingLocks.lock(documentID)()
	return s.queueConversionsLocked(documentID, blocks, explicit)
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

func drainConversions(t *testing.T, s *Server) {
	t.Helper()
	for i := 0; i < 10; i++ {
		doc, b, row, ok := s.processing.claimConversion(t.Context())
		if !ok {
			return
		}
		s.processing.convertImage(t.Context(), doc, b, row)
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
		assistanceRequest(t, s, "pause")
		return "x=1", ctx.Err()
	})
	doc, b, row, ok := s.processing.claimConversion(t.Context())
	if !ok {
		t.Fatal("missing conversion")
	}
	s.processing.convertImage(t.Context(), doc, b, row)
	if conversionStatus(t, s, m.Blocks[0]).Status != "complete" {
		t.Fatal("text pause interrupted OCR")
	}
	if _, _, _, ok = s.processing.claimConversion(t.Context()); !ok {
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
	if _, _, _, ok := s.processing.claimConversion(t.Context()); ok {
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
	if err != nil || p.LayoutRevision == "" {
		t.Fatal("reader not notified", err)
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
