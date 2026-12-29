package neoread

import (
	"context"
	"database/sql"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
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

func admitConversion(tx *sql.Tx, documentID string, item TranslationBlock, page, pos int, reparse bool) (sql.Result, error) {
	return tx.Exec(`INSERT INTO translations(document_id,block_id,source_hash,status,body,priority,conversion_page,layout_order)
 VALUES(?,?,?,'pending',?,?,?,?)
 ON CONFLICT(document_id,block_id,source_hash) DO UPDATE SET
 status='pending',body=excluded.body,priority=excluded.priority,conversion_page=excluded.conversion_page,
 layout_order=CASE WHEN excluded.priority=1 THEN COALESCE(translations.layout_order,excluded.layout_order) ELSE excluded.layout_order END,
 ocr_required=CASE WHEN NOT ? THEN translations.ocr_required END
 WHERE ? OR translations.status='idle' OR (excluded.priority=1 AND translations.status!='running')`, documentID, item.BlockID, item.SourceHash, jsonText(item), item.Priority, page, pos, reparse, reparse)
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
	for pos, b := range blocks {
		item, ok := conversionItem(b)
		if !ok {
			continue
		}
		item.Status = "pending"
		if explicit {
			item.Priority = 1
		}
		result, err := admitConversion(tx, documentID, item, b.Page, pos, false)
		if err != nil {
			return err
		}
		if n, err := result.RowsAffected(); err != nil {
			return err
		} else if n == 1 {
			// An explicit redo withdraws any previously effective OCR text.
			if explicit && item.Conversion == conversionOCR {
				if err := invalidateOCRCorpus(tx, documentID); err != nil {
					return err
				}
			}
			queued = append(queued, item)
		}
	}
	if err = tx.Commit(); err != nil {
		return err
	}
	s.counts.Delete(documentID)
	if len(queued) > 0 {
		signalWork(s.conversionWake)
	}
	s.translation.publishChanges(documentID, queued)
	return nil
}

// A result and the aggregate counters have one commit point.
func (s *processingService) finishConversion(doc string, claim conversionClaim, row TranslationBlock) error {
	return s.withConversion(doc, claim, func(m layoutManifest, b PDFBlock) error {
		err := s.commitConversionProgress(doc, m, row.Status, func(tx *sql.Tx, p *Processing) error {
			// The pause may have committed just before cancellation reached the worker.
			if row.Status != "pending" && claim.paused(p) {
				return context.Canceled
			}
			if err := writeConversionResult(tx, doc, claim, row); err != nil {
				return err
			}
			if row.Conversion != conversionOCR || row.Status == "pending" {
				return nil
			}
			replace, requested := p.deferredOCR[b.ID]
			b = b.withOCR(row)
			if b.ocrDependency != "failed" {
				delete(p.deferredOCR, b.ID)
			}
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
			return wakeResolvedOCR(tx, p)
		})
		if err == nil {
			s.translation.publishChanges(doc, []TranslationBlock{row})
		}
		return err
	})
}

func wakeResolvedOCR(tx *sql.Tx, p *Processing) error {
	if p.WaitReason != ocrWait || p.Translating == nil || p.Translating.Status != "waiting" {
		return nil
	}
	var waiting bool
	if err := tx.QueryRow("SELECT EXISTS(SELECT 1 FROM translations WHERE ocr_required=1 AND status IN ('pending','running') AND document_id=?)", p.DocumentID).Scan(&waiting); err != nil {
		return err
	}
	if !waiting {
		*p = mergeProcessing(*p, *p, wakeWaiting)
	}
	return nil
}

func writeConversionResult(tx *sql.Tx, doc string, claim conversionClaim, row TranslationBlock) error {
	if row.Status != "pending" && claim.ctx.Err() != nil {
		return claim.ctx.Err()
	}
	row.Sentences, row.Table = []TranslationSentence{}, nil
	result, err := tx.Exec(`UPDATE translations SET status=?,body=?,ocr_required=CASE WHEN ?='pending' THEN ocr_required END
 WHERE document_id=? AND block_id=? AND source_hash=? AND status='running' AND json_extract(body,'$.claim')=?
 AND (?='pending' OR EXISTS(SELECT 1 FROM documents WHERE id=translations.document_id AND deleted_at=''))`, row.Status, jsonText(row), row.Status, doc, claim.BlockID, claim.SourceHash, claim.token, row.Status)
	if err != nil {
		return err
	}
	if n, err := result.RowsAffected(); err != nil {
		return err
	} else if n != 1 {
		return errStaleConversion
	}
	return conversionSideEffects(tx, doc, row)
}

func conversionSideEffects(tx *sql.Tx, documentID string, t TranslationBlock) error {
	var err error
	if t.Status == "complete" {
		if t.Conversion == conversionOCR {
			if err = invalidateOCRCorpus(tx, documentID); err != nil {
				return err
			}
		}
		if _, err = tx.Exec("DELETE FROM translation_previous WHERE document_id=? AND block_id=? AND source_hash=?", documentID, t.BlockID, t.SourceHash); err != nil {
			return err
		}
	}

	return nil
}

const conversionEligible = `(t.priority=1 OR COALESCE(json_extract(p.body,'$.conversionsPaused'),0)=0)`
const conversionCandidates = `SELECT t.document_id,t.block_id,t.source_hash FROM translations t INDEXED BY conversion_queue
 CROSS JOIN documents d ON d.id=t.document_id CROSS JOIN document_processing p ON p.document_id=t.document_id
 WHERE t.status='pending' AND t.conversion_page IS NOT NULL AND d.deleted_at='' AND t.priority=? AND ` + conversionEligible
const conversionOrder = " ORDER BY t.document_id,t.conversion_page,t.layout_order LIMIT 1 OFFSET ?"
const focusedCandidates = conversionCandidates + " AND t.document_id=? AND t.conversion_page=?" + conversionOrder
const blockingCandidates = `SELECT t.document_id,t.block_id,t.source_hash FROM translations t INDEXED BY conversion_dependencies
 CROSS JOIN documents d ON d.id=t.document_id CROSS JOIN document_processing p ON p.document_id=t.document_id
 WHERE t.ocr_required=1 AND t.status='pending' AND d.deleted_at='' AND p.status IN ('queued','running','waiting') AND ` + conversionEligible + conversionOrder

func (s *processingService) claimConversion(ctx context.Context) (string, PDFBlock, conversionClaim, bool) {
	type tier struct {
		query string
		args  []any
	}
	tiers := []tier{{conversionCandidates + conversionOrder, []any{1}}, {blockingCandidates, nil}}
	if f := s.focus.load(); f.DocumentID != "" {
		for _, page := range f.window() {
			if page > 0 {
				tiers = append(tiers, tier{focusedCandidates, []any{0, f.DocumentID, page}})
			}
		}
	}
	tiers = append(tiers, tier{conversionCandidates + conversionOrder, []any{0}})
	for _, t := range tiers {
		for skip := 0; ctx.Err() == nil; {
			var doc string
			var key translationKey
			err := s.Store.DB.QueryRowContext(ctx, t.query, append(t.args, skip)...).Scan(&doc, &key.block, &key.hash)
			if err != nil {
				if !errors.Is(err, sql.ErrNoRows) && ctx.Err() == nil {
					s.diagnosticEvent(slog.LevelError, "paddle_vl.progress_failed", "phase", "candidates")
				}
				break
			}
			work, release, err := s.beginDocumentTask(ctx, doc)
			if err != nil {
				skip++
				continue
			}
			b, c, err := s.claimCandidate(work, doc, key, release)
			if err == nil {
				c.serviceDone = ctx.Done()
				return doc, b, c, true
			}
			release()
			// A superseded row disappeared from the index. Skip only unreadable layouts.
			if !errors.Is(err, errStaleConversion) {
				if ctx.Err() == nil && !errors.Is(err, os.ErrNotExist) {
					s.diagnosticEvent(slog.LevelError, "paddle_vl.progress_failed", "phase", "claim", "documentId", doc)
				}
				skip++
			}
		}
	}
	return "", PDFBlock{}, conversionClaim{}, false
}

type conversionClaim struct {
	TranslationBlock
	generation, token string
	ctx               context.Context
	serviceDone       <-chan struct{}
	release           func()
}

func (c *conversionClaim) paused(p *Processing) bool {
	return c.Priority == 0 && p.ConversionsPaused
}

// A reparse changes the manifest run even when the crop has the same key.
// An incremental book batch or an OCR text revision does not.
func conversionSource(m indexedLayout, key translationKey) (PDFBlock, TranslationBlock, bool) {
	if i, ok := m.index().byID[key.block]; ok {
		b := m.Blocks[i]
		item, valid := conversionItem(b)
		return b, item, valid && item.SourceHash == key.hash
	}
	return PDFBlock{}, TranslationBlock{}, false
}

func (s *processingService) claimCandidate(ctx context.Context, doc string, key translationKey, release func()) (PDFBlock, conversionClaim, error) {
	defer s.Store.processingLocks.lock(doc)()
	m, err := s.indexedLayout(doc)
	if err != nil {
		return PDFBlock{}, conversionClaim{}, err
	}
	block, row, valid := conversionSource(m, key)
	if !valid {
		_, err = s.Store.DB.ExecContext(ctx, "UPDATE translations SET status='idle',ocr_required=NULL,body=json_set(body,'$.status','idle') WHERE document_id=? AND block_id=? AND source_hash=? AND status='pending'", doc, key.block, key.hash)
		if err == nil {
			err = errStaleConversion
		}
		return PDFBlock{}, conversionClaim{}, err
	}
	if err = ctx.Err(); err != nil {
		return PDFBlock{}, conversionClaim{}, err
	}
	// Once started, let the single-statement transaction return its token even
	// during shutdown. The dispatcher hands it to a worker for CAS requeue.
	token := id()
	// Recheck the current priority and pause flag atomically with the claim.
	err = s.Store.DB.writer().QueryRow(`UPDATE translations AS t SET status='running',body=json_set(body,'$.status','running','$.claim',?)
 WHERE document_id=? AND block_id=? AND source_hash=? AND status='pending'
 AND EXISTS(SELECT 1 FROM documents d JOIN document_processing p ON p.document_id=d.id
 WHERE d.id=t.document_id AND d.deleted_at='' AND `+conversionEligible+`) RETURNING priority`, token, doc, key.block, key.hash).Scan(&row.Priority)
	if errors.Is(err, sql.ErrNoRows) {
		err = errStaleConversion
	}
	if err != nil {
		return PDFBlock{}, conversionClaim{}, err
	}
	row.Status = "running"
	if row.Priority == 0 {
		ctx, release = s.registerBatchClaim(doc, token, ctx, release)
	}
	if v, ok := s.counts.Load(doc); ok {
		c := v.(conversionTotals)
		c.running++
		s.counts.Store(doc, c)
	}
	s.translation.publishChanges(doc, []TranslationBlock{row})
	return block, conversionClaim{TranslationBlock: row, generation: m.Run, token: token, ctx: ctx, release: release}, nil
}

// Register before dropping the claim lock. Pause detaches this entire batch
// under the same lock, so a concurrent resume can only start a fresh batch.
func (s *processingService) registerBatchClaim(doc, token string, parent context.Context, release func()) (context.Context, func()) {
	ctx, cancel := context.WithCancel(parent)
	v, _ := s.batchCancels.LoadOrStore(doc, make(map[string]context.CancelFunc))
	v.(map[string]context.CancelFunc)[token] = cancel
	return ctx, func() {
		cancel()
		unlock := s.Store.processingLocks.lock(doc)
		if v, ok := s.batchCancels.Load(doc); ok {
			batch := v.(map[string]context.CancelFunc)
			delete(batch, token)
			if len(batch) == 0 {
				s.batchCancels.Delete(doc)
			}
		}
		unlock()
		release()
	}
}

var errStaleConversion = errors.New("superseded conversion")

func (s *processingService) withConversion(doc string, claim conversionClaim, apply func(layoutManifest, PDFBlock) error) error {
	defer s.Store.processingLocks.lock(doc)()
	m, err := s.indexedLayout(doc)
	if err != nil {
		return err
	}
	b, _, ok := conversionSource(m, claim.key())
	if !ok || m.Run != claim.generation {
		return errStaleConversion
	}
	return apply(m.layoutManifest, b)
}

func (s *processingService) conversionReady(doc string, claim conversionClaim) error {
	return s.withConversion(doc, claim, func(_ layoutManifest, _ PDFBlock) error {
		var current bool
		err := s.Store.DB.QueryRow("SELECT EXISTS(SELECT 1 FROM translations WHERE document_id=? AND block_id=? AND source_hash=? AND status='running' AND json_extract(body,'$.claim')=?)", doc, claim.BlockID, claim.SourceHash, claim.token).Scan(&current)
		if err != nil {
			return err
		}
		if !current {
			return errStaleConversion
		}
		p, err := s.Store.processing(doc)
		if err != nil {
			return err
		}
		if p.Reparsing || claim.paused(&p) || p.Converting != nil && p.Converting.Status == "running" {
			return nil
		}
		p.Converting = &ProcessingStage{Status: "running", Detail: "本地识别文字、公式与表格"}
		return s.Store.updateProcessingLocked(p, conversionProgress)
	})
}

type slotCapacity interface{ Slots() int }

func (s *processingService) conversionSlots() int {
	if c, ok := s.vision.(slotCapacity); ok {
		return min(vision.MaxSlots, max(1, c.Slots()))
	}
	return 1
}

// Only the dispatcher claims. Capacity drops drain existing work without
// cancellation. A ready callback can announce extra slots during cold start.
func (s *processingService) conversionWorker(ctx context.Context) {
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	var workers sync.WaitGroup
	defer workers.Wait()
	done := make(chan struct{}, vision.MaxSlots)
	active := 0
	for ctx.Err() == nil {
		// The first claim needs no capacity check. An empty queue must not
		// start the device probe during application startup.
		if active == 0 || active < s.conversionSlots() {
			doc, b, c, ok := s.claimConversion(ctx)
			if ok {
				active++
				workers.Add(1)
				go func() {
					defer workers.Done()
					s.convertImage(doc, b, c)
					done <- struct{}{}
				}()
				continue
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-done:
			active--
		case <-s.conversionWake:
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

func (s *processingService) convertImage(documentID string, b PDFBlock, claim conversionClaim) {
	defer claim.release()
	ctx := claim.ctx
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
			signalWork(s.conversionWake)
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
	err := s.settleConversion(documentID, claim, row)
	if errors.Is(err, errStaleConversion) {
		status, reason = "canceled", "superseded"
	} else if errors.Is(err, context.Canceled) {
		status, reason = "pending", "canceled"
	} else if err != nil {
		status, reason = "failed", "save_failed"
	}
	if status == "failed" {
		level = slog.LevelError
	}
	s.diagnosticEvent(level, "paddle_vl.recognition_finish", "documentId", documentID, "blockId", b.ID, "phase", row.Conversion, "durationMs", time.Since(started).Milliseconds(), "status", status, "reasonCode", reason, "attempts", attempts, "finishReason", stats.FinishReason, "usage", stats.Usage())
}

// Keep ownership through persistence. Retries never repeat inference or hold a
// document lock during backoff. Cancellation and exhausted retries return only
// the original token, including when trashing raced the terminal CAS.
func (s *processingService) settleConversion(doc string, c conversionClaim, row TranslationBlock) error {
	var saveErr error
	for attempt := 1; attempt <= 3; attempt++ {
		if saveErr = c.ctx.Err(); saveErr != nil {
			break
		}
		saveErr = s.finishConversion(doc, c, row)
		if saveErr == nil {
			return nil
		}
		if errors.Is(saveErr, errStaleConversion) || errors.Is(saveErr, context.Canceled) || attempt == 3 {
			break
		}
		delay := time.Duration(attempt) * 50 * time.Millisecond
		s.diagnosticEvent(slog.LevelWarn, "paddle_vl.retry", "documentId", doc, "blockId", c.BlockID, "attempt", attempt, "reasonCode", "save_failed", "delayMs", delay.Milliseconds())
		select {
		case <-c.ctx.Done():
		case <-time.After(delay):
		}
	}
	pending := c.TranslationBlock
	pending.Status = "pending"
	// Preserve progress and telemetry on ordinary cancellation. A failing
	// document_processing write must never prevent release of the row itself.
	if err := s.finishConversion(doc, c, pending); err != nil {
		for {
			err = s.releaseConversion(doc, c)
			if err == nil {
				break
			}
			s.diagnosticEvent(slog.LevelError, "paddle_vl.progress_failed", "documentId", doc, "blockId", c.BlockID, "phase", "requeue")
			// A writer outage cannot be fixed by running inference again. Retain the
			// slot until the row is released or the service itself is stopping.
			select {
			case <-c.serviceDone:
				return err
			case <-time.After(time.Second):
			}
		}
	}
	return saveErr
}

func (s *processingService) releaseConversion(doc string, c conversionClaim) error {
	pending := c.TranslationBlock
	pending.Status = "pending"
	defer s.Store.processingLocks.lock(doc)()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	tx, err := s.Store.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err = writeConversionResult(tx, doc, c, pending); errors.Is(err, errStaleConversion) {
		return nil
	} else if err != nil {
		return err
	}
	if err = tx.Commit(); err != nil {
		return err
	}
	s.counts.Delete(doc)
	s.translation.publishChanges(doc, []TranslationBlock{pending})
	return nil
}

// Reconcile a publication or a recovered queue against exact current source
// keys. The caller holds only this document's lock. Any accompanying state
// transition and the resulting counters commit together.
func (s *processingService) reconcileConversionsLocked(doc string, m layoutManifest, transition func(*sql.Tx, *Processing) error) error {
	return s.commitConversionProgress(doc, m, "", transition)
}

func (s *processingService) commitConversionProgress(doc string, m layoutManifest, result string, transition func(*sql.Tx, *Processing) error) error {
	p, err := s.Store.processing(doc)
	if err != nil {
		return err
	}
	ctx := context.Background()
	if result == "pending" {
		cleanup, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		ctx = cleanup
	}
	tx, err := s.Store.DB.BeginTx(ctx, nil)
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
	// Translation admission can repair or retry crops while this cache is
	// populated. Only apply a delta to the same durable totals.
	cached, _ := s.counts.Load(doc)
	counts, ok := cached.(conversionTotals)
	if result != "" && ok && counts.total == p.ConversionsTotal && counts.done == p.ConversionsDone && counts.failed == p.ConversionsFailed {
		counts.running--
		switch result {
		case "complete":
			counts.done++
		case "failed":
			counts.failed++
		}
	} else {
		counts, err = readConversionCounts(tx, doc, m)
		if err != nil {
			return err
		}
	}
	if err = counts.project(tx, &p); err != nil {
		return err
	}
	// OCR result writes already invalidate and queue their own revision.
	// A layout seal or recovery can also complete without a final result.
	if result == "" && !wasComplete && counts.ocr && p.Converting != nil && p.Converting.Status == "complete" {
		if err = queueCorpus(tx, doc); err != nil {
			return err
		}
	}
	if err = writeProcessing(tx, p); err != nil {
		return err
	}
	if err = tx.Commit(); err != nil {
		return err
	}
	s.counts.Store(doc, counts)
	s.Store.recordProcessing(p, nil)
	return nil
}

const conversionProgressSQL = `SELECT
 count(*) FILTER (WHERE t.status='complete'),count(*) FILTER (WHERE t.status='failed'),count(*) FILTER (WHERE t.status='running'),count(*)
 FROM json_each(?) k CROSS JOIN translations t
 WHERE t.document_id=? AND t.block_id=json_extract(k.value,'$[0]') AND t.source_hash=json_extract(k.value,'$[1]')
 AND t.status NOT IN ('idle','')`

func waitingForLayout() *ProcessingStage {
	return &ProcessingStage{Status: "waiting", Detail: "等待后续版面"}
}

func (s *processingService) conversionProgress(p *Processing, m layoutManifest) error {
	counts, err := readConversionCounts(s.Store.DB, p.DocumentID, m)
	if err != nil {
		return err
	}
	s.counts.Store(p.DocumentID, counts)
	return counts.project(s.Store.DB, p)
}

type conversionReader interface{ QueryRow(string, ...any) *sql.Row }

type conversionTotals struct {
	total, done, failed, running int
	ocr                          bool
}

func readConversionCounts(db conversionReader, doc string, m layoutManifest) (conversionTotals, error) {
	var c conversionTotals
	// The manifest defines the current source hashes. Older revisions and
	// captions can share a block ID, so count only exact conversion keys.
	var keys [][2]string
	for _, block := range m.Blocks {
		if item, ok := conversionItem(block); ok {
			c.ocr = c.ocr || item.Conversion == conversionOCR
			keys = append(keys, [2]string{block.ID, item.SourceHash})
		}
	}
	if len(keys) == 0 {
		return c, nil
	}
	err := db.QueryRow(conversionProgressSQL, jsonText(keys), doc).Scan(&c.done, &c.failed, &c.running, &c.total)
	return c, err
}

func (c conversionTotals) project(db conversionReader, p *Processing) error {
	// Late results still belong to the published crops, not the next run.
	if p.Reparsing {
		return nil
	}
	done, failed, total := c.done, c.failed, c.total
	p.ConversionsDone, p.ConversionsTotal = done, total
	p.ConversionsFailed = failed
	if done+failed >= total {
		p.ConversionsPaused = false
	}
	switch {
	case total == 0:
		p.Converting = nil
	case p.ConversionsPaused:
		p.Converting = &ProcessingStage{Status: "paused", Detail: "识别已暂停"}
	case done+failed < total:
		if c.running == 0 || p.Converting == nil || p.Converting.Status != "running" {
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

// A published manifest survives a failed SQL commit. Look up just the gaps
// by exact source key, keeping terminal results and live claims untouched.
func repairPublishedConversions(tx *sql.Tx, p *Processing, m layoutManifest) ([]TranslationBlock, error) {
	doc := p.DocumentID
	keys := make([][2]string, 0)
	var positions []int
	var dependencies []translationKey
	waiting := p.WaitReason == ocrWait
	selected := make(map[string]bool, len(p.TranslationBlocks))
	for _, id := range p.TranslationBlocks {
		selected[id] = true
	}
	for i, b := range m.Blocks {
		item, ok := conversionItem(b)
		if !ok {
			continue
		}
		keys = append(keys, [2]string{b.ID, item.SourceHash})
		positions = append(positions, i)
		if (selected[b.ID] || waiting && len(selected) == 0) && item.Conversion == conversionOCR && translatableBlock(b) {
			dependencies = append(dependencies, item.key())
		}
	}
	rows, err := tx.Query(`SELECT k.key, t.status FROM json_each(?) k LEFT JOIN translations t
 ON t.document_id=? AND t.block_id=json_extract(k.value,'$[0]') AND t.source_hash=json_extract(k.value,'$[1]')
 WHERE t.conversion_page IS NULL OR t.status='idle'`, jsonText(keys), doc)
	if err != nil {
		return nil, err
	}
	var missing, unindexed []int
	for rows.Next() {
		var i int
		var status sql.NullString
		if err = rows.Scan(&i, &status); err != nil {
			rows.Close()
			return nil, err
		}
		if !status.Valid || status.String == "idle" {
			missing = append(missing, positions[i])
		} else {
			unindexed = append(unindexed, positions[i])
		}
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		return nil, err
	}
	for _, pos := range unindexed {
		b := m.Blocks[pos]
		item, _ := conversionItem(b)
		if _, err = tx.Exec("UPDATE translations SET conversion_page=?,layout_order=? WHERE document_id=? AND block_id=? AND source_hash=?", b.Page, pos, doc, b.ID, item.SourceHash); err != nil {
			return nil, err
		}
	}
	var queued []TranslationBlock
	for _, pos := range missing {
		b := m.Blocks[pos]
		item, _ := conversionItem(b)
		item.Status = "pending"
		if _, err = admitConversion(tx, doc, item, b.Page, pos, false); err != nil {
			return nil, err
		}
		queued = append(queued, item)
	}
	if waiting || len(selected) > 0 {
		if err = markOCRDependencies(tx, doc, dependencies, true); err != nil {
			return nil, err
		}
		err = wakeResolvedOCR(tx, p)
	}
	return queued, err
}

// Include settled rows: a crash may have happened after the last result or
// layout seal, leaving no pending work to drive another progress update.
func (s *processingService) recoverConversions() {
	rows, err := s.Store.DB.Query(`SELECT document_id FROM document_processing WHERE json_extract(body,'$.converting') IS NOT NULL
 UNION SELECT p.document_id FROM document_processing p JOIN documents d ON d.id=p.document_id WHERE d.by_chapter=1 AND d.type='pdf'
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
		if err := s.recoverDocumentConversions(doc); err != nil && !errors.Is(err, os.ErrNotExist) {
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
	return s.reconcilePublishedLocked(doc, m, true)
}

// Only startup owns abandoned claims. Live publication and foreground repair
// never revoke leases on crops that still belong to the current manifest.
func (s *processingService) reconcilePublishedLocked(doc string, m layoutManifest, startup bool) error {
	var queued []TranslationBlock
	err := s.reconcileConversionsLocked(doc, m, func(tx *sql.Tx, p *Processing) error {
		var err error
		queued, err = repairPublishedConversions(tx, p, m)
		if err != nil || !startup {
			return err
		}
		p.Converting = nil
		if _, err = tx.Exec(`UPDATE translations SET status='idle',ocr_required=NULL,body=json_set(json_remove(body,'$.claim'),'$.status','idle')
 WHERE document_id=? AND status IN ('running','pending') AND conversion_page IS NULL AND json_extract(body,'$.conversion') IS NOT NULL`, doc); err != nil {
			return err
		}
		_, err = tx.Exec(`UPDATE translations SET status='pending',body=json_set(json_remove(body,'$.claim','$.error','$.tableMarkdown','$.formulaMarkdown'),'$.status','pending')
 WHERE document_id=? AND status='running' AND json_extract(body,'$.conversion') IN (?,?,?)`, doc, conversionFormula, conversionTable, conversionOCR)
		return err
	})
	if err == nil && len(queued) > 0 {
		signalWork(s.conversionWake)
		s.translation.publishChanges(doc, queued)
	}
	return err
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
	return applyOCRRows(s.Store.DB, doc, blocks)
}

func applyOCRRows(db translationQuery, doc string, blocks []PDFBlock) error {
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
	rows, err := db.Query(`SELECT t.block_id,t.source_hash,t.status,COALESCE(json_extract(t.body,'$.ocrText'),'')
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
