package neoread

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"time"

	"neoread.local/server/internal/runtimeenv"
)

// Book PDFs are parsed in the background from import on, independent of
// translation: one batch per run, bounded by the outline chapter and
// bookLayoutPages, starting at the chapter being read. Progress lives in
// book_layout_jobs, never in document_processing, so parsing neither starts
// nor pauses translation.

type bookLayoutProgress struct {
	Status     string `json:"status"`
	PagesDone  int    `json:"pagesDone"`
	PagesTotal int    `json:"pagesTotal"`
}

type bookLayoutState struct {
	mu      sync.Mutex
	locks   map[string]*sync.Mutex
	outline map[string][]int
}

// bookLayoutLock serializes the pages parsed into one book's manifest, shared
// by background batches and requested chapters.
func (s *processingService) bookLayoutLock(id string) *sync.Mutex {
	s.bookLayout.mu.Lock()
	defer s.bookLayout.mu.Unlock()
	if s.bookLayout.locks == nil {
		s.bookLayout.locks = map[string]*sync.Mutex{}
	}
	if s.bookLayout.locks[id] == nil {
		s.bookLayout.locks[id] = &sync.Mutex{}
	}
	return s.bookLayout.locks[id]
}

// queueBookLayout schedules chapter-based PDFs that do not yet have a job.
func (s *Store) queueBookLayout() error {
	_, err := s.DB.Exec(`INSERT OR IGNORE INTO book_layout_jobs(document_id,status)
 SELECT id,'queued' FROM documents WHERE type='pdf' AND by_chapter=1 AND deleted_at=''`)
	return err
}

// prioritizeBookLayout moves an opened book ahead of the others and retries a
// failed parse.
func (s *processingService) prioritizeBookLayout(doc string) error {
	defer s.Store.processingLocks.lock(doc)()
	var status string
	err := s.Store.DB.QueryRow("SELECT status FROM book_layout_jobs WHERE document_id=?", doc).Scan(&status)
	if errors.Is(err, sql.ErrNoRows) || status == "complete" || status == "paused" {
		return nil
	}
	if err != nil {
		return err
	}
	if status == "failed" {
		return s.transitionBookLayoutLocked(doc, status, "queued", bookLayoutProgress{}, nil)
	}
	_, err = s.Store.DB.Exec("UPDATE book_layout_jobs SET priority=? WHERE document_id=?", now(), doc)
	return err
}

func bookLayoutActive(status string) bool { return status == "queued" || status == "running" }

func (s *processingService) bookLayoutWorker(ctx context.Context) {
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-s.layoutWake:
		case <-tick.C:
			if err := s.Store.queueBookLayout(); err != nil {
				continue
			}
		}
		var documentID string
		// A requested chapter owns the layout lane until its pages are parsed.
		err := s.Store.DB.QueryRowContext(ctx, `SELECT j.document_id FROM book_layout_jobs j
 JOIN documents d ON d.id=j.document_id LEFT JOIN document_processing p ON p.document_id=d.id
 WHERE j.status='queued' AND COALESCE(json_extract(p.body,'$.paused.layout'),0)=0 AND d.type='pdf' AND d.by_chapter=1 AND d.deleted_at=''
 AND COALESCE(json_extract(p.body,'$.retranslating'),0)=0 AND NOT
 (COALESCE(p.phase,'')='learning' AND p.status IN ('queued','running'))
 ORDER BY (j.document_id=?) DESC,j.priority DESC, j.rowid LIMIT 1`, s.focus.load().DocumentID).Scan(&documentID)
		if err != nil {
			continue
		}
		work, finish, err := s.beginDocumentTask(ctx, documentID)
		if err != nil {
			continue
		}
		s.runBookLayoutBatch(work, documentID)
		finish()
	}
}

func (s *processingService) runBookLayoutBatch(ctx context.Context, documentID string) {
	lock := s.bookLayoutLock(documentID)
	lock.Lock()
	defer lock.Unlock()
	// Recheck eligibility under the same lock as pause and foreground claims.
	unlock := s.Store.processingLocks.lock(documentID)
	result, err := s.Store.DB.Exec(`UPDATE book_layout_jobs SET status='running' WHERE document_id=? AND status='queued'
 AND NOT EXISTS(SELECT 1 FROM document_processing p WHERE p.document_id=book_layout_jobs.document_id AND
 (json_extract(p.body,'$.paused.layout')=1 OR json_extract(p.body,'$.retranslating')=1 OR (p.phase='learning' AND p.status IN ('queued','running'))))`, documentID)
	if err != nil {
		unlock()
		s.diagnosticEvent(slog.LevelError, "book.layout.progress_failed", "documentId", documentID)
		return
	}
	if n, _ := result.RowsAffected(); n == 0 {
		unlock()
		return
	}
	run, unregister := s.queue.stages.register(documentID, stageLayout, ctx)
	unlock()
	defer unregister()
	started := time.Now()
	batch := bookLayoutBatch{}
	progress, err := s.parseBookBatch(run, documentID, &batch)
	status := "queued"
	switch {
	case err == nil && progress.PagesDone >= progress.PagesTotal && progress.PagesTotal > 0:
		status = "complete"
		// Search already extracts unparsed pages; refresh it once with the
		// parsed geometry rather than after every batch.
		_ = s.Store.queueDocumentCorpus(documentID)
	case err != nil && run.Err() == nil && !errors.Is(err, context.Canceled):
		status = "failed"
	}
	// One terminal event per batch names the book, the chapter and its pages,
	// and the step that failed; pdf.parse.finish with the same pages carries
	// the worker's exit details.
	level, outcome, phase, reason, code := slog.LevelInfo, "complete", "", "", ""
	if err != nil {
		outcome = "canceled"
		var failure *bookLayoutError
		if errors.As(err, &failure) {
			phase, reason, code = failure.phase, failure.reason, failure.code
		}
		if status == "failed" {
			level, outcome = slog.LevelError, "failed"
		}
	}
	if batch.From > 0 || err != nil {
		s.diagnosticEvent(level, "book.layout.batch", "documentId", documentID, "outcome", outcome,
			"jobStatus", status, "phase", phase, "reasonCode", reason, "errorCode", code,
			"fromPage", batch.From, "toPage", batch.To, "chapter", batch.Chapter,
			"chapterStartPage", batch.ChapterStart, "chapters", batch.Chapters,
			"pagesDone", progress.PagesDone, "pagesTotal", progress.PagesTotal,
			"durationMs", time.Since(started).Milliseconds())
	}
	s.finishBookLayout(documentID, status, progress)
}

func (s *processingService) finishBookLayout(documentID, status string, progress bookLayoutProgress) {
	defer s.Store.processingLocks.lock(documentID)()
	var previous string
	err := s.Store.DB.QueryRow("SELECT status FROM book_layout_jobs WHERE document_id=?", documentID).Scan(&previous)
	if err == nil && bookLayoutActive(previous) {
		err = s.transitionBookLayoutLocked(documentID, previous, status, progress, nil)
	}
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		s.diagnosticEvent(slog.LevelError, "book.layout.progress_failed", "documentId", documentID)
	}
}

// Only a queued or running producer can supply more blocks. Commit a change
// of that boundary and the consumer's derived state in the same transaction.
func (s *processingService) transitionBookLayoutLocked(doc, previous, status string, progress bookLayoutProgress, controlled *Processing) error {
	const query = `UPDATE book_layout_jobs SET status=?,pages_done=max(pages_done,?),pages_total=max(pages_total,?),
 priority=CASE WHEN status='failed' AND ?='queued' THEN ? ELSE priority END WHERE document_id=?`
	update := func(db processingWriter) error {
		_, err := db.Exec(query, status, progress.PagesDone, progress.PagesTotal, status, now(), doc)
		return err
	}
	if bookLayoutActive(previous) == bookLayoutActive(status) {
		return update(s.Store.DB)
	}
	m, err := s.cachedLayout(doc)
	if err != nil {
		if status == "complete" {
			return err
		}
		// A failed first batch (or a damaged manifest) leaves no addressable
		// conversion keys. Reconcile the empty set as well, retaining stored rows
		// for the next successful publication.
		m = layoutManifest{}
	}
	if err = s.reconcileConversionsLocked(doc, m, func(tx *sql.Tx, p *Processing) error {
		if controlled != nil {
			*p = *controlled
			p.setPaused(stageLayout, status == "paused")
		}
		return update(tx)
	}); err != nil {
		return err
	}
	if status == "complete" {
		s.Store.editTelemetry(doc, func(t *processingTelemetry) { observe(&t.Layout, progress.PagesDone, false, true, time.Now()) })
	}
	return nil
}

// bookLayoutBatch locates a background batch for diagnostics: its pages and
// the outline chapter they start in. Chapter is 1-based and 0 without an
// outline; titles stay out of the logs.
type bookLayoutBatch struct {
	From, To, Chapter, ChapterStart, Chapters int
}

// bookLayoutError names the step of a batch that failed with a stable reason;
// the wrapped error is never logged because it may carry paths or text.
type bookLayoutError struct {
	phase, reason, code string
	err                 error
}

func (e *bookLayoutError) Error() string { return e.err.Error() }
func (e *bookLayoutError) Unwrap() error { return e.err }

func bookLayoutFailed(phase, reason, code string, err error) error {
	return &bookLayoutError{phase, reason, code, err}
}

// parseBookBatch parses the next unparsed run of pages and reports how many
// pages of the book are parsed afterwards. batch receives the chosen pages.
func (s *processingService) parseBookBatch(ctx context.Context, documentID string, batch *bookLayoutBatch) (bookLayoutProgress, error) {
	progress := bookLayoutProgress{}
	d, err := s.Store.ActiveDocument(documentID)
	if err != nil {
		return progress, bookLayoutFailed("document", "document_unreadable", "store", err)
	}
	var known *layoutManifest
	if m, err := s.readLayout(d.ID); err == nil {
		known = &m
	} else if !errors.Is(err, os.ErrNotExist) {
		return progress, bookLayoutFailed("manifest", "manifest_unreadable", "store", err)
	}
	total := s.bookPageCount(d, known)
	starts := s.bookChapterStarts(ctx, d)
	from, to, ok := s.focus.load().bookBatch(d.ID, known, total, starts, readingPage(d))
	if p, err := s.Store.processing(documentID); err == nil && p.Retranslating {
		ok = false
	}
	if ok {
		*batch = bookLayoutBatch{From: from, To: to, Chapters: len(starts)}
		for i, start := range starts {
			if start <= from {
				batch.Chapter, batch.ChapterStart = i+1, start
			}
		}
		work := filepath.Join(s.Store.Root, "cache", d.ID, "analysis-book-work")
		if err = s.runLayout(ctx, d, work, from, to, nil); err != nil {
			return progress, bookLayoutFailed("layout", "worker_failed", "process", err)
		}
		if err = s.publishLayout(ctx, d.ID, work, layoutTarget{pages: total, span: PageRange{from, to}}); err != nil {
			return progress, bookLayoutFailed("merge", "merge_failed", "save", err)
		}
		m, err := s.readLayout(d.ID)
		if err != nil {
			return progress, bookLayoutFailed("manifest", "manifest_unreadable", "save", err)
		}
		known = &m
		if err = s.translation.publishParsedTranslations(d.ID, m, from, to); err != nil {
			return progress, bookLayoutFailed("publish", "publish_failed", "store", err)
		}
	}
	if known == nil {
		return progress, bookLayoutFailed("page_count", "page_count_unreadable", "parse", errors.New("无法读取 PDF 页数"))
	}
	progress.PagesTotal = known.Pages
	for page := 1; page <= known.Pages; page++ {
		if parsedPage(known, page) {
			progress.PagesDone++
		}
	}
	return progress, nil
}

// publishParsedTranslations tells open readers about the blocks of newly
// parsed pages. Their records stay synthesized idle states: nothing is saved
// or queued, so parsing never starts translation.
func (s *translationService) publishParsedTranslations(id string, m layoutManifest, from, to int) error {
	pages := m.inRange(PageRange{from, to})
	defer s.Store.processingLocks.lock(id)()
	return s.publishBlocks(id, pages, nil)
}

func (f readingFocus) bookBatch(doc string, m *layoutManifest, total int, starts []int, reading int) (int, int, bool) {
	if doc == f.DocumentID {
		for _, page := range f.window() {
			if page < 1 || page > total || parsedPage(m, page) {
				continue
			}
			// Include adjacent gaps in the same batch, even across chapter boundaries.
			from, to := page, page
			for from > max(1, f.Page-2) && !parsedPage(m, from-1) {
				from--
			}
			for to < min(total, f.Page+2) && !parsedPage(m, to+1) {
				to++
			}
			return from, to, true
		}
	}
	return nextBookBatch(m, total, starts, reading)
}

// nextBookBatch picks the first unparsed page at or after the chapter being
// read, wrapping to the start of the book. A batch holds whole chapters up to
// bookLayoutPages, so short chapters share one worker start, and splits only a
// longer chapter; it stops before parsed pages. An unknown page count parses a
// first batch; the layout worker clamps it to the document.
func nextBookBatch(m *layoutManifest, total int, starts []int, reading int) (from, to int, ok bool) {
	if total < 1 {
		if m != nil {
			return 0, 0, false
		}
		return 1, bookLayoutPages, true
	}
	origin := 1
	for _, start := range starts {
		if start <= reading && start <= total {
			origin = start
		}
	}
	for i := range total {
		page := (origin-1+i)%total + 1
		if parsedPage(m, page) {
			continue
		}
		end := min(total, page+bookLayoutPages-1)
		if limit := end; end < total {
			// starts is sorted: end at the last chapter boundary that fits.
			for _, start := range starts {
				if start > page && start-1 <= limit {
					end = start - 1
				}
			}
		}
		for next := page + 1; next <= end; next++ {
			if parsedPage(m, next) {
				end = next - 1
				break
			}
		}
		return page, end, true
	}
	return 0, 0, false
}

func readingPage(d Document) int {
	var progress struct {
		Page int `json:"page"`
	}
	if len(d.Progress) > 0 && json.Unmarshal(d.Progress, &progress) == nil && progress.Page > 0 {
		return progress.Page
	}
	return 1
}

func corpusProcessor() string {
	if worker := os.Getenv("NEOREAD_CORPUS_PROCESSOR"); worker != "" {
		return worker
	}
	if layout := os.Getenv("NEOREAD_PROCESSOR"); layout != "" {
		return filepath.Join(filepath.Dir(layout), "corpus.mjs")
	}
	return ""
}

// bookChapterStarts reads the PDF outline once per run of the app. Chapters
// are the top-level entries, or the children of a single title entry, as in
// the reader's "translate chapter". A missing or unreadable outline leaves
// only the page bound.
func (s *processingService) bookChapterStarts(ctx context.Context, d Document) []int {
	s.bookLayout.mu.Lock()
	starts, cached := s.bookLayout.outline[d.ID]
	s.bookLayout.mu.Unlock()
	if cached {
		return starts
	}
	starts = []int{}
	// Without chapters, batches fall back to the page bound; the reason tells
	// a missing outline apart from a failed extraction.
	started, outcome, reason, entries := time.Now(), "failed", "", 0
	defer func() {
		level := slog.LevelInfo
		if outcome == "failed" {
			level = slog.LevelWarn
		}
		s.diagnosticEvent(level, "book.layout.outline", "documentId", d.ID, "outcome", outcome,
			"reason", reason, "entries", entries, "chapters", len(starts),
			"durationMs", time.Since(started).Milliseconds())
	}()
	worker, node := corpusProcessor(), os.Getenv("NEOREAD_NODE")
	if worker == "" || node == "" {
		reason = "processor_unavailable"
		return starts
	}
	work, err := os.MkdirTemp(filepath.Join(s.Store.Root, "ai-work"), "outline-")
	if err != nil {
		reason = "workdir_failed"
		return starts
	}
	defer os.RemoveAll(work)
	out := filepath.Join(work, "outline.json")
	child, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	cmd := runtimeenv.CommandContext(child, node, worker, "--input", s.Store.File(d), "--output", out, "--outline")
	cmd.Dir = work
	cmd.Env = append(os.Environ(), "ELECTRON_RUN_AS_NODE=1")
	cmd.WaitDelay = 3 * time.Second
	if err := cmd.Run(); err != nil {
		// Retry after a cancellation; a broken outline stays unbounded.
		if ctx.Err() != nil {
			outcome, reason = "canceled", "canceled"
			return starts
		}
		switch {
		case child.Err() == context.DeadlineExceeded:
			reason = "timeout"
		case cmd.ProcessState == nil:
			reason = "start_failed"
		default:
			reason = "exit_failed"
		}
	} else if data, err := os.ReadFile(out); err != nil {
		reason = "output_missing"
	} else {
		var extracted struct {
			Outline []struct {
				Page  int `json:"page"`
				Depth int `json:"depth"`
			} `json:"outline"`
		}
		if json.Unmarshal(data, &extracted) != nil {
			reason = "output_invalid"
		} else if entries = len(extracted.Outline); entries == 0 {
			outcome, reason = "complete", "no_outline"
		} else {
			outcome = "complete"
			// A title bookmark without a destination is dropped, leaving its
			// children as the shallowest entries.
			depth := extracted.Outline[0].Depth
			for _, o := range extracted.Outline {
				depth = min(depth, o.Depth)
			}
			roots := 0
			for _, o := range extracted.Outline {
				if o.Depth == depth {
					roots++
				}
			}
			if roots == 1 {
				depth++
			}
			for _, o := range extracted.Outline {
				if o.Depth == depth && o.Page > 0 && !slices.Contains(starts, o.Page) {
					starts = append(starts, o.Page)
				}
			}
			slices.Sort(starts)
		}
	}
	s.bookLayout.mu.Lock()
	if s.bookLayout.outline == nil {
		s.bookLayout.outline = map[string][]int{}
	}
	s.bookLayout.outline[d.ID] = starts
	s.bookLayout.mu.Unlock()
	return starts
}
