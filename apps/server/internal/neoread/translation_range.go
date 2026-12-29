package neoread

import (
	"context"
	"database/sql"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"slices"
	"strings"
	"time"
	"unicode/utf8"
)

type translationRange struct {
	Queued     int  `json:"queued"`
	Characters int  `json:"characters"`
	NextPage   int  `json:"nextPage"`
	Parsing    bool `json:"parsing"`
}

func (m layoutManifest) inRange(span PageRange) layoutManifest {
	var blocks []PDFBlock
	for _, b := range m.Blocks {
		if b.Page >= span.From && b.Page <= span.To {
			blocks = append(blocks, b)
		}
	}
	m.Blocks = blocks
	return m
}

type translationRequest struct {
	document, block string
	chapter         *PageRange
	replace         bool
}

type translationRejection struct {
	status  int
	message string
}

func (e translationRejection) Error() string { return e.message }

func (s *translationService) requestTranslation(w http.ResponseWriter, r *http.Request) {
	var in struct {
		BlockID string `json:"blockId"`
		Force   bool   `json:"force"`
	}
	if decode(w, r, &in) {
		s.respondTranslation(w, translationRequest{document: r.PathValue("id"), block: in.BlockID, replace: in.Force})
	}
}

func (s *translationService) requestTranslationRange(w http.ResponseWriter, r *http.Request) {
	var in struct {
		PageRange
		Retranslate bool `json:"retranslate"`
	}
	if decode(w, r, &in) {
		s.respondTranslation(w, translationRequest{document: r.PathValue("id"), chapter: &in.PageRange, replace: in.Retranslate})
	}
}

func (s *translationService) respondTranslation(w http.ResponseWriter, req translationRequest) {
	result, err := s.submitTranslation(req)
	var rejection translationRejection
	switch {
	case errors.As(err, &rejection):
		fail(w, rejection.status, rejection.message)
	case err != nil:
		fail(w, 500, "无法保存翻译任务")
	case req.chapter != nil:
		respond(w, 202, result)
	default:
		respond(w, 202, map[string]bool{"queued": true})
	}
}

// A plan is a proposed state transition. Constructing it neither cancels a
// worker nor writes anything. Only an accepted plan may cross the join barrier.
type translationPlan struct {
	repairConversions          bool
	conversions                []TranslationBlock
	retryOCR                   []TranslationBlock
	ocrKeys                    []translationKey
	newTranslation             bool
	restart                    *translationRunOptions
	state                      Processing
	result                     translationRange
	preempt                    bool
	restore, previous, pending []TranslationBlock
}

func (s *translationService) submitTranslation(req translationRequest) (result translationRange, err error) {
	defer s.queue.control.lock(req.document)()
	started := time.Now()
	phase := "validation"
	defer func() {
		if !req.replace || (err == nil && result.Queued == 0) {
			return
		}
		level, outcome := slog.LevelInfo, "queued"
		if err != nil {
			level, outcome = slog.LevelError, "failed"
			var rejected translationRejection
			if errors.As(err, &rejected) {
				phase, outcome = "validation", "rejected"
			}
		}
		if req.chapter != nil {
			s.diagnosticEvent(level, "translation.chapter.retranslation", "documentId", req.document, "phase", phase, "outcome", outcome, "count", result.Queued, "durationMs", time.Since(started).Milliseconds())
		} else if err == nil {
			s.diagnosticEvent(level, "translation.block_queued", "documentId", req.document, "blockId", req.block)
		} else if phase == "enqueue" {
			s.diagnosticEvent(level, "translation.block_queue_failed", "documentId", req.document, "errorCode", "save")
		}
	}()
	if req.chapter != nil && s.queue.activeTask(req.document) != nil {
		var plan translationPlan
		unlock := s.Store.processingLocks.lock(req.document)
		plan, err = s.planTranslation(req, false)
		unlock()
		if err != nil {
			return result, err
		}
		if plan.preempt {
			// Document control excludes replacement claims during the join.
			// Keep the durable scope until the new one commits, even across a crash.
			phase = "join"
			s.diagnosticEvent(slog.LevelInfo, "translation.paragraph_preempt.start", "documentId", req.document)
			defer func() {
				level, outcome := slog.LevelInfo, "complete"
				if err != nil {
					level, outcome = slog.LevelError, "failed"
				}
				s.diagnosticEvent(level, "translation.paragraph_preempt.finish", "documentId", req.document, "outcome", outcome, "durationMs", time.Since(started).Milliseconds())
			}()
			s.queue.join(req.document)
		}
	}
	phase = "enqueue"
	return s.enqueueTranslationLocked(req, false)
}

// A chapter worker also enters here. Never join while holding the document lock.
func (s *translationService) enqueueTranslationLocked(req translationRequest, afterLayout bool) (translationRange, error) {
	defer s.Store.processingLocks.lock(req.document)()
	plan, err := s.planTranslation(req, afterLayout)
	if err != nil {
		return translationRange{}, err
	}
	if plan.state.DocumentID == "" {
		return translationRange{}, nil
	}
	if err = s.commitTranslationPlan(plan); err != nil {
		return translationRange{}, err
	}
	return plan.result, nil
}

func (s *translationService) planTranslation(req translationRequest, afterLayout bool) (translationPlan, error) {
	var plan translationPlan
	d, err := s.Store.ActiveDocument(req.document)
	if errors.Is(err, sql.ErrNoRows) {
		return plan, translationRejection{404, "文档不存在"}
	}
	if err != nil {
		return plan, err
	}
	p, err := s.Store.processing(d.ID)
	if errors.Is(err, sql.ErrNoRows) {
		p = initialProcessing(d.ID)
	} else if err != nil {
		return plan, err
	}
	if afterLayout && p.isPaused(stageLayout) {
		return plan, context.Canceled
	}
	if p.Retranslating {
		return plan, translationRejection{409, "正文正在重新解析，请稍后再试"}
	}
	layout, err := s.indexedLayout(d.ID)
	m := layout.layoutManifest
	missing := errors.Is(err, os.ErrNotExist)
	if err != nil && !missing {
		return plan, err
	}
	input := m
	// A failed scan remains addressable by retryDocument, but is no longer
	// active work to append to or a reason to reject a new paragraph request.
	if !missing && p.Chapter == nil && len(p.TranslationBlocks) > 0 && (p.Status == "failed" || p.Status == "queued" && p.ConversionsFailed > 0) {
		scope, err := s.inspectTranslationScope(p, nil)
		if err != nil {
			return plan, err
		}
		if scope.failedOCR && !scope.pendingText && len(scope.dependencies) == 0 {
			p.deferredOCR, p.TranslationBlocks, p.TranslationScopeKind = nil, nil, ""
			p.Translating = nil
		}
	}
	if span := req.chapter; span != nil {
		if span.From < 1 || span.To < span.From {
			return plan, translationRejection{400, "页码范围无效"}
		}
		pages := m.Pages
		if missing {
			if !d.ByChapter {
				return plan, translationRejection{409, "正文仍在解析中"}
			}
			pages = s.bookPageCount(d, nil)
			if pages == 0 {
				pages = span.To
			}
		}
		if span.To > pages && !afterLayout {
			return plan, translationRejection{400, "页码范围无效"}
		}
		input = layout.selectPages(*span)
		plan.result.Parsing = missing || span.unparsed(&m) > 0
		if req.replace && (!d.ByChapter || plan.result.Parsing) {
			return plan, translationRejection{409, "请先完成本章解析和翻译"}
		}
		if afterLayout && (p.Chapter == nil || *p.Chapter != *span || plan.result.Parsing) {
			return plan, translationRejection{409, "本章解析任务已变更"}
		}
		plan.preempt = len(p.TranslationBlocks) > 0 && p.TranslationScopeKind != "chapter"
		if !afterLayout && ((plan.result.Parsing && s.queue.activeTask(d.ID) != nil && !plan.preempt) || p.Chapter != nil) {
			return plan, translationRejection{409, "正在处理其他章节，请稍后再试"}
		}
	} else {
		if req.replace && strings.TrimSpace(req.block) == "" {
			return plan, translationRejection{400, "重新翻译需要指定段落"}
		}
		if req.block == "" && d.ByChapter {
			return plan, translationRejection{400, "图书请按章节翻译"}
		}
		if missing || p.Chapter != nil || req.replace && p.Phase == "learning" {
			return plan, translationRejection{409, "正文仍在解析中"}
		}
		if !req.replace && !p.Enabled {
			return plan, translationRejection{409, "请先开始翻译"}
		}
		if p.TranslationScopeKind == "chapter" && len(p.TranslationBlocks) > 0 {
			return plan, translationRejection{409, "请先暂停或完成当前章节翻译，再重新翻译单个段落"}
		}
		if req.block != "" {
			input = layout.selectIDs([]string{req.block})
		} else {
			input = m.clone()
		}
	}
	if err := s.applyOCR(d.ID, input.Blocks); err != nil {
		return plan, err
	}
	if req.chapter == nil && req.block != "" {
		if len(input.Blocks) == 0 || (!needsTranslation(input.Blocks[0]) && input.Blocks[0].ocrDependency == "") {
			return plan, translationRejection{404, "没有可翻译的段落"}
		}
	}
	ids := input.blockIDs()
	if plan.preempt {
		ids = append(ids, p.TranslationBlocks...)
	}
	rows, err := loadTranslationRows(s.Store.DB, d.ID, ids, plan.preempt || req.replace)
	if err != nil {
		return plan, err
	}
	for _, b := range input.Blocks {
		if item, ok := conversionItem(b); ok {
			if row, found := rows.current[item.key()]; !found || row.Status == "idle" {
				plan.repairConversions = true
				break
			}
		}
	}
	if plan.preempt {
		previous := layout.selectIDs(p.TranslationBlocks)
		if err := s.applyOCR(d.ID, previous.Blocks); err != nil {
			return plan, err
		}
		plan.restore = rows.retract(previous)
		p.deferredOCR = nil
		p.TranslationBlocks, p.TranslationScopeKind = nil, ""
		p.Translating = nil
	}
	if plan.result.Parsing {
		if p.isPaused(stageLayout) {
			return plan, translationRejection{409, "请先继续版面解析"}
		}
		p.setPaused(stageTranslation, false)
		p.Enabled, p.Chapter = true, req.chapter
		p.TranslationScopeKind = "chapter"
		p.Phase, p.Status, p.Detail = "learning", "queued", "等待解析本章"
		p.Translating, p.CompletedAt = nil, ""
		plan.state = p
		return plan, nil
	}
	return plan.queueText(req, p, input, rows, afterLayout)
}

// Resolve a translation request only once its actual source key is known.
func (plan *translationPlan) enqueueText(para translationParagraph, current TranslationBlock, replace bool) bool {
	if current.Status == "complete" {
		if !replace {
			return false
		}
		plan.previous = append(plan.previous, current)
	}
	if replace || current.Status != "pending" && current.Status != "running" {
		item := TranslationBlock{BlockID: para.BlockID, SourceHash: para.SourceHash, Status: "pending", Sentences: []TranslationSentence{}}
		plan.pending = append(plan.pending, item)
		plan.result.Characters += utf8.RuneCountInString(para.Source)
		plan.result.Queued++
	}
	return true
}

// Only a failed scan without usable native prose has a failed dependency.
// Its crop must become runnable in the same transaction as the deferred text.
func (plan *translationPlan) reserveOCR(p *Processing, input layoutManifest, replace bool) []string {
	var scope []string
	for _, b := range input.Blocks {
		if b.ocrDependency == "" {
			continue
		}
		item, _ := conversionItem(b)
		plan.ocrKeys = append(plan.ocrKeys, item.key())
		if b.ocrDependency == "failed" {
			item.Status = "pending"
			plan.retryOCR = append(plan.retryOCR, item)
		}
		plan.repairConversions = plan.repairConversions || b.ocrDependency == "idle" || b.ocrDependency == "failed"
		if p.deferredOCR == nil {
			p.deferredOCR = make(map[string]bool)
		}
		if _, reserved := p.deferredOCR[b.ID]; !reserved || b.ocrDependency == "failed" || b.ocrDependency == "idle" {
			plan.result.Queued++
		}
		p.deferredOCR[b.ID] = p.deferredOCR[b.ID] || replace
		scope = append(scope, b.ID)
	}
	return scope
}

func (plan translationPlan) queueText(req translationRequest, p Processing, input layoutManifest, rows translationRows, afterLayout bool) (translationPlan, error) {
	active := p.Translating != nil && (p.Translating.Status == "running" || p.Translating.Status == "queued")
	plan.newTranslation = !active || plan.preempt
	scope := plan.reserveOCR(&p, input, req.replace)
	for _, para := range input.translationParagraphs() {
		key := translationKey{para.BlockID, para.SourceHash}
		current, saved := rows.current[key]
		status := current.Status
		if !saved && input.Run != "" && rows.translated[para.BlockID] {
			status = "failed"
		}
		if req.replace {
			if req.chapter != nil && status != "complete" && status != "failed" {
				return translationPlan{}, translationRejection{409, "无法开始本章重译，请等待当前翻译完成后重试"}
			}
			if req.chapter == nil && active && (status == "running" || status == "pending") && (p.Enabled || slices.Contains(p.TranslationBlocks, para.BlockID)) {
				return translationPlan{}, nil
			}
		}
		if plan.enqueueText(para, current, req.replace) {
			scope = append(scope, para.BlockID)
		}
	}
	if len(scope) == 0 && !afterLayout {
		if plan.repairConversions && !plan.preempt {
			plan.state, plan.newTranslation = p, false
			return plan, nil
		}
		return translationPlan{}, nil
	}
	p.Chapter = nil
	p.setPaused(stageTranslation, false)
	p.Status = "queued"
	if req.chapter != nil {
		p.Enabled = true
		p.TranslationScopeKind = "chapter"
	} else if req.block != "" && (!p.Enabled || len(p.TranslationBlocks) > 0 || !active) {
		p.TranslationScopeKind = "paragraph"
	}
	if p.TranslationScopeKind != "" {
		if len(p.TranslationBlocks) == 0 {
			p.retiredSuccesses, p.TranslationsDone, p.TranslationsTotal = 0, 0, 0
		}
		seen := map[string]bool{}
		for _, id := range p.TranslationBlocks {
			seen[id] = true
		}
		for _, block := range scope {
			if !seen[block] {
				p.TranslationBlocks = append(p.TranslationBlocks, block)
				p.TranslationsTotal++
			}
		}
	}

	if p.Translating != nil && p.Translating.Status == "running" {
		p.Translating.Detail = translationProgressDetail(p)
	} else {
		p.Translating = &ProcessingStage{Status: "queued", Detail: "等待翻译正文"}
		p.WaitReason = ""
		if afterLayout && len(p.TranslationBlocks) == 0 {
			p.TranslationScopeKind = ""
			p.Translating = &ProcessingStage{Status: "complete", Detail: "已完成"}
		}
	}
	aggregateProcessing(&p)
	if p.Status == "queued" && len(plan.retryOCR) > 0 && len(plan.ocrKeys) == len(p.TranslationBlocks) {
		p.awaitOCR()
	}
	plan.state = p
	return plan, nil
}
