package neoread

import (
	"strings"
	"testing"
)

const tableResult = "| A |\n| --- |\n| 1 |\n"

func saveCompleteTable(t *testing.T, s *Server, table PDFBlock) {
	t.Helper()
	caption := newTranslation(table)
	caption.Status, caption.Sentences = "complete", []TranslationSentence{{Source: table.Caption, Target: "表 5. 结果。"}}
	if err := s.translation.saveTranslation("doc", caption); err != nil {
		t.Fatal(err)
	}
	conv, _ := conversionItem(table)
	conv.Status, conv.TableMarkdown = "complete", tableResult
	if err := s.processing.saveConversionRow("doc", conv); err != nil {
		t.Fatal(err)
	}
}

// The reader's entry for a captioned table is its caption row, so admitting a
// run must consult the stored conversion row: a finished table is kept, not
// requeued, and it counts toward conversion progress.
func TestRunKeepsFinishedCaptionedTableConversion(t *testing.T) {
	s, _, m := formulaFixture(t)
	table := m.Blocks[1]
	saveCompleteTable(t, s, table)
	if err := s.processing.queueConversions("doc", m.Blocks, false); err != nil {
		t.Fatal(err)
	}
	if row := conversionStatus(t, s, table); row.Status != "complete" || row.TableMarkdown != tableResult {
		t.Fatalf("finished table requeued: %+v", row)
	}
	// The formula had no row and is now queued; the table is done.
	items, _ := s.translations("doc", m)
	if done, total := conversionCounts(items); done != 1 || total != 2 {
		t.Fatalf("conversion counts %d/%d: %+v", done, total, items)
	}
}

// A pending row whose block left the layout is retired instead of stopping
// every later conversion.
func TestStaleConversionRowDoesNotBlockQueue(t *testing.T) {
	s, _, m := formulaFixture(t)
	stale := TranslationBlock{BlockID: "p9-b9", SourceHash: translationHash("formula-image:v1:gone"), Status: "pending", Conversion: conversionFormula, Priority: 1}
	if err := s.processing.saveConversionRow("doc", stale); err != nil {
		t.Fatal(err)
	}
	if err := s.processing.queueConversions("doc", []PDFBlock{m.Blocks[1]}, true); err != nil {
		t.Fatal(err)
	}
	// Rows from pre-index databases are reconciled before dispatch starts.
	if err := s.processing.recoverDocumentConversions("doc"); err != nil {
		t.Fatal(err)
	}
	_, block, _, ok := s.processing.claimConversion(t.Context())
	if !ok || block.ID != m.Blocks[1].ID {
		t.Fatalf("stale row blocked the queue: %v %s", ok, block.ID)
	}
	var status string
	if err := s.Store.DB.QueryRow("SELECT status FROM translations WHERE block_id='p9-b9'").Scan(&status); err != nil || status != "idle" {
		t.Fatalf("stale row not retired: %q %v", status, err)
	}
}

// Streamed rows arrive one at a time; each is sent as the block's whole entry.
func TestStreamComposesConversionAndCaptionUpdates(t *testing.T) {
	s, _, m := formulaFixture(t)
	formula, table := m.Blocks[0], m.Blocks[1]
	saveCompleteTable(t, s, table)
	_, ch, closeStream, err := s.translation.subscribeTranslations("doc")
	if err != nil {
		t.Fatal(err)
	}
	defer closeStream()
	apply := func(row TranslationBlock) TranslationBlock {
		if row.Conversion != "" {
			err = s.processing.saveConversionRow("doc", row)
		} else {
			err = s.translation.saveTranslation("doc", row)
		}
		if err != nil {
			t.Fatal(err)
		}
		return compareSnapshot(t, s, ch)
	}
	done, _ := conversionItem(formula)
	done.Status, done.FormulaMarkdown = "complete", "$$x=1$$\n"
	if got := apply(done); got.Status != "complete" || got.FormulaMarkdown != "$$x=1$$\n" {
		t.Fatalf("formula update sent stale: %+v", got)
	}
	caption := newTranslation(table)
	caption.Status, caption.Sentences = "complete", []TranslationSentence{{Source: table.Caption, Target: "表 5. 新译文。"}}
	got := apply(caption)
	if got.Sentences[0].Target != "表 5. 新译文。" || got.Table == nil || got.Table.Markdown != tableResult {
		t.Fatalf("caption update dropped the table: %+v %+v", got, got.Table)
	}
	conv, _ := conversionItem(table)
	conv.Status = "running"
	if got = apply(conv); got.Sentences[0].Target != "表 5. 新译文。" || got.Table == nil || got.Table.Status != "running" {
		t.Fatalf("conversion update lost the caption: %+v %+v", got, got.Table)
	}
}

// A chapter request after a finished reparse keeps finished conversions.
func TestChapterRequestDoesNotRedoFinishedConversions(t *testing.T) {
	s, _, m := formulaFixture(t)
	table := m.Blocks[1]
	saveCompleteTable(t, s, table)
	if _, err := s.translation.submitTranslation(translationRequest{document: "doc", chapter: &PageRange{1, 1}}); err != nil {
		t.Fatal(err)
	}
	if row := conversionStatus(t, s, table); row.Status != "complete" || row.TableMarkdown != tableResult {
		t.Fatalf("chapter request redid a finished conversion: %+v", row)
	}
}

// Chapter text retranslation leaves local image results untouched.
func TestChapterRetranslationKeepsCaptionedTable(t *testing.T) {
	s, _, m := formulaFixture(t)
	table := m.Blocks[1]
	saveCompleteTable(t, s, table)
	if _, err := s.Store.DB.Exec("UPDATE documents SET by_chapter=1"); err != nil {
		t.Fatal(err)
	}
	_, err := s.translation.submitTranslation(translationRequest{document: "doc", chapter: &PageRange{1, 1}, replace: true})
	if err != nil {
		t.Fatal(err)
	}
	if row := conversionStatus(t, s, table); row.Status != "complete" || row.TableMarkdown != tableResult {
		t.Fatalf("captioned table reset: %+v", row)
	}
}

// Only image-queue saves replace the conversion stage; a text lane save that
// carries an old copy leaves it alone.
func TestLaneSaveKeepsConversionStage(t *testing.T) {
	current := Processing{LayoutRevision: "new-scan", Converting: &ProcessingStage{Status: "running"}, ConversionsDone: 3, ConversionsTotal: 4}
	lane := Processing{LayoutRevision: "old-scan", Status: "running", Converting: &ProcessingStage{Status: "waiting"}}
	if got := mergeProcessing(current, lane, translationProgress); got.Converting.Status != "running" || got.ConversionsDone != 3 || got.LayoutRevision != "new-scan" {
		t.Fatalf("lane save replaced the conversion stage: %+v", got.Converting)
	}
	queue := Processing{Converting: &ProcessingStage{Status: "complete"}, ConversionsDone: 4, ConversionsTotal: 4}
	if got := mergeProcessing(current, queue, conversionProgress); got.Converting.Status != "complete" || got.ConversionsDone != 4 {
		t.Fatalf("image queue save dropped: %+v", got.Converting)
	}
}

// Asking again while a conversion runs does not start a second inference request.
func TestConversionRequestKeepsRunningRow(t *testing.T) {
	s, _, m := formulaFixture(t)
	if err := s.processing.queueConversions("doc", []PDFBlock{m.Blocks[1]}, true); err != nil {
		t.Fatal(err)
	}
	if _, _, _, ok := s.processing.claimConversion(t.Context()); !ok {
		t.Fatal("not claimed")
	}
	if w := request(t, s, "POST", "/api/documents/doc/conversions", strings.NewReader(`{"blockId":"p1-b2"}`)); w.Code != 202 {
		t.Fatalf("%d %s", w.Code, w.Body.String())
	}
	if row := conversionStatus(t, s, m.Blocks[1]); row.Status != "running" {
		t.Fatalf("running conversion reset: %+v", row)
	}
	if _, _, _, ok := s.processing.claimConversion(t.Context()); ok {
		t.Fatal("running conversion claimed twice")
	}
}

// An image-queue save built from an older read merges its stage into the
// current record instead of overwriting text lane progress saved meanwhile.
func TestConversionStageSaveKeepsLaneProgress(t *testing.T) {
	s, p, _ := formulaFixture(t)
	stale, err := s.Store.processing("doc")
	if err != nil {
		t.Fatal(err)
	}
	p.Status, p.TranslationsDone, p.TranslationsTotal = "running", 5, 9
	if err = s.Store.updateProcessing(p, translationProgress); err != nil {
		t.Fatal(err)
	}
	stale.Converting = &ProcessingStage{Status: "running"}
	if err = s.Store.updateProcessing(stale, conversionProgress); err != nil {
		t.Fatal(err)
	}
	got, _ := s.Store.processing("doc")
	if got.TranslationsDone != 5 || got.Converting == nil || got.Converting.Status != "running" {
		t.Fatalf("stage save overwrote lane progress: done=%d converting=%+v", got.TranslationsDone, got.Converting)
	}
}

func TestConversionRowsKeepSentenceArray(t *testing.T) {
	s, _, m := formulaFixture(t)
	formula := m.Blocks[0]
	if err := s.processing.queueConversions("doc", []PDFBlock{formula}, true); err != nil {
		t.Fatal(err)
	}
	conv, _ := conversionItem(formula)
	var body string
	if err := s.Store.DB.QueryRow("SELECT body FROM translations WHERE document_id='doc' AND block_id=? AND source_hash=?", formula.ID, conv.SourceHash).Scan(&body); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(body, `"sentences":[]`) {
		t.Fatalf("stored row: %s", body)
	}
}

// A full retranslation snapshots finished conversions into
// translation_previous, and the reader prefers that snapshot while the row is
// redone. Once the conversion completes again the new result is shown.
func TestCompletedConversionReplacesPreviousSnapshot(t *testing.T) {
	s, _, m := formulaFixture(t)
	formula := m.Blocks[0]
	conv, _ := conversionItem(formula)
	conv.Status, conv.FormulaMarkdown = "complete", "$$old$$"
	if err := s.processing.saveConversionRow("doc", conv); err != nil {
		t.Fatal(err)
	}
	// The copy retranslation.go makes before a full retranslation.
	if _, err := s.Store.DB.Exec(`INSERT INTO translation_previous(document_id,block_id,source_hash,body)
SELECT document_id,block_id,source_hash,body FROM translations WHERE document_id='doc' AND status='complete'`); err != nil {
		t.Fatal(err)
	}
	if err := s.processing.queueConversions("doc", []PDFBlock{formula}, true); err != nil {
		t.Fatal(err)
	}
	conv.FormulaMarkdown = "$$new$$"
	if err := s.processing.saveConversionRow("doc", conv); err != nil {
		t.Fatal(err)
	}
	shown, err := s.visibleTranslations("doc", m)
	if err != nil {
		t.Fatal(err)
	}
	if shown[0].FormulaMarkdown != "$$new$$" {
		t.Fatalf("reader still shows the snapshot: %q", shown[0].FormulaMarkdown)
	}
}

// A captioned table converted before its caption is translated still reaches
// the command line text and the Markdown export.
func TestConvertedTableOutputBeforeCaption(t *testing.T) {
	s, _, m := formulaFixture(t)
	conv, _ := conversionItem(m.Blocks[1])
	conv.Status, conv.TableMarkdown = "complete", tableResult
	if err := s.processing.saveConversionRow("doc", conv); err != nil {
		t.Fatal(err)
	}
	w := request(t, s, "GET", "/api/documents/doc/text?side=translation", nil)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `| A |`) {
		t.Fatalf("text: %d %s", w.Code, w.Body.String())
	}
	w = request(t, s, "GET", "/api/documents/doc/translations/export", nil)
	if w.Code != 200 || !strings.Contains(w.Body.String(), "| A |") {
		t.Fatalf("export: %d %s", w.Code, w.Body.String())
	}
}

// conversionCounts counts requested conversions in composed entries: formula
// and captionless table entries are conversion rows, a captioned table carries
// its conversion in Table.
func conversionCounts(items []TranslationBlock) (done, total int) {
	for _, item := range items {
		status := ""
		switch {
		case item.OCRStatus != "":
			status = item.OCRStatus
		case item.Conversion != "":
			status = item.Status
		case item.Table != nil:
			status = item.Table.Status
		default:
			continue
		}
		switch status {
		case "", "idle":
			continue
		case "complete":
			done++
		}
		total++
	}
	return done, total
}

func TestConversionProgressMatchesOnlyCurrentImages(t *testing.T) {
	s, p, m := formulaFixture(t)
	saveCompleteTable(t, s, m.Blocks[1])
	old, _ := conversionItem(m.Blocks[0])
	old.Status = "complete"
	if err := s.processing.saveConversionRow("doc", old); err != nil {
		t.Fatal(err)
	}
	m.Blocks[0].Text = "updated formula"
	current, _ := conversionItem(m.Blocks[0])
	current.Status = "failed"
	if err := s.processing.saveConversionRow("doc", current); err != nil {
		t.Fatal(err)
	}
	if err := s.processing.conversionProgress(&p, m); err != nil {
		t.Fatal(err)
	}
	if p.ConversionsDone != 1 || p.ConversionsTotal != 2 || p.Converting == nil || p.Converting.Detail != "部分内容识别失败" {
		t.Fatal(p)
	}
}
