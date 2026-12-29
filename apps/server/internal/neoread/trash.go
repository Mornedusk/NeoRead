package neoread

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
)

// Moving to the trash keeps every file and record; only purge removes data.
func (s *Store) TrashedDocuments() ([]Document, error) {
	rows, err := s.DB.Query(`SELECT ` + documentColumns + ` FROM documents WHERE type='pdf' AND deleted_at!='' ORDER BY deleted_at DESC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	docs := []Document{}
	for rows.Next() {
		d, err := scanDocument(rows)
		if err != nil {
			return nil, err
		}
		docs = append(docs, d)
	}
	return docs, rows.Err()
}

func (s *libraryService) trashDocument(w http.ResponseWriter, r *http.Request) {
	s.importMu.Lock()
	defer s.importMu.Unlock()
	d, status, message := s.moveToTrash(r.Context(), r.PathValue("id"))
	if status != 0 {
		fail(w, status, message)
		return
	}
	respond(w, 200, d)
}

// Serialize trash transitions with claims and processing writes. The caller
// holds importMu, which excludes restore even while we unlock to join workers.
func (s *libraryService) lockTrashTransition(id string) func() {
	control := s.queue.control.lock(id)
	release := s.Store.processingLocks.lock(id)
	return func() {
		release()
		control()
	}
}

func processingRunning(p Processing) bool {
	return p.Status == "running" || (p.Translating != nil && p.Translating.Status == "running")
}

type trashWork struct {
	tasks       []*documentTask
	interrupted bool
}

func (s *libraryService) markTrashed(id string) (trashWork, int, string) {
	defer s.lockTrashTransition(id)()
	s.tasks.mu.Lock()
	defer s.tasks.mu.Unlock()
	if s.tasks.deleting[id] {
		return trashWork{}, 409, "文档正在删除"
	}
	d, err := s.Store.Document(id)
	if errors.Is(err, sql.ErrNoRows) {
		return trashWork{}, 404, "文档不存在"
	}
	if err != nil {
		return trashWork{}, 500, "无法读取文档"
	}
	if d.DeletedAt != "" {
		return trashWork{}, 0, ""
	}
	p, err := s.Store.processing(id)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return trashWork{}, 500, "无法读取处理状态"
	}
	// Marking first rejects new work; running work is then cancelled and joined.
	if _, err = s.Store.DB.Exec("UPDATE documents SET deleted_at=? WHERE id=?", now(), id); err != nil {
		return trashWork{}, 500, "无法移到回收站"
	}
	tasks := s.tasks.cancelLocked(id)
	// A claim is visible in active before it registers a document task.
	// deleted_at now excludes replacement claims and new registrations.
	if active := s.queue.activeTask(id); active != nil {
		active.cancel()
		tasks = append(tasks, active)
	}
	return trashWork{tasks: tasks, interrupted: processingRunning(p)}, 0, ""
}

// The caller holds importMu. A non-zero status is an HTTP error for message.
func (s *libraryService) moveToTrash(ctx context.Context, id string) (Document, int, string) {
	work, status, message := s.markTrashed(id)
	if status != 0 {
		return Document{}, status, message
	}
	for _, task := range work.tasks {
		select {
		case <-task.done:
		case <-ctx.Done():
			// The document is already in the trash; the task stops on its own.
			return Document{}, 408, "已移到回收站，后台任务仍在停止"
		}
	}
	if work.interrupted {
		defer s.lockTrashTransition(id)()
		if err := s.requeueInterruptedLocked(id, "已暂停，恢复后继续", true); err != nil {
			return Document{}, 500, "已移到回收站，无法保存中断的处理任务"
		}
	}
	d, err := s.Store.Document(id)
	if err != nil {
		return Document{}, 500, "无法读取文档"
	}
	return d, 0, ""
}

// Cancellation can turn running into failed before the worker exits. Only
// reset such failures when we observed the interruption before cancelling.
func (s *libraryService) requeueInterruptedLocked(id, detail string, interrupted bool) error {
	p, err := s.Store.processing(id)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if p.Status == "complete" || (!interrupted && !processingRunning(p)) {
		return nil
	}
	p.Status, p.Detail = "queued", detail
	return s.Store.updateProcessingLocked(p, restoreInterrupted)
}

func (s *libraryService) restoreDocument(w http.ResponseWriter, r *http.Request) {
	s.importMu.Lock()
	defer s.importMu.Unlock()
	d, err := s.restore(r.PathValue("id"))
	if errors.Is(err, sql.ErrNoRows) {
		fail(w, 404, "文档不存在")
		return
	}
	if err != nil {
		fail(w, 500, "无法恢复文档")
		return
	}
	respond(w, 200, d)
}

// restore is idempotent; the caller holds importMu.
func (s *libraryService) restore(id string) (Document, error) {
	defer s.lockTrashTransition(id)()
	d, err := s.Store.Document(id)
	if err != nil || d.DeletedAt == "" {
		return d, err
	}
	if err = s.requeueInterruptedLocked(id, "继续上次的处理", false); err != nil {
		return d, err
	}
	if _, err = s.Store.DB.Exec("UPDATE documents SET deleted_at='' WHERE id=?", id); err != nil {
		return d, err
	}
	return s.Store.Document(id)
}

func (s *libraryService) trashList(w http.ResponseWriter, r *http.Request) {
	docs, err := s.Store.TrashedDocuments()
	if err != nil {
		fail(w, 500, "无法读取回收站")
		return
	}
	respond(w, 200, docs)
}

func (s *libraryService) emptyTrash(w http.ResponseWriter, r *http.Request) {
	s.importMu.Lock()
	defer s.importMu.Unlock()
	defer s.Store.drainAttachmentCleanup()
	docs, err := s.Store.TrashedDocuments()
	if err != nil {
		fail(w, 500, "无法读取回收站")
		return
	}
	removed := 0
	for _, d := range docs {
		if status, message := s.purgeDocument(r.Context(), d.ID); message != "" {
			respond(w, status, map[string]any{"error": message, "removed": removed})
			return
		}
		removed++
	}
	respond(w, 200, map[string]int{"removed": removed})
}
