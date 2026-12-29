package neoread

import (
	"database/sql"
	"errors"
	"log/slog"
	"net/http"
)

func (s *processingService) processingControl(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Stage  string `json:"stage"`
		Action string `json:"action"`
	}
	if !decode(w, r, &req) {
		return
	}
	view, err := s.controlProcessing(r.PathValue("id"), req.Stage, req.Action)
	respondProcessing(w, view, err)
}

func (s *processingService) documentProcessingView(doc string) (processingView, error) {
	return s.scanProcessingView(s.Store.DB.QueryRow(processingViewSQL+" AND p.document_id=? AND d.deleted_at=''", doc))
}

func controlApplies(action, status string, paused bool) bool {
	switch action {
	case "pause":
		return !paused && (status == "queued" || status == "running" || status == "waiting")
	case "resume":
		return paused
	case "retry":
		return !paused && status == "failed"
	}
	return false
}

// Serialize commands and claims, but release the mutation lock before joining
// a canceled queue worker: its last write may need to checkpoint progress.
func (s *processingService) controlProcessing(doc, stage, action string) (view processingView, err error) {
	if (stage != stageLayout && stage != stageVision && stage != stageTranslation && stage != "all") || (action != "pause" && action != "resume" && action != "retry") {
		return view, translationRejection{400, "无效的处理阶段或操作"}
	}
	defer s.queue.control.lock(doc)()
	canceled := 0
	defer func() {
		level, outcome := slog.LevelInfo, "complete"
		if err != nil {
			level, outcome = slog.LevelError, "failed"
		}
		if errors.Is(err, sql.ErrNoRows) {
			return
		}
		s.diagnosticEvent(level, "processing.control", "documentId", doc, "stage", stage, "action", action, "outcome", outcome, "canceled", canceled)
	}()
	for _, target := range []string{stageLayout, stageVision, stageTranslation} {
		if stage != "all" && stage != target {
			continue
		}
		unlock := s.Store.processingLocks.lock(doc)
		view, err = s.documentProcessingView(doc)
		if err != nil {
			unlock()
			return view, err
		}
		changed, queueChanged, saveErr := s.controlStageLocked(view, target, action)
		if saveErr != nil {
			unlock()
			return view, saveErr
		}
		if changed && action == "pause" {
			canceled += s.queue.stages.cancel(doc, target)
		}
		unlock()
		if !changed {
			continue
		}
		if queueChanged && action == "pause" {
			if task := s.queue.activeTask(doc); task != nil {
				<-task.done
			}
		}
		switch target {
		case stageLayout:
			signalWork(s.layoutWake)
		case stageVision:
			signalWork(s.conversionWake)
		}
	}
	defer s.Store.processingLocks.lock(doc)()
	return s.documentProcessingView(doc)
}

// The foreground queue has one owner. A book job can run alongside it, so
// changing the layout stage may affect both rows, or only the book.
func (s *processingService) controlStageLocked(v processingView, stage, action string) (changed, queueChanged bool, err error) {
	p := v.Processing
	doc := p.DocumentID
	pause := action == "pause"
	if stage == stageVision {
		changed, err = s.controlVisionLocked(p, action)
		return changed, false, err
	}
	queueChanged = p.queueStage() == stage && controlApplies(action, p.Status, p.isPaused(stage))
	if queueChanged {
		p.setPaused(stage, pause)
		p.Status, p.Detail = "queued", "等待继续处理"
		if pause {
			p.Status, p.Detail = "paused", "版面解析已暂停"
		} else {
			p.CompletedAt = ""
		}
		if stage == stageTranslation {
			if pause {
				p.Detail = "翻译已暂停"
			} else {
				p.WaitReason = ""
				if len(p.TranslationBlocks) == 0 && p.Chapter == nil {
					p.Enabled = true
				}
			}
			if p.Translating != nil {
				p.Translating = &ProcessingStage{Status: p.Status, Detail: p.Detail}
			}
			if action == "retry" {
				return true, true, s.translation.resumeTranslationLocked(p, retryFailed)
			}
		}
	}
	if job := v.BookLayout; stage == stageLayout && job != nil && controlApplies(action, job.Status, job.Status == "paused") {
		next := "queued"
		if pause {
			next = "paused"
		}
		return true, queueChanged, s.transitionBookLayoutLocked(doc, job.Status, next, bookLayoutProgress{}, &p)
	}
	if !queueChanged {
		return false, false, nil
	}
	return true, true, s.Store.updateProcessingLocked(p, replaceProcessing)
}

func (s *processingService) controlVisionLocked(p Processing, action string) (bool, error) {
	if p.Converting == nil || p.Reparsing {
		return false, nil
	}
	eligible := controlApplies(action, p.Converting.Status, p.isPaused(stageVision)) && p.ConversionsDone+p.ConversionsFailed < p.ConversionsTotal
	if action == "retry" {
		eligible = p.ConversionsFailed > 0 && !p.isPaused(stageVision)
	}
	if !eligible {
		return false, nil
	}
	doc := p.DocumentID
	m, err := s.cachedLayout(doc)
	if err != nil {
		return false, err
	}
	var queued []TranslationBlock
	err = s.reconcileConversionsLocked(doc, m, func(tx *sql.Tx, p *Processing) error {
		p.setPaused(stageVision, action == "pause")
		if action != "retry" {
			return nil
		}
		for _, block := range m.Blocks {
			item, ok := conversionItem(block)
			if !ok {
				continue
			}
			item.Status = "pending"
			result, err := retryConversion(tx, doc, item)
			if err != nil {
				return err
			}
			if n, err := result.RowsAffected(); err != nil {
				return err
			} else if n > 0 {
				queued = append(queued, item)
			}
		}
		return nil
	})
	if err == nil && len(queued) > 0 {
		s.translation.publishChanges(doc, queued)
	}
	return true, err
}
