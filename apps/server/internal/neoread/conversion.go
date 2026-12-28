package neoread

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"neoread.local/server/internal/vision"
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

// Admit a layout in one transaction. An explicit request can redo a
// finished crop or promote pending work, but never reset a running crop.
func (s *processingService) queueConversionsLocked(documentID string, blocks []PDFBlock, explicit bool) error {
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
	s.translation.publishChanges(documentID, queued)
	return nil
}

// A result and the aggregate counters have one commit point.
func (s *processingService) finishConversion(doc string, claim conversionClaim, row TranslationBlock) error {
	return s.withConversion(doc, claim, func(m layoutManifest, b PDFBlock) error {
		err := s.reconcileConversionsLocked(doc, m, func(tx *sql.Tx, p *Processing) error {
			if row.Status == "pending" {
				p.Converting = nil
			}
			if err := writeConversionRow(tx, doc, row); err != nil {
				return err
			}
			if row.Conversion != conversionOCR || row.Status == "pending" {
				return nil
			}
			replace, requested := p.deferredOCR[b.ID]
			delete(p.deferredOCR, b.ID)
			b = b.withOCR(row)
			if para := b.translationParagraph(); para.Source != "" && (requested || p.Retranslating || slices.Contains(p.TranslationBlocks, b.ID)) {
				rows, err := loadTranslationRows(tx, doc, []string{b.ID}, false)
				if err != nil {
					return err
				}
				var plan translationPlan
				plan.enqueueText(para, rows.current[translationKey{para.BlockID, para.SourceHash}], replace || p.Retranslating)
				if err := plan.writeRows(tx, doc); err != nil {
					return err
				}
			}
			if p.WaitReason == ocrWait(row.BlockID) && p.Translating != nil && p.Translating.Status == "waiting" {
				*p = mergeProcessing(*p, *p, wakeWaiting)
			}
			return nil
		})
		if err == nil {
			s.translation.publishChanges(doc, []TranslationBlock{row})
		}
		return err
	})
}

func writeConversionRow(tx *sql.Tx, documentID string, t TranslationBlock) error {
	// The reader reads an entry's sentences unguarded: keep them an array.
	t.Sentences, t.Table = []TranslationSentence{}, nil
	body, err := json.Marshal(t)
	if err != nil {
		return err
	}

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

	return nil
}

const conversionCandidates = `SELECT t.priority,t.rowid,t.document_id,t.body FROM translations t JOIN documents d ON d.id=t.document_id
WHERE t.status='pending' AND d.deleted_at='' AND json_extract(t.body,'$.conversion') IN (?,?,?)
`
const conversionOrder = " ORDER BY t.priority DESC, t.rowid LIMIT 1"

// Explicit requests take priority. Text translation preferences and provider
// availability have no bearing on this local queue.
func (s *processingService) claimConversion(ctx context.Context) (string, PDFBlock, conversionClaim, bool) {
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
		if b, claim, ok := s.claimCandidate(doc, row); ok {
			return doc, b, claim, true
		}
	}
	return "", PDFBlock{}, conversionClaim{}, false
}

type conversionClaim struct {
	TranslationBlock
	generation, token string
}

// A reparse changes the manifest run even when the crop has the same key.
// An incremental book batch or an OCR text revision does not.
func conversionSource(m layoutManifest, row TranslationBlock) (PDFBlock, bool) {
	for _, b := range m.Blocks {
		if b.ID == row.BlockID {
			item, ok := conversionItem(b)
			if ok && item.SourceHash == row.SourceHash && item.Conversion == row.Conversion {
				return b, true
			}
		}
	}
	return PDFBlock{}, false
}
func (s *processingService) claimCandidate(doc string, row TranslationBlock) (PDFBlock, conversionClaim, bool) {
	defer s.Store.processingLocks.lock(doc)()
	m, err := s.cachedLayout(doc)
	if err != nil {
		return PDFBlock{}, conversionClaim{}, false
	}
	block, valid := conversionSource(m, row)
	if !valid {
		_, _ = s.Store.DB.Exec("UPDATE translations SET status='idle',body=json_set(body,'$.status','idle') WHERE document_id=? AND block_id=? AND source_hash=? AND status='pending'", doc, row.BlockID, row.SourceHash)
		return PDFBlock{}, conversionClaim{}, false
	}
	row.Status = "running"
	claim := conversionClaim{row, m.Run, id()}
	result, err := s.Store.DB.Exec("UPDATE translations SET status='running',body=json_set(body,'$.status','running','$.claim',?) WHERE document_id=? AND block_id=? AND source_hash=? AND status='pending'", claim.token, doc, row.BlockID, row.SourceHash)
	if err != nil {
		return PDFBlock{}, conversionClaim{}, false
	}
	if n, _ := result.RowsAffected(); n != 1 {
		return PDFBlock{}, conversionClaim{}, false
	}
	s.translation.publishChanges(doc, []TranslationBlock{row})
	return block, claim, true
}

var errStaleConversion = errors.New("superseded conversion")

func (s *processingService) withConversion(doc string, claim conversionClaim, apply func(layoutManifest, PDFBlock) error) error {
	defer s.Store.processingLocks.lock(doc)()
	m, err := s.cachedLayout(doc)
	if err != nil {
		return err
	}
	b, ok := conversionSource(m, claim.TranslationBlock)
	if !ok || m.Run != claim.generation {
		return errStaleConversion
	}
	var current bool
	err = s.Store.DB.QueryRow("SELECT EXISTS(SELECT 1 FROM translations WHERE document_id=? AND block_id=? AND source_hash=? AND status='running' AND json_extract(body,'$.claim')=?)", doc, claim.BlockID, claim.SourceHash, claim.token).Scan(&current)
	if err != nil {
		return err
	}
	if !current {
		return errStaleConversion
	}
	return apply(m, b)
}

func (s *processingService) conversionReady(doc string, claim conversionClaim) error {
	return s.withConversion(doc, claim, func(_ layoutManifest, _ PDFBlock) error {
		p, err := s.Store.processing(doc)
		if err != nil {
			return err
		}
		p.Converting = &ProcessingStage{Status: "running", Detail: "本地识别文字、公式与表格"}
		return s.Store.updateProcessingLocked(p, conversionProgress)
	})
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

func (s *processingService) convertImage(ctx context.Context, documentID string, b PDFBlock, claim conversionClaim) {
	row := claim.TranslationBlock
	started := time.Now()
	s.diagnosticEvent(slog.LevelInfo, "paddle_vl.recognition_start", "documentId", documentID, "blockId", b.ID, "phase", row.Conversion)
	image, callErr := os.ReadFile(filepath.Join(s.analysisDir(documentID), b.Image))
	var markdown string
	reason := "image_missing"
	var stats vision.Metrics
	attempts := 0
	if callErr == nil {
		ready := func() {
			if err := s.conversionReady(documentID, claim); err != nil && !errors.Is(err, errStaleConversion) {
				s.diagnosticEvent(slog.LevelError, "paddle_vl.progress_failed", "documentId", documentID)
			}
		}
		for attempts < 3 && ctx.Err() == nil {
			attempts++
			stats = vision.Metrics{DocumentID: documentID, BlockID: b.ID, Attempt: attempts}
			markdown, callErr = s.recognizeCrop(vision.WithMetrics(ctx, &stats), b, image, ready)
			reason = vision.ErrorCode(callErr)
			if !vision.Retryable(callErr) || attempts == 3 {
				break
			}
			delay := time.Duration(attempts) * 250 * time.Millisecond
			s.diagnosticEvent(slog.LevelWarn, "paddle_vl.retry", "documentId", documentID, "blockId", b.ID, "attempt", attempts, "reasonCode", reason, "delayMs", delay.Milliseconds())
			select {
			case <-ctx.Done():
			case <-time.After(delay):
			}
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
	err := s.finishConversion(documentID, claim, row)
	if errors.Is(err, errStaleConversion) {
		status, reason = "canceled", "superseded"
	} else if err != nil {
		status, reason = "failed", "save_failed"
	}
	if status == "failed" {
		level = slog.LevelError
	}
	s.diagnosticEvent(level, "paddle_vl.recognition_finish", "documentId", documentID, "blockId", b.ID, "phase", row.Conversion, "durationMs", time.Since(started).Milliseconds(), "status", status, "reasonCode", reason, "attempts", attempts, "finishReason", stats.FinishReason, "usage", stats.Usage())
}

// Reconcile a publication or a recovered queue against exact current source
// keys. The caller holds only this document's lock. Any accompanying state
// transition and the resulting counters commit together.
func (s *processingService) reconcileConversionsLocked(doc string, m layoutManifest, transition func(*sql.Tx, *Processing) error) error {
	p, err := s.Store.processing(doc)
	if err != nil {
		return err
	}
	tx, err := s.Store.DB.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	wasComplete := p.Converting != nil && p.Converting.Status == "complete"
	if transition != nil {
		if err = transition(tx, &p); err != nil {
			return err
		}
	}
	if err = readConversionProgress(tx, &p, m); err != nil {
		return err
	}
	if err = writeProcessing(tx, p); err != nil {
		return err
	}
	if err = tx.Commit(); err != nil {
		return err
	}
	s.Store.recordProcessing(p, nil)
	if !wasComplete && p.Converting != nil && p.Converting.Status == "complete" && hasOCRCrops(m) {
		if err := s.Store.queueDocumentCorpus(doc); err != nil {
			s.diagnosticEvent(slog.LevelError, "paddle_vl.progress_failed", "documentId", doc, "phase", "corpus")
		}
	}
	return nil
}

const conversionProgressSQL = `SELECT
 count(*) FILTER (WHERE t.status='complete'),count(*) FILTER (WHERE t.status='failed'),count(*)
 FROM json_each(?) k CROSS JOIN translations t
 WHERE t.document_id=? AND t.block_id=json_extract(k.value,'$[0]') AND t.source_hash=json_extract(k.value,'$[1]')
 AND t.status NOT IN ('idle','')`

func waitingForLayout() *ProcessingStage {
	return &ProcessingStage{Status: "waiting", Detail: "等待后续版面"}
}

func (s *processingService) conversionProgress(p *Processing, m layoutManifest) error {
	return readConversionProgress(s.Store.DB, p, m)
}

type conversionReader interface{ QueryRow(string, ...any) *sql.Row }

func readConversionProgress(db conversionReader, p *Processing, m layoutManifest) error {
	// The manifest defines the current source hashes. Older revisions and
	// captions can share a block ID, so count only exact conversion keys.
	var keys [][2]string
	for _, block := range m.Blocks {
		if item, ok := conversionItem(block); ok {
			keys = append(keys, [2]string{block.ID, item.SourceHash})
		}
	}
	var done, failed, total int
	if len(keys) > 0 {
		if err := db.QueryRow(conversionProgressSQL, jsonText(keys), p.DocumentID).Scan(&done, &failed, &total); err != nil {
			return err
		}
	}
	p.ConversionsDone, p.ConversionsTotal = done, total
	switch {
	case total == 0:
		p.Converting = nil
	case done+failed < total:
		if p.Converting == nil || p.Converting.Status != "running" {
			p.Converting = &ProcessingStage{Status: "queued", Detail: "等待本地识别"}
		}
	default:
		var layoutStatus string
		if err := db.QueryRow("SELECT CASE WHEN d.by_chapter=1 THEN COALESCE(j.status,'') ELSE '' END FROM documents d LEFT JOIN book_layout_jobs j ON j.document_id=d.id WHERE d.id=?", p.DocumentID).Scan(&layoutStatus); err != nil {
			return err
		}
		switch {
		case bookLayoutActive(layoutStatus):
			p.Converting = waitingForLayout()
		case failed > 0:
			p.Converting = &ProcessingStage{Status: "complete", Detail: "部分内容识别失败"}
		default:
			p.Converting = &ProcessingStage{Status: "complete", Detail: "本地识别完成"}
		}
	}
	return nil
}

// Include settled rows: a crash may have happened after the last result or
// layout seal, leaving no pending work to drive another progress update.
func (s *processingService) recoverConversions() {
	rows, err := s.Store.DB.Query(`SELECT document_id FROM document_processing WHERE json_extract(body,'$.converting') IS NOT NULL
 UNION SELECT document_id FROM translations WHERE json_extract(body,'$.conversion') IN (?,?,?)`, conversionFormula, conversionTable, conversionOCR)
	if err != nil {
		s.diagnosticEvent(slog.LevelError, "paddle_vl.recovery_failed", "phase", "list")
		return
	}
	var documents []string
	for rows.Next() {
		var doc string
		if err = rows.Scan(&doc); err != nil {
			break
		}
		documents = append(documents, doc)
	}
	rows.Close()
	if err != nil || rows.Err() != nil {
		s.diagnosticEvent(slog.LevelError, "paddle_vl.recovery_failed", "phase", "scan")
	}
	for _, doc := range documents {
		if err := s.recoverDocumentConversions(doc); err != nil {
			s.diagnosticEvent(slog.LevelError, "paddle_vl.recovery_failed", "phase", "reconcile", "documentId", doc)
		}
	}
}

func (s *processingService) recoverDocumentConversions(doc string) error {
	defer s.Store.processingLocks.lock(doc)()
	m, err := s.cachedLayout(doc)
	if err != nil {
		return err
	}
	return s.reconcileConversionsLocked(doc, m, func(tx *sql.Tx, p *Processing) error {
		p.Converting = nil
		_, err := tx.Exec(`UPDATE translations SET status='pending',body=json_set(json_remove(body,'$.claim','$.error','$.tableMarkdown','$.formulaMarkdown'),'$.status','pending')
 WHERE document_id=? AND status='running' AND json_extract(body,'$.conversion') IN (?,?,?)`, doc, conversionFormula, conversionTable, conversionOCR)
		return err
	})
}

// requestConversions queues one block's image work immediately: it neither
// starts nor waits for a translation run, and it leaves text rows untouched.
func (s *processingService) requestConversions(w http.ResponseWriter, r *http.Request) {
	d, err := s.Store.ActiveDocument(r.PathValue("id"))
	if err != nil {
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
	code, message := s.enqueueConversion(d.ID, req.BlockID)
	if code != 202 {
		fail(w, code, message)
		return
	}
	s.diagnosticEvent(slog.LevelInfo, "translation.conversion_queued", "documentId", d.ID, "blockId", req.BlockID)
	respond(w, 202, map[string]bool{"queued": true})
}

func (s *processingService) enqueueConversion(doc, blockID string) (int, string) {
	defer s.Store.processingLocks.lock(doc)()
	m, err := s.cachedLayout(doc)
	if err != nil {
		return 409, "正文仍在解析中"
	}
	for _, block := range m.Blocks {
		if block.ID != blockID {
			continue
		}
		if _, _, ok := conversionWork(block); !ok {
			return 409, "该段落没有可转换的图片"
		}
		if err = s.queueConversionsLocked(doc, []PDFBlock{block}, true); err != nil {
			return 500, "无法保存转换任务"
		}
		s.Store.editTelemetry(doc, func(t *processingTelemetry) {
			if t.Vision != nil && t.Vision.finished {
				t.Vision = nil
			}
		})
		if err = s.reconcileConversionsLocked(doc, m, nil); err != nil {
			return 500, "无法保存识别进度"
		}
		return 202, ""
	}
	return 404, "没有可转换的段落"
}

func hasOCRCrops(m layoutManifest) bool {
	for _, b := range m.Blocks {
		if b.OCR {
			return true
		}
	}
	return false
}

// Project only matching crop keys. Native text anchors never change.
func (b PDFBlock) withOCR(row TranslationBlock) PDFBlock {
	if b.scanText {
		b.Text, b.OCRLines = "", nil
	}
	b.ocrText = ""
	b.ocrDependency = ""
	if translatableBlock(b) && row.Status != "complete" && !(row.Status == "failed" && strings.TrimSpace(b.Text) != "") {
		b.ocrDependency = row.Status
		if b.ocrDependency == "" {
			b.ocrDependency = "idle"
		}
	}
	if row.Status == "complete" {
		b.ocrText = row.OCRText
		if b.Text == "" && row.OCRText != "" {
			b.scanText = true
			b.Text = row.OCRText
			b.OCRLines = []pdfOCRLine{{Text: b.Text, Bounds: b.Bounds}}
		}
	}
	return b
}

func (b PDFBlock) effectiveText() string {
	if b.ocrText != "" {
		return b.ocrText
	}
	return b.Text
}

func (b PDFBlock) prose() string { return strings.TrimSpace(b.effectiveText()) }

func (s *documentAccess) applyOCR(doc string, blocks []PDFBlock) error {
	var keys [][2]string
	scans := map[translationKey]*PDFBlock{}
	for i, b := range blocks {
		if !b.OCR {
			continue
		}
		if item, ok := conversionItem(b); ok && item.Conversion == conversionOCR {
			keys = append(keys, [2]string{b.ID, item.SourceHash})
			blocks[i] = b.withOCR(item)
			scans[item.key()] = &blocks[i]
		}
	}
	if len(keys) == 0 {
		return nil
	}
	rows, err := s.Store.DB.Query(`SELECT t.block_id,t.source_hash,t.status,COALESCE(json_extract(t.body,'$.ocrText'),'')
 FROM json_each(?) k CROSS JOIN translations t
 WHERE t.document_id=? AND t.block_id=json_extract(k.value,'$[0]') AND t.source_hash=json_extract(k.value,'$[1]')`, jsonText(keys), doc)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var row TranslationBlock
		if err = rows.Scan(&row.BlockID, &row.SourceHash, &row.Status, &row.OCRText); err != nil {
			return err
		}
		b := scans[row.key()]
		*b = b.withOCR(row)
	}
	return rows.Err()
}
