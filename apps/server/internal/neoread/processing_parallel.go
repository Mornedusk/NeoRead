package neoread

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
)

type processingUpdate uint8

const (
	replaceProcessing processingUpdate = iota
	controlProgress
	chapterLayoutProgress
	reparseLayoutProgress
	translationProgress
	conversionProgress
	retryFailed
	wakeWaiting
	recoverRunning
	restoreInterrupted
)

// The translation lane owns its counters and state. Serialize read/merge/write in
// Store so lane progress and queue requests never overwrite each other.
func mergeProcessing(current, update Processing, op processingUpdate) Processing {
	switch op {
	case controlProgress:
		// Queue and assistance commands own the text policy, never the concurrent
		// conversion counters or the published layout revision.
		update.Converting = current.Converting
		update.ConversionsDone, update.ConversionsTotal = current.ConversionsDone, current.ConversionsTotal
		update.LayoutRevision = current.LayoutRevision
		return update
	case chapterLayoutProgress:
		current.PagesDone, current.PagesTotal, current.Detail = update.PagesDone, update.PagesTotal, update.Detail
		return current
	case conversionProgress:
		current.Converting = update.Converting
		current.ConversionsDone, current.ConversionsTotal = update.ConversionsDone, update.ConversionsTotal
		return current
	case translationProgress, reparseLayoutProgress:
		current.Translating = &ProcessingStage{Status: update.Status, Detail: update.Detail, Warning: update.Warning}
		current.WaitReason = update.WaitReason
		// Admission owns the total for an explicit scope. A worker may still be
		// finishing an earlier subset when new units are appended.
		current.TranslationsDone = update.TranslationsDone
		if len(current.TranslationBlocks) == 0 {
			current.TranslationsTotal = update.TranslationsTotal
		}
		if update.Status == "running" && current.TranslationsTotal > 0 && op == translationProgress {
			current.Translating.Detail = translationProgressDetail(current)
		}
		if update.Retranslating {
			current.PagesDone, current.PagesTotal = update.PagesDone, update.PagesTotal
		}
		if update.Status == "complete" {
			current.Retranslating = false
			current.TranslationBlocks = slices.DeleteFunc(current.TranslationBlocks, func(blockID string) bool {
				return slices.Contains(update.TranslationBlocks, blockID)
			})
			if len(update.TranslationBlocks) > 0 && update.Translating != nil {
				current.Translating = update.Translating
			}
			if len(current.TranslationBlocks) > 0 {
				current.retiredSuccesses = update.TranslationsDone
				current.Translating = &ProcessingStage{Status: "queued", Detail: "等待翻译指定段落"}
			} else {
				current.TranslationScopeKind = ""
			}
		}
	case retryFailed, wakeWaiting, recoverRunning, restoreInterrupted:
		if stage := current.Translating; stage != nil {
			reset := stage.Status == "waiting" && (op == wakeWaiting || op == retryFailed || op == restoreInterrupted) ||
				stage.Status == "failed" && (op == retryFailed || op == restoreInterrupted) ||
				stage.Status == "running" && (op == recoverRunning || op == restoreInterrupted)
			if reset {
				current.Translating = &ProcessingStage{Status: "queued", Detail: "等待继续处理"}
				current.WaitReason = ""
			}
		}
		if current.Translating == nil {
			current.Status, current.Detail, current.WaitReason = update.Status, update.Detail, update.WaitReason
		}
	}
	if current.Translating != nil {
		aggregateProcessing(&current)
	}
	return current
}
func aggregateProcessing(p *Processing) {
	normalizeNoTextProcessing(p)
	if !p.Enabled && len(p.TranslationBlocks) == 0 {
		p.Status, p.Detail = "paused", "翻译已暂停"
		return
	}
	if stage := p.Translating; stage != nil && stage.Status != "complete" {
		p.Phase, p.Status, p.Detail = "translating", stage.Status, stage.Detail
		p.CompletedAt = ""
		return
	}
	p.Phase, p.Status, p.Detail = "ready", "complete", "正文翻译已就绪"
	if p.CompletedAt == "" {
		p.CompletedAt = now()
	}
}

func (s *processingService) translateContent(ctx context.Context, p *Processing, input translationInput) error {
	finish, err := s.startUsageStage(p.DocumentID, "translating")
	if err != nil {
		return err
	}
	defer finish()
	wakes := s.queue.wakes.Load()
	p.Phase, p.Detail = "translating", "正在翻译正文"
	if err = s.Store.updateProcessing(*p, translationProgress); err != nil {
		return err
	}
	err = s.translation.settleTranslations(ctx, p, input)
	var blocked agentBlockedError
	if errors.As(err, &blocked) {
		err = s.translation.waitForBlockedAgent(p, blocked, wakes)
	}
	return errors.Join(err, s.translation.refreshTranslationCounts(p, input))
}

func translationProgressDetail(p Processing) string {
	return fmt.Sprintf("正在翻译正文 · %d / %d 段", p.TranslationsDone, p.TranslationsTotal)
}

const ocrWaitPrefix = "ocr:"

func ocrWait(blockID string) string { return ocrWaitPrefix + blockID }

// Translation starts after the PDF manifest is published.
func (s *processingService) processTranslation(ctx context.Context, p *Processing) error {
	if stage := p.Translating; stage != nil && stage.Status != "queued" && stage.Status != "running" {
		if stage.Status == "failed" {
			return errors.New(stage.Detail)
		}
		return nil
	}
	work := *p
	work.Phase, work.Status = "translating", "running"
	work.Warning = ""
	var m layoutManifest
	var runErr error
	if work.Retranslating {
		runErr = s.refreshRetranslationLayout(ctx, &work)
	} else {
		runErr = s.Store.updateProcessing(work, translationProgress)
	}
	if runErr == nil && !work.Enabled && len(work.TranslationBlocks) == 0 {
		latest, err := s.Store.processing(p.DocumentID)
		if err == nil {
			*p = latest
		}
		return err
	}
	if runErr == nil {
		m, runErr = s.readTranslationBlocks(work.DocumentID, work.TranslationBlocks)
	}
	if runErr == nil {
		if work.Retranslating {
			work.PagesDone, work.PagesTotal = m.Pages, m.Pages
		}
		runErr = s.translateContent(ctx, &work, m)
	}
	if ctx.Err() != nil {
		work.Status, work.Detail = "queued", "已暂停，将在下次启动时继续"
	} else if runErr != nil {
		work.Status, work.Detail = "failed", runErr.Error()
	} else if work.Status != "waiting" {
		work.Status, work.Detail = "complete", "已完成"
	}
	defer s.Store.processingLocks.lock(work.DocumentID)()
	var dependencies []translationKey
	agentWaiting := work.Status == "waiting" && runErr == nil
	if runErr == nil && ctx.Err() == nil && !agentWaiting {
		items, readErr := s.translations(work.DocumentID, m)
		if readErr != nil {
			runErr = readErr
			work.Status, work.Detail = "failed", readErr.Error()
		} else {
			// The document lock orders this decision with finishConversion.
			pending := make(map[string]bool)
			for _, item := range items {
				if item.Conversion == conversionOCR && item.OCRStatus == "failed" {
					runErr = errors.New("扫描文字识别失败，无法翻译")
					work.Status, work.Detail = "failed", runErr.Error()
					break
				}
				if item.OCRStatus == "pending" || item.OCRStatus == "running" {
					pending[item.BlockID] = true
				}
				if item.Conversion == "" && (item.Status == "pending" || item.Status == "running") {
					work.Status, work.Detail = "queued", "等待继续翻译"
				}
			}
			if runErr == nil && len(pending) > 0 {
				for _, b := range m.Blocks {
					if pending[b.ID] {
						item, _ := conversionItem(b)
						dependencies = append(dependencies, item.key())
					}
				}
				work.Status, work.Detail, work.WaitReason = "waiting", "等待本地文字识别", ocrWaitPrefix
				if len(dependencies) == 1 {
					work.WaitReason = ocrWait(dependencies[0].block)
				}
			}
		}
	}
	if work.Status == "complete" && len(work.TranslationBlocks) > 0 {
		// Only completed scoped work needs whole-document totals.
		source, err := s.readLayout(work.DocumentID)
		var items []TranslationBlock
		if err == nil {
			items, err = s.translations(work.DocumentID, source)
		}
		if err != nil {
			runErr = err
			work.Status, work.Detail = "failed", err.Error()
		} else {
			// Other scopes determine availability only. Keep this run’s counters.
			stage := &ProcessingStage{Status: "complete", Detail: "已完成"}
			for _, item := range items {
				if item.Conversion != "" {
					continue
				}
				switch item.Status {
				case "failed":
					stage.Status, stage.Detail = "failed", "部分段落翻译失败"
				case "pending", "running":
					if stage.Status != "failed" {
						stage.Status, stage.Detail = "paused", "其余段落等待手动翻译"
					}
				}
			}
			work.Translating = stage
		}
	}
	var saveErr error
	// Capability waits are already published under configMu. Do not overwrite a
	// configuration wake that requeued this lane between return and finalization.
	if len(dependencies) > 0 {
		saveErr = s.waitForOCR(work, dependencies)
	} else if !agentWaiting {
		saveErr = s.Store.updateProcessingLocked(work, translationProgress)
	}
	latest, readErr := s.Store.processing(p.DocumentID)
	if readErr == nil {
		*p = latest
	}
	return errors.Join(runErr, saveErr, readErr)
}

func hasFailedStage(p Processing) bool {
	return p.Translating != nil && p.Translating.Status == "failed"
}

// Image consolidation was removed. Rewrite rows that still carry its lane so
// they aggregate from translation alone; saved transcript files stay on disk.
func (s *Store) dropSettlingState() error {
	rows, err := s.DB.Query("SELECT body FROM document_processing WHERE json_extract(body,'$.settling') IS NOT NULL OR phase='settling'")
	if err != nil {
		return err
	}
	var pending []Processing
	for rows.Next() {
		var body string
		var p Processing
		if rows.Scan(&body) == nil && json.Unmarshal([]byte(body), &p) == nil {
			pending = append(pending, p)
		}
	}
	rows.Close()
	for _, p := range pending {
		if p.Translating == nil {
			// Older rows queued translation behind consolidation.
			p.Translating = &ProcessingStage{Status: "queued", Detail: "等待翻译正文"}
			if p.Status == "complete" {
				p.Translating.Status = "complete"
			}
		}
		aggregateProcessing(&p)
		if err = s.saveProcessing(p); err != nil {
			return err
		}
	}
	return nil
}

func (s *processingService) waitForOCR(work Processing, keys []translationKey) error {
	current, err := s.Store.processing(work.DocumentID)
	if err != nil {
		return err
	}
	p := mergeProcessing(current, work, translationProgress)
	tx, err := s.Store.DB.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err = markOCRDependencies(tx, p.DocumentID, keys, true); err != nil {
		return err
	}
	if err = writeProcessing(tx, p); err != nil {
		return err
	}
	if err = tx.Commit(); err != nil {
		return err
	}
	s.Store.recordProcessing(p, nil)
	signalWork(s.conversionWake)
	return nil
}
