package neoread

import (
	"context"
	"database/sql"
	"errors"
	"log/slog"
	"net/http"
	"os"
)

// Controls serialize with worker claims. Cancellation joins processing only,
// leaving independent chat requests and already published results intact.
func (s *processingService) getAssistance(w http.ResponseWriter, r *http.Request) {
	d, e := s.Store.ActiveDocument(r.PathValue("id"))
	if e != nil {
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
	p, err := s.controlAssistance(r.PathValue("id"), req.Action)
	respondProcessing(w, p, err)
}

func respondProcessing(w http.ResponseWriter, p Processing, err error) {
	var rejected translationRejection
	switch {
	case errors.As(err, &rejected):
		fail(w, rejected.status, rejected.message)
	case errors.Is(err, sql.ErrNoRows):
		fail(w, 404, "文档不存在")
	case err != nil:
		fail(w, 500, "无法保存处理任务")
	default:
		respond(w, 200, p)
	}
}

func (s *processingService) controlAssistance(id, action string) (Processing, error) {
	switch action {
	case "pause_conversion", "resume_conversion":
		return s.controlConversions(id, action)
	case "retranslate":
		return s.translation.submitRestart(id, true)
	case "start", "pause", "resume":
	default:
		return Processing{}, translationRejection{400, "无效的辅助阅读操作"}
	}
	defer s.queue.control.lock(id)()
	d, e := s.Store.ActiveDocument(id)
	if e != nil {
		return Processing{}, e
	}
	p, e := s.Store.processing(id)
	if errors.Is(e, sql.ErrNoRows) {
		p = initialProcessing(id)
	} else if e != nil {
		return p, e
	}
	// Initial paper parsing is mandatory. Translation controls must neither
	// cancel its worker nor discard the import-time translation preference.
	if !d.ByChapter && p.Phase == "learning" && !p.Retranslating {
		if action == "pause" {
			return p, translationRejection{409, "论文解析不能暂停；解析完成后可暂停翻译"}
		}
		if !p.Enabled || (p.Status != "queued" && p.Status != "running") {
			if !p.Enabled {
				limit := 0
				p.AutoTranslateMaxPages = &limit
			}
			p.Enabled, p.Status, p.Detail = true, "queued", "等待解析 PDF"
			p.CompletedAt = ""
			if e = s.Store.updateProcessing(p, controlProgress); e != nil {
				return p, e
			}
			return s.Store.processing(id)
		}
		return p, nil
	}
	if s.queue.activeTask(id) != nil {
		s.queue.join(id)
		if p, e = s.Store.processing(id); e != nil {
			return p, e
		}
	}
	p.Enabled = action != "pause"
	p.WaitReason = ""
	p.deferredOCR = nil
	p.TranslationBlocks, p.TranslationScopeKind = nil, ""
	p.CompletedAt = ""
	if p.Enabled {
		options, err := s.translation.retranslationOptions(&p)
		if err != nil {
			return p, err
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
			if layoutErr != nil && !errors.Is(layoutErr, os.ErrNotExist) {
				return p, layoutErr
			}
			direct = layoutErr == nil
		}
		if p.Reparsing {
			p.Detail = "等待重新解析版面"
		} else if direct {
			p.Phase = "translating"
			p.Translating = &ProcessingStage{Status: "queued", Detail: "等待继续翻译"}
		} else {
			p.Phase = "learning"
			p.PagesDone = 0
			p.Translating = nil
		}
	} else {
		p.Status, p.Detail = "paused", "翻译已暂停"
	}

	if p.Enabled {
		e = s.translation.resumeTranslation(p, controlProgress)
	} else {
		e = s.Store.updateProcessing(p, controlProgress)
	}
	if e != nil {
		return p, e
	}
	return s.Store.processing(id)
}

func (s *processingService) controlConversions(doc, action string) (Processing, error) {
	pause := action == "pause_conversion"
	var cancels map[string]context.CancelFunc
	changed := false
	defer func() {
		if changed {
			for _, cancel := range cancels {
				cancel()
			}
			signalWork(s.conversionWake)
		}
	}()
	defer s.Store.processingLocks.lock(doc)()
	if _, err := s.Store.ActiveDocument(doc); err != nil {
		return Processing{}, err
	}
	p, err := s.Store.processing(doc)
	if errors.Is(err, sql.ErrNoRows) {
		return initialProcessing(doc), nil
	}
	if err != nil || p.ConversionsPaused == pause || p.Converting == nil || p.ConversionsDone+p.ConversionsFailed >= p.ConversionsTotal {
		return p, err
	}
	m, err := s.cachedLayout(doc)
	if err == nil {
		err = s.reconcileConversionsLocked(doc, m, func(_ *sql.Tx, p *Processing) error {
			p.ConversionsPaused = pause
			return nil
		})
	}
	if err != nil {
		s.diagnosticEvent(slog.LevelError, "paddle_vl.progress_failed", "documentId", doc, "phase", action)
		return p, err
	}
	changed = true
	if pause {
		if v, ok := s.batchCancels.LoadAndDelete(doc); ok {
			cancels = v.(map[string]context.CancelFunc)
		}
	}
	s.diagnosticEvent(slog.LevelInfo, "paddle_vl.queue_control", "documentId", doc, "action", action, "canceled", len(cancels))
	return s.Store.processing(doc)
}
