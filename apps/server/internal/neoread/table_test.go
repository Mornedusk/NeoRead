package neoread

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestTableCaptionAndConversionAreSeparateRows(t *testing.T) {
	s, _, m := formulaFixture(t)
	table := m.Blocks[1]
	caption := newTranslation(table)
	caption.Status, caption.Sentences = "complete", []TranslationSentence{{Source: table.Caption, Target: "表 5. 结果。"}}
	if err := s.translation.saveTranslation("doc", caption); err != nil {
		t.Fatal(err)
	}
	conv, _ := conversionItem(table)
	conv.Status, conv.TableMarkdown = "complete", "| A |\n| --- |\n"
	if err := s.processing.saveConversionRow("doc", conv); err != nil {
		t.Fatal(err)
	}
	items, err := s.translations("doc", m)
	if err != nil {
		t.Fatal(err)
	}
	got := items[1]
	if got.Status != "complete" || len(got.Sentences) != 1 || got.Table == nil || got.Table.Status != "complete" || got.Table.Markdown != "| A |\n| --- |\n" {
		t.Fatalf("%+v %+v", got, got.Table)
	}
	// The caption row keeps nothing of the conversion, so re-saving it cannot
	// drop the result.
	if items, _ = s.translations("doc", m); items[1].Conversion != "" {
		t.Fatalf("caption composed as a conversion: %+v", items[1])
	}
	// A reparsed table image is a different row: the old conversion no longer
	// applies and the caption translation stays.
	table.Text = "NEW CELLS"
	m.Blocks[1] = table
	items, _ = s.translations("doc", m)
	if got = items[1]; got.Status != "complete" || got.Table == nil || got.Table.Markdown != "" || got.Table.Status != "idle" {
		t.Fatalf("stale conversion kept: %+v %+v", got, got.Table)
	}
}

// A captionless table is only a conversion; it stays idle, outside progress,
// until a run queues it.
func TestCaptionlessTableConvertsAsOwnRecord(t *testing.T) {
	s, _, m := formulaFixture(t)
	table := m.Blocks[1]
	table.Caption = ""
	m.Blocks = []PDFBlock{table}
	items, _ := s.translations("doc", m)
	if done, total := translationCounts(items); len(items) != 1 || items[0].Status != "idle" || total != 0 || done != 0 {
		t.Fatalf("unrequested captionless table counted: %+v", items)
	}
	if err := s.processing.queueConversions("doc", m.Blocks, true); err != nil {
		t.Fatal(err)
	}
	if items, _ = s.translations("doc", m); items[0].Status != "pending" {
		t.Fatalf("run did not queue the table: %+v", items[0])
	}
	drainConversions(t, s)
	items, _ = s.translations("doc", m)
	if done, total := conversionCounts(items); done != 1 || total != 1 || items[0].Table.Markdown != "| A |\n| --- |\n| 1 |\n" {
		t.Fatalf("%+v %+v", items[0], items[0].Table)
	}
	// The command line's translation side includes it despite no source text.
	data, _ := json.Marshal(m)
	if err := os.WriteFile(filepath.Join(s.analysisDir("doc"), "manifest.json"), data, 0600); err != nil {
		t.Fatal(err)
	}
	d, _ := s.Store.Document("doc")
	text, err := s.library.readDocumentText(d, true)
	if err != nil || len(text.Blocks) != 1 || text.Blocks[0].Translation != "| A |\n| --- |\n| 1 |" {
		t.Fatalf("%+v %v", text.Blocks, err)
	}
	if text, _ = s.library.readDocumentText(d, false); len(text.Blocks) != 0 {
		t.Fatalf("empty source block listed: %+v", text.Blocks)
	}
}

// Requesting a conversion queues only that image: the finished caption is
// untouched and no translation run is involved.
func TestConversionRequestKeepsCaptionTranslation(t *testing.T) {
	s, _, m := formulaFixture(t)
	table := m.Blocks[1]
	caption := newTranslation(table)
	caption.Status, caption.Sentences = "complete", []TranslationSentence{{Source: table.Caption, Target: "表 5. 结果。"}}
	if err := s.translation.saveTranslation("doc", caption); err != nil {
		t.Fatal(err)
	}
	if err := s.processing.queueConversions("doc", []PDFBlock{table}, true); err != nil {
		t.Fatal(err)
	}
	if row := conversionStatus(t, s, table); row.Status != "pending" || row.Priority != 1 {
		t.Fatalf("%+v", row)
	}
	drainConversions(t, s)
	items, _ := s.translations("doc", m)
	got := items[1]
	if got.Status != "complete" || len(got.Sentences) != 1 || got.Table == nil || got.Table.Markdown != "| A |\n| --- |\n| 1 |\n" {
		t.Fatalf("%+v %+v", got, got.Table)
	}
}

// An explicit conversion is prioritized even when translation is paused.
func TestConversionRequestRunsWhilePaused(t *testing.T) {
	s, p, m := formulaFixture(t)
	p.Enabled = false
	if err := s.Store.saveProcessing(p); err != nil {
		t.Fatal(err)
	}
	table := m.Blocks[1]
	if err := s.processing.queueConversions("doc", []PDFBlock{table}, true); err != nil {
		t.Fatal(err)
	}
	if row := conversionStatus(t, s, table); row.Status != "pending" || row.Priority != 1 {
		t.Fatalf("%+v", row)
	}
}
