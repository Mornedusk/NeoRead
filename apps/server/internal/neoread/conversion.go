package neoread

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// Image conversions are their own work unit: one row per block image, written
// only by the image queue. Text rows (prose and captions) are translated by the
// text queue, so neither can overwrite the other and a captioned table needs no
// shared record.
const (
	conversionFormula = "formula"
	conversionTable   = "table"
	conversionOCR     = "ocr"
)

// conversionWork names a block's image work and the source its row is keyed by.
func conversionWork(b PDFBlock) (kind, source string, ok bool) {
	switch {
	case b.OCR && b.Image != "" && !isImageAsset(b):
		return conversionOCR, "ocr-image:v1:" + b.Image, true
	case isFormula(b) && b.Image != "":
		return conversionFormula, "formula-image:v1:" + b.Image + ":" + b.Text, true
	case isTable(b):
		return conversionTable, "table-image:v1:" + b.Image + ":" + b.Text, true
	}
	return "", "", false
}

// conversionItem is the row for a block's image work when nothing is stored.
func conversionItem(b PDFBlock) (TranslationBlock, bool) {
	kind, source, ok := conversionWork(b)
	if !ok {
		return TranslationBlock{}, false
	}
	return TranslationBlock{BlockID: b.ID, SourceHash: translationHash(source), Status: "idle", Conversion: kind, Sentences: []TranslationSentence{}}, true
}

// composeBlock returns the reader's view of one block: its text or formula row
// with any table conversion attached. Rows are keyed by source hash, so a
// captioned table's caption and conversion never collide.
func composeBlock(block PDFBlock, item TranslationBlock, rows map[string]TranslationBlock) TranslationBlock {
	out := item
	if kind, source, ok := conversionWork(block); ok && (kind == conversionTable || kind == conversionOCR) {
		if row, found := rows[translationHash(source)]; found && row.Conversion != "" {
			if kind == conversionOCR {
				out.OCRText, out.OCRStatus = row.OCRText, row.Status
				return out
			}
			table := &TableConversion{Source: source, Status: row.Status, Error: row.Error, Markdown: row.TableMarkdown}
			if translationSource(block) == "" {
				// A captionless table's record is only its conversion.
				out = row
			}
			out.Table = table
		}
	}
	return out
}

// blockComposer keeps the latest text and conversion rows of each block so a
// streamed update of either row is sent as the block's complete entry.
type blockComposer struct {
	blocks map[string]PDFBlock
	texts  map[string]TranslationBlock
	rows   map[string]map[string]TranslationBlock
}

func newBlockComposer(m translationInput, snapshot []TranslationBlock) *blockComposer {
	c := &blockComposer{blocks: map[string]PDFBlock{}, texts: map[string]TranslationBlock{}, rows: map[string]map[string]TranslationBlock{}}
	layout, ok := m.(layoutManifest)
	if !ok {
		return c
	}
	for _, b := range layout.Blocks {
		c.blocks[b.ID] = b
	}
	for _, item := range snapshot {
		b, known := c.blocks[item.BlockID]
		if !known {
			continue
		}
		kind, source, has := conversionWork(b)
		table := item.Table
		item.Table = nil
		if item.Conversion != "" {
			c.row(item)
			continue
		}
		c.texts[item.BlockID] = item
		if has && kind == conversionOCR && item.OCRStatus != "" {
			c.row(TranslationBlock{BlockID: b.ID, SourceHash: translationHash(source), Status: item.OCRStatus, OCRText: item.OCRText, Conversion: kind})
		}
		if has && table != nil {
			c.row(TranslationBlock{BlockID: b.ID, SourceHash: translationHash(source), Status: table.Status, Error: table.Error, TableMarkdown: table.Markdown, Conversion: kind})
		}
	}
	return c
}

func (c *blockComposer) row(t TranslationBlock) {
	if c.rows[t.BlockID] == nil {
		c.rows[t.BlockID] = map[string]TranslationBlock{}
	}
	c.rows[t.BlockID][t.SourceHash] = t
}

// apply records one saved row and returns the block's composed entry.
func (c *blockComposer) apply(t TranslationBlock) TranslationBlock {
	b, known := c.blocks[t.BlockID]
	if !known {
		return t
	}
	t.Table = nil
	if t.Conversion == "" {
		c.texts[t.BlockID] = t
	} else {
		c.row(t)
	}
	base, hasText := c.texts[t.BlockID]
	if !hasText {
		// A formula or captionless table has no text row; its conversion is the entry.
		base, _ = conversionItem(b)
		if row, ok := c.rows[t.BlockID][base.SourceHash]; ok {
			base = row
		}
	}
	return composeBlock(b, base, c.rows[t.BlockID])
}

// conversionCounts counts requested conversions in composed entries: formula
// and captionless table entries are conversion rows, a captioned table carries
// its conversion in Table.
func conversionCounts(items []TranslationBlock) (done, total int) {
	done, _, total = conversionProgress(items)
	return done, total
}

// conversionProgress also counts failed conversions, which wait for a manual
// retry and so settle the stage like finished ones.
func conversionProgress(items []TranslationBlock) (done, failed, total int) {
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
		case "failed":
			failed++
		}
		total++
	}
	return done, failed, total
}

// Admit a layout in one transaction. An explicit request can redo a
// finished crop or promote pending work, but never reset a running crop.
func (s *processingService) queueConversions(documentID string, blocks []PDFBlock, explicit bool) error {
	s.feed.mu.Lock()
	defer s.feed.mu.Unlock()
	tx, err := s.Store.DB.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var queued []TranslationBlock
	for _, b := range blocks {
		item, ok := conversionItem(b)
		if !ok {
			continue
		}
		item.Status = "pending"
		if explicit {
			item.Priority = 1
		}
		result, err := tx.Exec(`INSERT INTO translations(document_id,block_id,source_hash,status,body,priority)
 VALUES(?,?,?,'pending',?,?)
 ON CONFLICT(document_id,block_id,source_hash) DO UPDATE SET status='pending',body=excluded.body,priority=excluded.priority
 WHERE translations.status='idle' OR (excluded.priority=1 AND translations.status!='running')`, documentID, item.BlockID, item.SourceHash, jsonText(item), item.Priority)
		if err != nil {
			return err
		}
		if n, err := result.RowsAffected(); err != nil {
			return err
		} else if n == 1 {
			queued = append(queued, item)
		}
	}
	if err = tx.Commit(); err != nil {
		return err
	}
	for _, item := range queued {
		s.feed.publishTranslation(documentID, item)
	}
	return nil
}

// saveConversionRow writes only this conversion row: text rows are never read
// or rewritten, so no merge with the caption is needed. A completed row
// replaces the snapshot a retranslation kept, as saveTranslation does, or the
// reader would go on showing the old result.
func (s *processingService) saveConversionRow(documentID string, t TranslationBlock) error {
	s.feed.mu.Lock()
	defer s.feed.mu.Unlock()
	// The reader reads an entry's sentences unguarded: keep them an array.
	t.Sentences, t.Table = []TranslationSentence{}, nil
	body, err := json.Marshal(t)
	if err != nil {
		return err
	}
	tx, err := s.Store.DB.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err = tx.Exec(`INSERT INTO translations(document_id,block_id,source_hash,status,body,priority) VALUES(?,?,?,?,?,?)
ON CONFLICT(document_id,block_id,source_hash) DO UPDATE SET status=excluded.status,body=excluded.body,priority=excluded.priority`, documentID, t.BlockID, t.SourceHash, t.Status, string(body), t.Priority); err != nil {
		return err
	}
	if t.Status == "complete" {
		if t.Conversion == conversionOCR {
			// The manifest is immutable, so its timestamp cannot invalidate an earlier text index.
			if _, err = tx.Exec("DELETE FROM document_corpora WHERE document_id=?", documentID); err != nil {
				return err
			}
		}
		if _, err = tx.Exec("DELETE FROM translation_previous WHERE document_id=? AND block_id=? AND source_hash=?", documentID, t.BlockID, t.SourceHash); err != nil {
			return err
		}
	}
	if err = tx.Commit(); err != nil {
		return err
	}
	s.feed.publishTranslation(documentID, t)
	return nil
}

const conversionCandidates = `SELECT t.priority,t.rowid,t.document_id,t.body FROM translations t JOIN documents d ON d.id=t.document_id
WHERE t.status='pending' AND d.deleted_at='' AND json_extract(t.body,'$.conversion') IN (?,?,?)
`
const conversionOrder = " ORDER BY t.priority DESC, t.rowid LIMIT 1"

// Explicit requests take priority. Text translation preferences and provider
// availability have no bearing on this local queue.
func (s *processingService) claimConversion(ctx context.Context) (string, PDFBlock, TranslationBlock, bool) {
	s.feed.mu.Lock()
	defer s.feed.mu.Unlock()
	layouts := map[string][]PDFBlock{}
	// Release the DB connection before reading the layout (which may itself
	// query OCR rows). Only seek past an entry when it cannot be claimed.
	var priority, rowID int64
	for ctx.Err() == nil {
		query := conversionCandidates
		args := []any{conversionFormula, conversionTable, conversionOCR}
		if rowID != 0 {
			query += " AND (t.priority < ? OR (t.priority = ? AND t.rowid > ?))"
			args = append(args, priority, priority, rowID)
		}
		var doc, raw string
		if err := s.Store.DB.QueryRowContext(ctx, query+conversionOrder, args...).Scan(&priority, &rowID, &doc, &raw); err != nil {
			break
		}
		var row TranslationBlock
		if json.Unmarshal([]byte(raw), &row) != nil {
			continue
		}
		blocks, read := layouts[doc]
		if !read {
			// A document without a readable layout keeps its rows for later.
			if m, err := s.readLayout(doc); err == nil {
				blocks = m.Blocks
			}
			layouts[doc] = blocks
		}
		if blocks == nil {
			continue
		}
		var block PDFBlock
		kind := ""
		for _, b := range blocks {
			if b.ID != row.BlockID {
				continue
			}
			if k, source, has := conversionWork(b); has && translationHash(source) == row.SourceHash {
				block, kind = b, k
				break
			}
		}
		if kind == "" {
			// Reparsed away: retire it instead of retrying it every pass.
			_, _ = s.Store.DB.Exec("UPDATE translations SET status='idle',body=json_set(body,'$.status','idle') WHERE document_id=? AND block_id=? AND source_hash=? AND status='pending'", doc, row.BlockID, row.SourceHash)
			continue
		}
		row.Status, row.Conversion = "running", kind
		body, _ := json.Marshal(row)
		result, err := s.Store.DB.Exec("UPDATE translations SET status='running',body=? WHERE document_id=? AND block_id=? AND source_hash=? AND status='pending'", string(body), doc, row.BlockID, row.SourceHash)
		if err != nil {
			continue
		}
		if n, _ := result.RowsAffected(); n != 1 {
			continue
		}
		return doc, block, row, true
	}
	return "", PDFBlock{}, TranslationBlock{}, false
}

// Feed the single GPU slot continuously while there is work.
func (s *processingService) conversionWorker(ctx context.Context) {
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	for ctx.Err() == nil {
		doc, block, row, ok := s.claimConversion(ctx)
		if ok {
			s.convertImage(ctx, doc, block, row)
			continue
		}
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
	}
}

func (s *processingService) recognizeCrop(ctx context.Context, b PDFBlock, crop []byte, ready func()) (string, error) {
	switch {
	case b.OCR && !isImageAsset(b):
		return s.vision.RecognizeText(ctx, crop, ready)
	case isTable(b):
		return s.vision.RecognizeTable(ctx, crop, ready)
	default:
		return s.vision.RecognizeFormula(ctx, crop, b.Text, b.Label == "display_formula", ready)
	}
}

func (s *processingService) convertImage(ctx context.Context, documentID string, b PDFBlock, row TranslationBlock) {
	started := time.Now()
	s.diagnosticEvent(slog.LevelInfo, "paddle_vl.recognition_start", "documentId", documentID, "blockId", b.ID, "phase", row.Conversion)
	image, callErr := os.ReadFile(filepath.Join(s.analysisDir(documentID), b.Image))
	var markdown string
	reason := "image_missing"
	if callErr == nil {
		reason = "local_inference"
		markdown, callErr = s.recognizeCrop(ctx, b, image, func() {
			s.queue.mu.Lock()
			defer s.queue.mu.Unlock()
			if p, err := s.Store.processing(documentID); err == nil && (p.Converting == nil || p.Converting.Status != "running") {
				p.Converting = &ProcessingStage{Status: "running", Detail: "本地识别文字、公式与表格"}
				p.convertingUpdate = true
				_ = s.Store.saveProcessing(p)
			}
		})
		if callErr != nil && strings.Contains(callErr.Error(), "未返回完整") {
			reason = "invalid_result"
		}
	}
	status, message := "complete", ""
	switch {
	case ctx.Err() != nil:
		status, reason = "pending", "canceled"
	case callErr != nil:
		status, message = "failed", callErr.Error()
	default:
		reason = ""
	}
	row.Status, row.Error, row.FormulaMarkdown, row.TableMarkdown = status, message, "", ""
	if status == "complete" {
		switch row.Conversion {
		case conversionOCR:
			row.OCRText = markdown
		case conversionTable:
			row.TableMarkdown = markdown
		default:
			row.FormulaMarkdown = markdown
		}
	}
	level := slog.LevelInfo
	if err := s.saveConversionRow(documentID, row); err != nil {
		status, reason = "failed", "save_failed"
	}
	if status == "failed" {
		level = slog.LevelError
	}
	s.diagnosticEvent(level, "paddle_vl.recognition_finish", "documentId", documentID, "blockId", b.ID, "phase", row.Conversion, "durationMs", time.Since(started).Milliseconds(), "status", status, "reasonCode", reason)
	if ctx.Err() == nil {
		if m, err := s.readLayout(documentID); err == nil {
			s.updateConversionProgress(documentID, m, status == "complete" && row.Conversion == conversionOCR)
		}
	}
}

func (s *processingService) refreshConversions(documentID string, m layoutManifest) {
	s.updateConversionProgress(documentID, m, false)
}

func (s *processingService) updateConversionProgress(documentID string, m layoutManifest, scanChanged bool) {
	s.queue.mu.Lock()
	defer s.queue.mu.Unlock()
	p, err := s.Store.processing(documentID)
	if err == nil {
		err = s.conversionProgress(&p, m)
	}
	if err == nil {
		p.convertingUpdate = true
		p.scanTextChanged = scanChanged
		err = s.Store.saveProcessing(p)
		if err == nil && p.Converting != nil && p.Converting.Status == "complete" && hasScanText(m) {
			err = s.Store.queueDocumentCorpus(documentID)
		}
	}
	if err != nil {
		s.diagnosticEvent(slog.LevelError, "paddle_vl.progress_failed", "documentId", documentID)
	}
}

func (s *processingService) conversionProgress(p *Processing, m layoutManifest) error {
	items, err := s.translations(p.DocumentID, m)
	if err != nil {
		return err
	}
	done, failed, total := conversionProgress(items)
	p.ConversionsDone, p.ConversionsTotal = done, total
	switch {
	case total == 0:
		p.Converting = nil
	case done+failed < total:
		if p.Converting == nil || p.Converting.Status != "running" {
			p.Converting = &ProcessingStage{Status: "queued", Detail: "等待本地识别"}
		}
	case failed > 0:
		p.Converting = &ProcessingStage{Status: "complete", Detail: "部分内容识别失败"}
	default:
		p.Converting = &ProcessingStage{Status: "complete", Detail: "本地识别完成"}
	}
	return nil
}

// recoverConversions returns interrupted conversions to the queue at start-up.
func (s *processingService) recoverConversions() {
	s.feed.mu.Lock()
	defer s.feed.mu.Unlock()
	rows, err := s.Store.DB.Query("SELECT document_id, body FROM translations WHERE status='running' AND json_extract(body,'$.conversion') IN (?,?,?)", conversionFormula, conversionTable, conversionOCR)
	if err != nil {
		return
	}
	type row struct{ doc, body string }
	var found []row
	for rows.Next() {
		var r row
		if rows.Scan(&r.doc, &r.body) == nil {
			found = append(found, r)
		}
	}
	rows.Close()
	for _, r := range found {
		var t TranslationBlock
		if json.Unmarshal([]byte(r.body), &t) != nil {
			continue
		}
		t.Status, t.Error = "pending", ""
		t.FormulaMarkdown, t.TableMarkdown = "", ""
		body, _ := json.Marshal(t)
		_, _ = s.Store.DB.Exec("UPDATE translations SET status='pending',body=? WHERE document_id=? AND block_id=? AND source_hash=? AND status='running'", string(body), r.doc, t.BlockID, t.SourceHash)
	}
}

// requestConversions queues one block's image work immediately: it neither
// starts nor waits for a translation run, and it leaves text rows untouched.
func (s *processingService) requestConversions(w http.ResponseWriter, r *http.Request) {
	d, err := s.Store.Document(r.PathValue("id"))
	if err != nil || d.Type != "pdf" || d.DeletedAt != "" {
		fail(w, 404, "文档不存在")
		return
	}
	var req struct {
		BlockID string `json:"blockId"`
	}
	if !decode(w, r, &req) {
		return
	}
	if strings.TrimSpace(req.BlockID) == "" {
		fail(w, 400, "转换需要指定段落")
		return
	}
	m, err := s.readLayout(d.ID)
	if err != nil {
		fail(w, 409, "正文仍在解析中")
		return
	}
	var block PDFBlock
	found := false
	for _, b := range m.Blocks {
		if b.ID == req.BlockID {
			block, found = b, true
			break
		}
	}
	if !found {
		fail(w, 404, "没有可转换的段落")
		return
	}
	if _, _, ok := conversionWork(block); !ok {
		fail(w, 409, "该段落没有可转换的图片")
		return
	}
	if err = s.queueConversions(d.ID, []PDFBlock{block}, true); err != nil {
		fail(w, 500, "无法保存转换任务")
		return
	}
	s.refreshConversions(d.ID, m)
	s.diagnosticEvent(slog.LevelInfo, "translation.conversion_queued", "documentId", d.ID, "blockId", block.ID)
	respond(w, 202, map[string]bool{"queued": true})
}

func hasScanText(m layoutManifest) bool {
	for _, b := range m.Blocks {
		if b.OCR && b.Text != "" {
			return true
		}
	}
	return false
}

// The conversion row is the single durable copy. Project it onto the matching
// immutable crop when reading, without rewriting a book manifest per block.
func (s *documentAccess) applyScanText(doc string, blocks []PDFBlock) error {
	var scans map[string]*PDFBlock
	for i := range blocks {
		b := &blocks[i]
		if !b.OCR || b.Image == "" {
			continue
		}
		if kind, source, ok := conversionWork(*b); ok && kind == conversionOCR {
			if scans == nil {
				scans = make(map[string]*PDFBlock)
			}
			scans[translationHash(source)] = b
		}
	}
	if len(scans) == 0 {
		return nil
	}
	rows, err := s.Store.DB.Query("SELECT source_hash,json_extract(body,'$.ocrText') FROM translations WHERE document_id=? AND status='complete' AND json_extract(body,'$.conversion')=?", doc, conversionOCR)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var hash, text string
		if err = rows.Scan(&hash, &text); err != nil {
			return err
		}
		if b := scans[hash]; b != nil {
			b.Text = text
			b.OCRLines = []pdfOCRLine{{Text: text, Bounds: b.Bounds}}
		}
	}
	return rows.Err()
}
