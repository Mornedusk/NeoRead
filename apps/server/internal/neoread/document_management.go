package neoread

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"unicode"
	"unicode/utf8"
)

func metadataText(raw json.RawMessage, limit int, empty bool) (string, error) {
	var value string
	if string(raw) == "null" || json.Unmarshal(raw, &value) != nil {
		return "", errors.New("invalid text")
	}
	value = strings.TrimSpace(value)
	if (!empty && value == "") || utf8.RuneCountInString(value) > limit || strings.ContainsFunc(value, unicode.IsControl) {
		return "", errors.New("invalid text")
	}
	return value, nil
}

type documentTask struct {
	cancel context.CancelFunc
	done   chan struct{}
}

// Register before reading/writing document files. Deletion cancels and joins all
// registered work, and prevents a queued task from starting during cleanup.
func (s *documentAccess) beginDocumentTask(parent context.Context, id string) (context.Context, func(), error) {
	s.tasks.mu.Lock()
	defer s.tasks.mu.Unlock()
	if s.tasks.closed || s.tasks.deleting[id] {
		return nil, nil, errors.New("document is being deleted")
	}
	var deleted string
	if err := s.Store.DB.QueryRowContext(parent, "SELECT deleted_at FROM documents WHERE id=? AND type='pdf'", id).Scan(&deleted); err != nil {
		return nil, nil, err
	}
	if deleted != "" {
		return nil, nil, errors.New("document is in the trash")
	}
	if s.tasks.running == nil {
		s.tasks.running = make(map[string]map[*documentTask]struct{})
	}
	if s.tasks.running[id] == nil {
		s.tasks.running[id] = make(map[*documentTask]struct{})
	}
	ctx, cancel := context.WithCancel(parent)
	task := &documentTask{cancel, make(chan struct{})}
	s.tasks.running[id][task] = struct{}{}
	return ctx, func() {
		cancel()
		s.tasks.mu.Lock()
		defer s.tasks.mu.Unlock()
		delete(s.tasks.running[id], task)
		if len(s.tasks.running[id]) == 0 {
			delete(s.tasks.running, id)
		}
		close(task.done)
	}, nil
}

func (s *libraryService) deleteDocument(w http.ResponseWriter, r *http.Request) {
	// IDs are content hashes: serialize cleanup with reimporting the same file.
	s.importMu.Lock()
	defer s.importMu.Unlock()
	defer s.Store.drainAttachmentCleanup()
	if status, message := s.purgeDocument(r.Context(), r.PathValue("id")); message != "" {
		fail(w, status, message)
		return
	}
	w.WriteHeader(204)
}

// purgeDocument permanently removes a document and its library-owned files.
// The caller holds importMu. It returns a status and message on failure.
func (s *documentAccess) purgeDocument(ctx context.Context, id string) (int, string) {
	s.tasks.mu.Lock()
	if s.tasks.deleting[id] {
		s.tasks.mu.Unlock()
		return 409, "文档正在删除"
	}
	d, err := s.Store.Document(id)
	if errors.Is(err, sql.ErrNoRows) {
		s.tasks.mu.Unlock()
		return 204, ""
	}
	if err != nil {
		s.tasks.mu.Unlock()
		return 500, "无法读取文档"
	}
	if s.tasks.deleting == nil {
		s.tasks.deleting = make(map[string]bool)
	}
	s.tasks.deleting[id] = true
	tasks := s.tasks.cancelLocked(id)
	s.tasks.mu.Unlock()
	defer func() { s.tasks.mu.Lock(); delete(s.tasks.deleting, id); s.tasks.mu.Unlock() }()
	for _, task := range tasks {
		select {
		case <-task.done:
		case <-ctx.Done():
			return 408, "等待后台任务停止超时，请重试"
		}
	}
	tx, err := s.Store.DB.Begin()
	if err != nil {
		return 500, "无法删除文档"
	}
	defer tx.Rollback()
	// FTS virtual tables have no foreign-key cascade.
	_, err = tx.Exec("DELETE FROM document_passages_fts WHERE document_id=?", id)
	if err == nil {
		_, err = tx.Exec("DELETE FROM documents WHERE id=?", id)
	}
	if err == nil {
		err = tx.Commit()
	}
	if err != nil {
		return 500, "删除失败，文档已保留"
	}
	s.Store.processingWriteMu.Lock()
	delete(s.Store.telemetry, id)
	s.Store.processingWriteMu.Unlock()
	defer s.manifests.invalidate(id)
	// Only library-owned copies are removed; the imported source is untouched.
	for _, path := range []string{s.Store.File(d), filepath.Join(s.Store.Root, "cache", id)} {
		if err = os.RemoveAll(path); err != nil {
			log.Printf("document %s deleted; cleanup failed: %v", id, err)
		}
	}
	return 204, ""
}

type documentTasks struct {
	mu       sync.Mutex
	closed   bool
	running  map[string]map[*documentTask]struct{}
	deleting map[string]bool
}

func (t *documentTasks) busy(id string) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.closed || t.deleting[id] || len(t.running[id]) > 0
}

// Never wait for a task under mu. Its completion removes it from running.
func (t *documentTasks) cancelLocked(id string) []*documentTask {
	var tasks []*documentTask
	for task := range t.running[id] {
		task.cancel()
		tasks = append(tasks, task)
	}
	return tasks
}

func (t *documentTasks) shutdown() []*documentTask {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.closed = true
	var tasks []*documentTask
	for id := range t.running {
		tasks = append(tasks, t.cancelLocked(id)...)
	}
	return tasks
}
