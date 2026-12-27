package neoread

import (
	"database/sql"
	"errors"
	"log/slog"
	"net/http"
	"time"
)

// Controls serialize with worker claims. Cancellation joins processing only,
// leaving independent chat requests and already published results intact.
func (s *processingService) getAssistance(w http.ResponseWriter, r *http.Request) {
	d, e := s.Store.Document(r.PathValue("id"))
	if e != nil || d.Type != "pdf" {
		fail(w, 404, "文档不存在")
		return
	}
	p, e := s.Store.processing(d.ID)
	if e != nil {
		p = initialProcessing(d.ID)
	}
	respond(w, 200, p)
}
func (s *processingService) setAssistance(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Action string `json:"action"`
	}
	if !decode(w, r, &req) {
		return
	}
	if req.Action == "retranslate" {
		s.translation.requestRetranslation(w, r)
		return
	}
	if req.Action != "start" && req.Action != "pause" && req.Action != "resume" {
		fail(w, 400, "无效的辅助阅读操作")
		return
	}
	s.queue.control.Lock()
	defer s.queue.control.Unlock()
	d, e := s.Store.Document(r.PathValue("id"))
	if e != nil || d.Type != "pdf" {
		fail(w, 404, "文档不存在")
		return
	}
	s.queue.mu.Lock()
	p, e := s.Store.processing(d.ID)
	if e != nil {
		p = initialProcessing(d.ID)
	}
	// Initial paper parsing is mandatory. Translation controls must neither
	// cancel its worker nor discard the import-time translation preference.
	if d.Type == "pdf" && !d.ByChapter && p.Phase == "learning" && !p.Retranslating {
		defer s.queue.mu.Unlock()
		if req.Action == "pause" {
			fail(w, 409, "论文解析不能暂停；解析完成后可暂停翻译")
			return
		}
		if !p.Enabled || (p.Status != "queued" && p.Status != "running") {
			if !p.Enabled {
				limit := 0
				p.AutoTranslateMaxPages = &limit
			}
			p.Enabled, p.Status, p.Detail = true, "queued", "等待解析 PDF"
			p.CompletedAt = ""
			if e = s.Store.saveProcessing(p); e != nil {
				fail(w, 500, "无法恢复解析任务")
				return
			}
			if p, e = s.Store.processing(d.ID); e != nil {
				fail(w, 500, "无法读取处理状态")
				return
			}
		}
		respond(w, 200, p)
		return
	}
	// Disable before joining, so neither serial queue can claim a new stage.
	p.Enabled = false
	p.TranslationBlocks = nil
	p.TranslationScopeKind = ""
	p.Status = "paused"
	if e = s.Store.saveProcessing(p); e != nil {
		s.queue.mu.Unlock()
		fail(w, 500, "无法暂停处理")
		return
	}
	s.queue.joinLocked(d.ID)
	defer s.queue.mu.Unlock()
	// Worker may have published final progress while cancellation was joining.
	if latest, err := s.Store.processing(d.ID); err == nil {
		p = latest
	} else {
		fail(w, 404, "文档不存在")
		return
	}
	p.Enabled = req.Action != "pause"
	p.CompletedAt = ""
	if p.Enabled {
		options, err := s.translation.retranslationOptions(&p)
		if err != nil {
			fail(w, 500, "无法读取翻译任务")
			return
		}
		if options == nil || !options.Automatic {
			p.AutoTranslateMaxPages = nil
			p.ManualTranslation = false
		}
		p.Status, p.Detail = "queued", "等待继续处理"
		// Prepare the complete manifest; cached completed results remain reusable.
		// Completed translations and formula results are reused.
		// A paper with a published layout goes straight to translation; the serial parse
		// lane may be busy with a large import for many minutes.
		direct := p.Retranslating
		if !direct && !d.ByChapter {
			_, layoutErr := s.readLayout(d.ID)
			direct = layoutErr == nil
		}
		if direct {
			p.Phase = "translating"
			p.Translating = &ProcessingStage{Status: "queued", Detail: "等待继续翻译"}
		} else {
			p.Phase = "learning"
			p.PagesDone = 0
			p.Translating = nil
		}
		if e = s.translation.retryFailedTranslations(d.ID); e != nil {
			fail(w, 500, "无法恢复译文")
			return
		}
	} else {
		p.Status, p.Detail = "paused", "翻译已暂停"
	}

	if e = s.Store.saveProcessing(p); e != nil {
		fail(w, 500, "无法保存辅助阅读设置")
		return
	}
	p, _ = s.Store.processing(d.ID)
	respond(w, 200, p)
}

// Callers hold queue.control and queue.mu after validating the chapter.
// Keep claims blocked while dropping queue.mu to join the old worker.
func (s *translationService) preemptParagraphTranslation(id string, source layoutManifest) (Processing, error) {
	p, err := s.Store.processing(id)
	if errors.Is(err, sql.ErrNoRows) {
		return initialProcessing(id), nil
	}
	if err != nil {
		return p, err
	}
	if len(p.TranslationBlocks) == 0 || p.TranslationScopeKind == "chapter" {
		return p, nil
	}
	started := time.Now()
	s.diagnosticEvent(slog.LevelInfo, "translation.paragraph_preempt.start", "documentId", id)
	defer func() {
		level, outcome := slog.LevelInfo, "complete"
		if err != nil {
			level, outcome = slog.LevelError, "failed"
		}
		s.diagnosticEvent(level, "translation.paragraph_preempt.finish", "documentId", id, "outcome", outcome, "durationMs", time.Since(started).Milliseconds())
	}()
	oldBlocks := p.TranslationBlocks
	p.Enabled, p.TranslationBlocks, p.TranslationScopeKind = false, nil, ""
	p.Status = "paused"
	if err = s.Store.saveProcessing(p); err != nil {
		return p, err
	}
	s.queue.joinLocked(id)
	if err = s.retractParagraphTranslations(id, selectTranslationBlocks(source, oldBlocks)); err != nil {
		return p, err
	}
	p, err = s.Store.processing(id)
	if err != nil {
		return p, err
	}
	p.Enabled, p.TranslationBlocks, p.TranslationScopeKind = false, nil, ""
	p.Status, p.Detail = "paused", "旧段落任务已停止"
	p.Translating = &ProcessingStage{Status: "paused", Detail: p.Detail}
	err = s.Store.saveProcessing(p)
	return p, err
}
