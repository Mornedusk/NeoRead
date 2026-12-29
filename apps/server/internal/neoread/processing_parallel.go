package neoread

import (
	"context"
	"errors"
	"fmt"
	"slices"
)

type processingUpdate uint8

const (
	replaceProcessing processingUpdate = iota
	controlProgress
	learningFailure
	chapterLayoutProgress
	checkpointProgress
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
	if op == checkpointProgress {
		current.PagesDone, current.PagesTotal = update.PagesDone, update.PagesTotal
		return current
	}
	if op != controlProgress && op != conversionProgress && (current.isPaused(current.queueStage()) || current.Status == "paused") {
		return current
	}
	switch op {
	case learningFailure:
		// A chapter already handed off to translation owns its own terminal state.
		if current.Phase == "learning" {
			current.Status, current.Detail = update.Status, update.Detail
		}
		return current
	case controlProgress:
		// Queue and assistance commands own the text policy, never the concurrent
		// conversion counters or the published layout revision.
		update.Converting = current.Converting
		update.Paused = current.Paused
		update.ConversionsFailed = current.ConversionsFailed
		update.ConversionsDone, update.ConversionsTotal = current.ConversionsDone, current.ConversionsTotal
		update.LayoutRevision = current.LayoutRevision
		return update
	case reparseLayoutProgress:
		current.Status = update.Status
		fallthrough
	case chapterLayoutProgress:
		current.PagesDone, current.PagesTotal, current.Detail = update.PagesDone, update.PagesTotal, update.Detail
		return current
	case conversionProgress:
		if current.isPaused(stageVision) {
			return current
		}
		current.Converting = update.Converting
		current.ConversionsFailed = update.ConversionsFailed
		current.ConversionsDone, current.ConversionsTotal = update.ConversionsDone, update.ConversionsTotal
		return current
	case translationProgress:
		current.Translating = &ProcessingStage{Status: update.Status, Detail: update.Detail, Warning: update.Warning}
		current.WaitReason = update.WaitReason
		// Admission owns the total for an explicit scope. A worker may still be
		// finishing an earlier subset when new units are appended.
		current.TranslationsDone = update.TranslationsDone
		if len(current.TranslationBlocks) == 0 {
			current.TranslationsTotal = update.TranslationsTotal
		}
		if update.Status == "running" && current.TranslationsTotal > 0 {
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
				// The explicit scope is exhausted. It never authorizes the remaining document.
				if !current.Enabled {
					current.Phase = "ready"
					current.Status, current.Detail = "paused", "等待手动翻译"
				}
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
	if p.isPaused(stageTranslation) {
		p.Status, p.Detail = "paused", "翻译已暂停"
	}
	if p.Status == "paused" {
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

const ocrWait = "ocr"

func (p *Processing) awaitOCR() {
	p.Translating = &ProcessingStage{Status: "waiting", Detail: "等待本地文字识别"}
	p.WaitReason = ocrWait
	aggregateProcessing(p)
}

// Translation starts after the PDF manifest is published.
func (s *processingService) processTranslationStage(ctx context.Context, p *Processing) error {
	if p.Status == "paused" || p.isPaused(p.queueStage()) {
		return nil
	}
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
	// Release the layout lease before the queued translation can be claimed.
	if runErr == nil && p.Reparsing {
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
	if ctx.Err() != nil || errors.Is(runErr, context.Canceled) {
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
		scope, err := s.currentTranslationScope(work)
		switch {
		case err != nil:
			runErr = err
			work.Status, work.Detail = "failed", err.Error()
		case len(scope.dependencies) > 0:
			dependencies = scope.dependencies
			work.awaitOCR()
		case scope.pendingText:
			work.Status, work.Detail = "queued", "等待继续翻译"
		case scope.failedOCR:
			runErr = errors.New("扫描文字识别失败，无法翻译")
			work.Status, work.Detail = "failed", runErr.Error()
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
	if work.Reparsing {
		saveErr = s.Store.updateProcessingLocked(work, reparseLayoutProgress)
	} else if len(dependencies) > 0 {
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
		if rows.Scan(&body) == nil && decodeProcessing(body, &p) == nil {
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

type translationScopeState struct {
	dependencies           []translationKey
	failedOCR, pendingText bool
}

// Admission may extend a running scope. Read the durable selection, immutable
// manifest and exact work rows together under the document lock. A failed
// scan is terminal only after the entire selection has settled.
func (s *processingService) currentTranslationScope(work Processing) (translationScopeState, error) {
	p, err := s.Store.processing(work.DocumentID)
	if err != nil {
		return translationScopeState{}, err
	}
	return s.inspectTranslationScope(p, work.TranslationBlocks)
}

func (s *documentAccess) inspectTranslationScope(p Processing, claimed []string) (translationScopeState, error) {
	var state translationScopeState
	layout, err := s.indexedLayout(p.DocumentID)
	if err != nil {
		return state, err
	}
	m := layout.layoutManifest
	var ids []string
	if len(p.TranslationBlocks) > 0 {
		ids = p.TranslationBlocks
		m = layout.selectIDs(ids)
	}
	items, err := s.translationRecords(p.DocumentID, m, workRows, ids)
	if err != nil {
		return state, err
	}
	// Only text owned by this worker can prevent retiring its subset. OCR
	// dependencies, however, belong to the full durable selection.
	owned := make(map[string]bool, len(claimed))
	for _, id := range claimed {
		owned[id] = true
	}
	var appendedText bool
	for _, item := range items {
		switch item.OCRStatus {
		case "pending", "running":
			b := layout.Blocks[layout.index().byID[item.BlockID]]
			crop, _ := conversionItem(b)
			state.dependencies = append(state.dependencies, crop.key())
		case "failed":
			// Native text remains translatable if its optional OCR failed.
			if item.Conversion == conversionOCR {
				state.failedOCR = true
			}
		}
		if item.Conversion == "" && (item.Status == "pending" || item.Status == "running") {
			if len(owned) == 0 || owned[item.BlockID] {
				state.pendingText = true
			} else {
				appendedText = true
			}
		}
	}
	// A terminal OCR failure cannot strand text admitted during this run.
	state.pendingText = state.pendingText || state.failedOCR && appendedText
	return state, nil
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
