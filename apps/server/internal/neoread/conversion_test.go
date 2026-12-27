package neoread

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
)

func drainConversions(t *testing.T, s *Server) {
	t.Helper()
	for i := 0; i < 10; i++ {
		doc, b, row, ok := s.claimConversion(t.Context())
		if !ok {
			return
		}
		s.convertImage(t.Context(), doc, b, row)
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
		if err := s.learnPDF(t.Context(), &p); err != nil {
			t.Fatal(err)
		}
		if p.Converting == nil || p.Converting.Status != "queued" || p.ConversionsTotal != 2 {
			t.Fatal(p)
		}
		if !manual {
			if err := s.processTranslation(t.Context(), &p); err != nil || p.Status != "waiting" {
				t.Fatal(p, err)
			}
		} else if p.Enabled || p.Status != "paused" {
			t.Fatal(p)
		}
		status := p.Status
		s.recognize = func(ctx context.Context, prompt string, crop []byte, ready func()) (string, error) {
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
		}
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
	if err := s.learnPDF(t.Context(), &p); err != nil {
		t.Fatal(err)
	}
	s.recognize = func(ctx context.Context, prompt string, crop []byte, ready func()) (string, error) {
		ready()
		assistanceRequest(t, s, "pause")
		return "x=1", ctx.Err()
	}
	doc, b, row, ok := s.claimConversion(t.Context())
	if !ok {
		t.Fatal("missing conversion")
	}
	s.convertImage(t.Context(), doc, b, row)
	if conversionStatus(t, s, m.Blocks[0]).Status != "complete" {
		t.Fatal("text pause interrupted OCR")
	}
	if _, _, _, ok = s.claimConversion(t.Context()); !ok {
		t.Fatal("text pause blocked OCR")
	}
	s.recoverConversions()
	if conversionStatus(t, s, m.Blocks[1]).Status != "pending" {
		t.Fatal("interrupted recognition not recovered")
	}
}

func TestConversionFailureDoesNotWaitForAgent(t *testing.T) {
	s, _, m := formulaFixture(t)
	s.recognize = func(context.Context, string, []byte, func()) (string, error) { return "", errors.New("unavailable") }
	if err := s.queueConversions("doc", []PDFBlock{m.Blocks[0]}, true); err != nil {
		t.Fatal(err)
	}
	drainConversions(t, s)
	s.wakeProcessing()
	if got := conversionStatus(t, s, m.Blocks[0]); got.Status != "failed" || got.Error != "unavailable" {
		t.Fatal(got)
	}
	if _, _, _, ok := s.claimConversion(t.Context()); ok {
		t.Fatal("unexpected retry")
	}
}
