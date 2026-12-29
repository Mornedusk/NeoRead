package neoread

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
)

// Control commands and claims serialize per document. Workers never take
// control, so a command may cancel and join without blocking other documents.
// Lock order: control -> Store.processingLocks -> mu. The last protects only
// active references. Never acquire a document lock, do I/O or wait under mu.
type processingQueue struct {
	*serviceContext
	mu      sync.Mutex
	active  map[string]*documentTask
	wakes   atomic.Uint64
	control documentLocks
	stages  stageRegistry
}

func (s *processingQueue) finish(id string, t *documentTask) {
	t.cancel()
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.active, id)
	close(t.done)
}

// wakeProcessing resumes work that waited for a connection. Callers may hold
// configMu (a config save wakes under it), so nothing here takes configMu.
func (s *processingQueue) wakeProcessing() {
	s.wakes.Add(1)
	// Reset only jobs blocked on a missing connection, never interrupted/failed jobs.
	rows, e := s.Store.DB.Query("SELECT body FROM document_processing WHERE status='waiting' OR json_extract(body,'$.translating.status')='waiting'")
	if e != nil {
		return
	}
	var pending []Processing
	for rows.Next() {
		var b string
		var p Processing
		if rows.Scan(&b) == nil && decodeProcessing(b, &p) == nil {
			pending = append(pending, p)
		}
	}
	rows.Close()
	for _, p := range pending {
		if p.WaitReason == ocrWait || !p.runnable() {
			continue
		}
		p.Status = "queued"
		p.Detail = "等待继续处理"
		p.WaitReason = ""
		_ = s.Store.updateProcessing(p, wakeWaiting)
	}
}

func (s *processingQueue) activeTask(id string) *documentTask {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.active[id]
}

// Caller holds control for id, excluding a replacement claim until the
// command has committed. Worker completion needs neither that lock nor SQL.
func (s *processingQueue) join(id string) {
	if task := s.activeTask(id); task != nil {
		task.cancel()
		<-task.done
	}
}

// Documents in the trash keep their queue position until restored.
const claimProcessingSQL = `SELECT p.rowid,p.document_id FROM document_processing p JOIN documents d ON d.id=p.document_id
 WHERE d.type='pdf' AND p.phase=? AND p.status='queued' AND (json_extract(p.body,'$.enabled')=1 OR json_array_length(json_extract(p.body,'$.translationBlocks'))>0)
 AND COALESCE(json_extract(p.body, CASE WHEN p.phase='learning' OR json_extract(p.body,'$.reparsing')=1 THEN '$.paused.layout' ELSE '$.paused.translation' END),0)=0
 AND d.deleted_at='' AND p.rowid>? ORDER BY p.rowid LIMIT 1`

func (s *processingQueue) claim(ctx context.Context, phase string) (Processing, context.Context, *documentTask, error) {
	var p Processing
	var doc string
	var cursor int64
	// A busy document must not prevent another worker claiming the next row.
	for {
		if err := s.Store.DB.QueryRowContext(ctx, claimProcessingSQL, phase, cursor).Scan(&cursor, &doc); err != nil {
			return p, nil, nil, err
		}
		control := s.control.tryLock(doc)
		if control == nil {
			continue
		}
		if s.activeTask(doc) != nil {
			control()
			continue
		}
		release := s.Store.processingLocks.tryLock(doc)
		if release == nil {
			control()
			continue
		}
		defer control()
		defer release()
		break
	}
	// A command may have changed eligibility between selection and admission.
	if _, err := s.Store.ActiveDocument(doc); err != nil {
		return p, nil, nil, err
	}
	p, err := s.Store.processing(doc)
	if err != nil {
		return p, nil, nil, err
	}
	if p.Phase != phase || p.Status != "queued" || !p.runnable() {
		return p, nil, nil, errors.New("processing scope changed")
	}
	p.Status = "running"
	if p.StartedAt == "" {
		p.StartedAt = now()
	}
	p.CompletedAt = ""
	if err := s.Store.updateProcessingLocked(p, replaceProcessing); err != nil {
		return p, nil, nil, err
	}
	stage := p.queueStage()
	if stage == stageLayout {
		// A foreground chapter takes precedence over the background book batch.
		s.stages.cancel(doc, stageLayout)
	}
	work, cancel := s.stages.register(doc, stage, ctx)
	task := &documentTask{cancel: cancel, done: make(chan struct{})}
	s.mu.Lock()
	s.active[p.DocumentID] = task
	s.mu.Unlock()
	return p, work, task, nil
}
