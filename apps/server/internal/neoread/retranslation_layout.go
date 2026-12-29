package neoread

import (
	"context"
	"encoding/hex"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"time"

	"neoread.local/server/internal/fault"
)

func validLayoutRun(run string) bool {
	b, err := hex.DecodeString(run)
	return err == nil && len(b) == 16
}

func validBlockImage(b PDFBlock) bool {
	if b.Image == "assets/"+b.ID+".png" {
		return true
	}
	run, name, ok := strings.Cut(strings.TrimPrefix(b.Image, "assets/"), "_")
	return strings.HasPrefix(b.Image, "assets/") && ok && validLayoutRun(run) && name == b.ID+".png"
}

// Parse the entire document for an explicit restart. PDF crops have unique names,
// so publishing them never changes images referenced by the current manifest.
// The manifest is the publication point; a run marker makes an interrupted
// database update resumable without parsing the PDF a second time.
func (s *processingService) refreshRetranslationLayout(ctx context.Context, p *Processing) (err error) {
	options, err := s.translation.retranslationOptions(p)
	if err != nil || options == nil {
		return err
	}
	if options.LayoutReady {
		p.LayoutRevision = options.LayoutRun
		return nil
	}
	// Restarts queued before this feature retain their original task options.
	if options.LayoutRun == "" {
		return nil
	}
	if !validLayoutRun(options.LayoutRun) {
		return errors.New("重译版面任务无效")
	}
	d, err := s.Store.ActiveDocument(p.DocumentID)
	if err != nil {
		return err
	}
	started := time.Now()
	units := 0
	phase := "parsing"
	s.diagnosticEvent(slog.LevelInfo, "document.reparse.start", "documentId", d.ID, "type", d.Type, "runId", options.LayoutRun)
	defer func() {
		level, outcome, code := slog.LevelInfo, "complete", ""
		if err != nil {
			level, outcome, code = slog.LevelError, "failed", "parse"
			if phase == "materializing" {
				code = "save"
			}
			if ctx.Err() != nil || errors.Is(err, context.Canceled) {
				level, outcome, code = slog.LevelInfo, "canceled", string(fault.ErrorCanceled)
			}
		}
		s.diagnosticEvent(level, "document.reparse.finish", "documentId", d.ID, "type", d.Type, "runId", options.LayoutRun, "durationMs", time.Since(started).Milliseconds(), "outcome", outcome, "count", units, "phase", phase, "errorCode", code)
	}()
	lock := s.bookLayoutLock(d.ID)
	lock.Lock()
	defer lock.Unlock()
	dir := s.analysisDir(p.DocumentID)
	m, err := s.cachedLayout(d.ID)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if m.Run != options.LayoutRun {
		fingerprint, fingerprintErr := s.corpusFingerprint(d)
		if fingerprintErr != nil {
			return fingerprintErr
		}
		work := filepath.Join(filepath.Dir(dir), "retranslation-layout-work")
		p.Status, p.Detail = "running", "正在重新解析全文版面"
		if err = s.Store.updateProcessing(*p, reparseLayoutProgress); err != nil {
			return err
		}
		finish, stageErr := s.startUsageStage(d.ID, "learning")
		if stageErr != nil {
			return stageErr
		}
		parseErr := s.runCheckpointedLayout(ctx, d, work, options.LayoutRun+":"+fingerprint, p)
		if err = errors.Join(parseErr, finish()); err != nil {
			return err
		}
		if current, e := s.corpusFingerprint(d); e != nil || current != fingerprint {
			return errors.New("原文或版面已更新，请重新开始翻译")
		}
		if err = ctx.Err(); err != nil {
			return err
		}
		phase = "publishing"
		defer s.Store.processingLocks.lock(d.ID)()
		if err = s.publishLayoutLocked(ctx, d.ID, work, layoutTarget{run: options.LayoutRun, pages: p.PagesTotal}); err != nil {
			return err
		}
		m, err = s.readLayout(p.DocumentID)
	} else {
		defer s.Store.processingLocks.lock(d.ID)()
	}
	if err != nil {
		return err
	}
	if err = ctx.Err(); err != nil {
		return err
	}
	phase = "materializing"
	items := m.translationItems()
	chapterOnly := options.Automatic && d.ByChapter
	manual := false
	prepared := *p
	prepared.Reparsing = false
	prepared.LayoutRevision = options.LayoutRun
	prepared.PagesDone, prepared.PagesTotal = m.Pages, m.Pages
	prepared.Status, prepared.Detail = "queued", "等待翻译正文"
	prepared.Translating = &ProcessingStage{Status: "queued", Detail: prepared.Detail}
	if limit := p.AutoTranslateMaxPages; options.Automatic && !chapterOnly && limit != nil {
		manual = *limit == 0 || m.Pages > *limit
	}
	prepared.Converting = nil
	prepared.ConversionsDone, prepared.ConversionsFailed, prepared.ConversionsTotal = 0, 0, 0
	for i := range items {
		if items[i].Conversion != "" {
			items[i].Status = "pending"
			prepared.ConversionsTotal++
		} else if chapterOnly {
			items[i].Status = "idle"
		}
	}
	if prepared.ConversionsTotal > 0 {
		prepared.Converting = &ProcessingStage{Status: "queued", Detail: "等待本地识别"}
	}
	tx, err := s.Store.DB.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	idx := indexLayout(m).index()
	counts := conversionTotals{total: prepared.ConversionsTotal}
	if err = markOCRDependencies(tx, d.ID, nil, true); err != nil {
		return err
	}
	for _, item := range items {
		if _, err = tx.Exec(`INSERT OR IGNORE INTO translation_previous(document_id,block_id,source_hash,body)
SELECT document_id,block_id,source_hash,body FROM translations WHERE document_id=? AND block_id=? AND source_hash=? AND status='complete'`, p.DocumentID, item.BlockID, item.SourceHash); err != nil {
			return err
		}
		if item.Conversion != "" {
			pos := idx.byID[item.BlockID]
			counts.ocr = counts.ocr || item.Conversion == conversionOCR
			_, err = admitConversion(tx, d.ID, item, m.Blocks[pos].Page, pos, true)
		} else {
			err = writeTextRow(tx, d.ID, item)
		}
		if err != nil {
			return err
		}
	}
	if d.ByChapter {
		if _, err = tx.Exec(`INSERT INTO book_layout_jobs(document_id,status,pages_done,pages_total) VALUES(?,'complete',?,?) ON CONFLICT(document_id) DO UPDATE SET status='complete',pages_done=excluded.pages_done,pages_total=excluded.pages_total`, d.ID, m.Pages, m.Pages); err != nil {
			return err
		}
	}
	options.LayoutReady = true
	if _, err = tx.Exec("UPDATE translation_restarts SET options=? WHERE document_id=?", jsonText(options), p.DocumentID); err != nil {
		return err
	}
	if _, err = tx.Exec(`INSERT INTO document_corpus_jobs(document_id,status) VALUES(?,'queued')
ON CONFLICT(document_id) DO UPDATE SET status='queued'`, p.DocumentID); err != nil {
		return err
	}
	prepared.TranslationsDone, prepared.TranslationsTotal = translationCounts(items)
	if chapterOnly || manual {
		prepared.Retranslating = false
		prepared.CompletedAt = ""
		prepared.Phase, prepared.Status = "translating", "paused"
		prepared.Enabled = false
		prepared.ManualTranslation = true
		prepared.Detail = "解析完成，等待手动翻译"
		if chapterOnly {
			prepared.Detail = "解析完成，可按章节翻译"
			prepared.AutoTranslateMaxPages = nil
		}
		prepared.Translating = &ProcessingStage{Status: "paused", Detail: prepared.Detail}
		prepared.UpdatedAt = now()
		if _, err = tx.Exec("DELETE FROM translation_restarts WHERE document_id=?", d.ID); err != nil {
			return err
		}
	}
	if err = writeProcessing(tx, prepared); err != nil {
		return err
	}
	if err = tx.Commit(); err != nil {
		return err
	}
	s.counts.Store(d.ID, counts)
	s.Store.recordProcessing(prepared, nil)
	signalWork(s.conversionWake)
	// Readers that opened after the file rename must also see the committed replacement rows.
	s.translation.feed.reset(d.ID)
	units = len(items)
	*p = prepared
	return nil
}
