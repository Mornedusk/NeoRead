package neoread

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"sync/atomic"
)

// control serializes changes of processing scope. When both are needed,
// take control before mu. Workers use only mu, so they can always finish.
type processingQueue struct {
	*serviceContext
	mu      sync.Mutex
	active  map[string]*documentTask
	blocked map[string]bool
	wakes   atomic.Uint64
	control sync.Mutex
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
	s.mu.Lock()
	defer s.mu.Unlock()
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
		if rows.Scan(&b) == nil && json.Unmarshal([]byte(b), &p) == nil {
			pending = append(pending, p)
		}
	}
	rows.Close()
	for _, p := range pending {
		if !p.Enabled && len(p.TranslationBlocks) == 0 {
			continue
		}
		p.Status = "queued"
		p.Detail = "等待继续处理"
		p.WaitReason = ""
		_ = s.Store.updateProcessing(p, wakeWaiting)
	}
}

// joinLocked is called with control and mu held. It returns with both held.
// Block new claims only while waiting, so the worker can acquire mu to finish.
func (s *processingQueue) joinLocked(id string) {
	task := s.active[id]
	if task == nil {
		return
	}
	s.blocked[id] = true
	task.cancel()
	s.mu.Unlock()
	<-task.done
	s.mu.Lock()
	delete(s.blocked, id)
}

// Documents in the trash keep their queue position until restored.
const claimProcessingSQL = "SELECT p.body FROM document_processing p JOIN documents d ON d.id=p.document_id WHERE d.type='pdf' AND p.phase=? AND p.status='queued' AND (json_extract(p.body,'$.enabled')=1 OR json_array_length(json_extract(p.body,'$.translationBlocks'))>0) AND d.deleted_at='' ORDER BY p.rowid LIMIT 1"

func (s *processingQueue) claim(ctx context.Context, phase string) (Processing, context.Context, *documentTask, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var p Processing
	var body string
	if err := s.Store.DB.QueryRowContext(ctx, claimProcessingSQL, phase).Scan(&body); err != nil {
		return p, nil, nil, err
	}
	if err := json.Unmarshal([]byte(body), &p); err != nil {
		return p, nil, nil, err
	}
	if s.active[p.DocumentID] != nil || s.blocked[p.DocumentID] {
		return p, nil, nil, errors.New("processing still finishing")
	}
	p.Status = "running"
	if p.StartedAt == "" {
		p.StartedAt = now()
	}
	p.CompletedAt = ""
	if err := s.Store.updateProcessing(p, controlProgress); err != nil {
		return p, nil, nil, err
	}
	work, cancel := context.WithCancel(ctx)
	task := &documentTask{cancel: cancel, done: make(chan struct{})}
	s.active[p.DocumentID] = task
	return p, work, task, nil
}
