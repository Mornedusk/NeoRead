package neoread

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func compareSnapshot(t *testing.T, s *Server, events <-chan TranslationBlock) TranslationBlock {
	t.Helper()
	snapshot, _, unsubscribe, err := s.translation.subscribeTranslations("doc")
	if err != nil {
		t.Fatal(err)
	}
	defer unsubscribe()
	select {
	case event, ok := <-events:
		if ok {
			for _, b := range snapshot {
				if b.BlockID == event.BlockID && jsonText(b) == jsonText(event) {
					return event
				}
			}
		}
		t.Fatal("stream diverged from snapshot", jsonText(event), jsonText(snapshot))
	default:
		t.Fatal("no incremental event")
	}
	return TranslationBlock{}
}

func TestStreamConversionHistory(t *testing.T) {
	s, _, m := formulaFixture(t)
	b := m.Blocks[0]
	row, _ := conversionItem(b)
	row.Status, row.FormulaMarkdown = "complete", "$$old$$"
	if err := s.processing.saveConversionRow("doc", row); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Store.DB.Exec("INSERT INTO translation_previous SELECT document_id,block_id,source_hash,body FROM translations"); err != nil {
		t.Fatal(err)
	}
	_, ch, stop, err := s.translation.subscribeTranslations("doc")
	if err != nil {
		t.Fatal(err)
	}
	defer stop()
	if err = s.processing.queueConversions("doc", []PDFBlock{b}, true); err != nil {
		t.Fatal(err)
	}
	if got := compareSnapshot(t, s, ch); got.FormulaMarkdown != "$$old$$" || got.Status != "complete" {
		t.Fatal(got)
	}
	row.Status, row.Error, row.FormulaMarkdown = "failed", "识别失败", ""
	if err = s.processing.saveConversionRow("doc", row); err != nil {
		t.Fatal(err)
	}
	if got := compareSnapshot(t, s, ch); got.FormulaMarkdown != "$$old$$" || got.Error != row.Error || got.Status != "failed" {
		t.Fatal(got)
	}
	row.Status, row.Error, row.FormulaMarkdown = "complete", "", "$$new$$"
	if err = s.processing.saveConversionRow("doc", row); err != nil {
		t.Fatal(err)
	}
	if got := compareSnapshot(t, s, ch); got.FormulaMarkdown != "$$new$$" {
		t.Fatal(got)
	}
}

func TestStreamNewChapterTable(t *testing.T) {
	for _, captionFirst := range []bool{true, false} {
		s, _, m := formulaFixture(t)
		if _, err := s.Store.DB.Exec("UPDATE documents SET by_chapter=1"); err != nil {
			t.Fatal(err)
		}
		path := filepath.Join(s.analysisDir("doc"), "manifest.json")
		table := m.Blocks[1]
		table.Page, table.ID, table.Image = 2, "p2-b1", "assets/p2-b1.png"
		m.ParsedPages, m.Blocks = []int{1}, m.Blocks[:1]
		if err := os.WriteFile(path, []byte(jsonText(m)), 0600); err != nil {
			t.Fatal(err)
		}
		_, ch, stop, err := s.translation.subscribeTranslations("doc")
		if err != nil {
			t.Fatal(err)
		}
		defer stop()
		m.ParsedPages, m.Blocks = []int{1, 2}, append(m.Blocks, table)
		if err = os.WriteFile(path, []byte(jsonText(m)), 0600); err != nil {
			t.Fatal(err)
		}
		if err = s.translation.publishParsedTranslations("doc", m, 2, 2); err != nil {
			t.Fatal(err)
		}
		compareSnapshot(t, s, ch)
		caption := newTranslation(table)
		caption.Status, caption.Sentences = "complete", []TranslationSentence{{Source: table.Caption, Target: "表格"}}
		conv, _ := conversionItem(table)
		conv.Status, conv.TableMarkdown = "complete", tableResult
		var got TranslationBlock
		for _, text := range []bool{captionFirst, !captionFirst} {
			if text {
				err = s.translation.saveTranslation("doc", caption)
			} else {
				err = s.processing.saveConversionRow("doc", conv)
			}
			if err != nil {
				t.Fatal(err)
			}
			got = compareSnapshot(t, s, ch)
		}
		if len(got.Sentences) != 1 || got.Table == nil || got.Table.Markdown != tableResult {
			t.Fatal(got)
		}
	}
}

func TestCaptionlessConversionsReachTextAndLibrary(t *testing.T) {
	s, _, m := formulaFixture(t)
	m.Blocks[1].Caption = ""
	if err := os.WriteFile(filepath.Join(s.analysisDir("doc"), "manifest.json"), []byte(jsonText(m)), 0600); err != nil {
		t.Fatal(err)
	}
	for i, b := range m.Blocks {
		row, _ := conversionItem(b)
		row.Status = "complete"
		if i == 0 {
			row.FormulaMarkdown = "$$formulaonly$$"
		} else {
			row.TableMarkdown = "| tableonly |"
		}
		if err := s.processing.saveConversionRow("doc", row); err != nil {
			t.Fatal(err)
		}
	}
	chat := chatInput{server: s.library, DocumentID: "doc"}
	for _, side := range []string{"translation", "both"} {
		w := request(t, s, "GET", "/api/documents/doc/text?side="+side, nil)
		read, err := chat.libraryRead([]byte(`{"document":"doc","side":"`+side+`"}`), &libraryToolReport{})
		for _, value := range []string{w.Body.String(), jsonText(read)} {
			if w.Code != 200 || err != nil || !strings.Contains(value, "formulaonly") || !strings.Contains(value, "tableonly") {
				t.Fatal(side, err, value)
			}
		}
	}
	for _, term := range []string{"formulaonly", "tableonly"} {
		hits, err := chat.librarySearch(t.Context(), []byte(`{"query":"`+term+`"}`), &libraryToolReport{})
		if err != nil || !strings.Contains(jsonText(hits), term) {
			t.Fatal(hits, err)
		}
	}
}
