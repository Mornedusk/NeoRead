package neoread

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"neoread.local/server/internal/fault"
)

type ProcessingStage struct {
	Status  string `json:"status"`
	Detail  string `json:"detail"`
	Warning string `json:"warning,omitempty"`
}
type ProcessingPause struct {
	Layout      bool `json:"layout,omitempty"`
	Vision      bool `json:"vision,omitempty"`
	Translation bool `json:"translation,omitempty"`
}

func (p Processing) isPaused(stage string) bool {
	if p.Paused == nil {
		return false
	}
	switch stage {
	case stageLayout:
		return p.Paused.Layout
	case stageVision:
		return p.Paused.Vision
	case stageTranslation:
		return p.Paused.Translation
	}
	return false
}

// Processing snapshots share pointers. Replace the flags instead of mutating a prior snapshot.
func (p *Processing) setPaused(stage string, paused bool) {
	var flags ProcessingPause
	if p.Paused != nil {
		flags = *p.Paused
	}
	switch stage {
	case stageLayout:
		flags.Layout = paused
	case stageVision:
		flags.Vision = paused
	case stageTranslation:
		flags.Translation = paused
	}
	p.Paused = nil
	if flags != (ProcessingPause{}) {
		p.Paused = &flags
	}
}

func (p Processing) queueStage() string {
	if p.Reparsing || p.Phase == "learning" {
		return stageLayout
	}
	return stageTranslation
}

func (p Processing) runnable() bool {
	return p.Status != "paused" && !p.isPaused(p.queueStage()) && (p.Enabled || len(p.TranslationBlocks) > 0)
}

type Processing struct {
	Paused                *ProcessingPause `json:"paused,omitempty"`
	AutoTranslateMaxPages *int             `json:"autoTranslateMaxPages,omitempty"`
	ManualTranslation     bool             `json:"manualTranslation,omitempty"`
	Enabled               bool             `json:"enabled"`
	Retranslating         bool             `json:"retranslating,omitempty"`
	Reparsing             bool             `json:"reparsing,omitempty"`
	LayoutRevision        string           `json:"layoutRevision,omitempty"`
	retiredSuccesses      int
	deferredOCR           map[string]bool // block ID -> replace a completed translation
	// TranslationBlocks isolates explicit units from inactive full-document work.
	TranslationBlocks    []string `json:"translationBlocks,omitempty"`
	TranslationScopeKind string   `json:"translationScopeKind,omitempty"`
	// Chapter is a book chapter waiting for its pages to be parsed.
	Chapter     *PageRange       `json:"chapter,omitempty"`
	Translating *ProcessingStage `json:"translating,omitempty"`
	// OCR can supply text to the translation lane. Formula and table jobs are independent.
	Converting        *ProcessingStage `json:"converting,omitempty"`
	ConversionsDone   int              `json:"conversionsDone,omitempty"`
	ConversionsFailed int              `json:"conversionsFailed,omitempty"`
	ConversionsTotal  int              `json:"conversionsTotal,omitempty"`
	UsageTracked      bool             `json:"usageTracked,omitempty"`
	StartedAt         string           `json:"startedAt,omitempty"`
	CompletedAt       string           `json:"completedAt,omitempty"`
	Incomplete        bool             `json:"incomplete"`
	DocumentID        string           `json:"documentId"`
	Phase             string           `json:"phase"`
	Status            string           `json:"status"`
	PagesDone         int              `json:"pagesDone"`
	PagesTotal        int              `json:"pagesTotal"`
	TranslationsDone  int              `json:"translationsDone"`
	TranslationsTotal int              `json:"translationsTotal"`
	Detail            string           `json:"detail"`
	// WaitReason is "ocr" for local dependencies or a fault kind for an assistant.
	WaitReason string `json:"waitReason,omitempty"`
	Warning    string `json:"warning,omitempty"`
	UpdatedAt  string `json:"updatedAt"`
}
type pdfPageBounds struct {
	X      float64 `json:"x"`
	Y      float64 `json:"y"`
	Width  float64 `json:"width"`
	Height float64 `json:"height"`
}

type pdfOCRLine struct {
	Text   string        `json:"text"`
	Bounds pdfPageBounds `json:"bounds"`
}

type PDFBlock struct {
	TOC *TOCEntry `json:"toc,omitempty"`
	// Derived from the conversion row, never serialized into the layout.
	ocrText       string
	ocrDependency string
	scanText      bool

	ID       string        `json:"id"`
	Page     int           `json:"page"`
	Label    string        `json:"label"`
	Bounds   pdfPageBounds `json:"bounds"`
	Text     string        `json:"text"`
	Image    string        `json:"image,omitempty"`
	Caption  string        `json:"caption,omitempty"`
	OCR      bool          `json:"ocr,omitempty"`
	OCRLines []pdfOCRLine  `json:"ocrLines,omitempty"`
}
type layoutManifest struct {
	// An ID-filtered view cannot prove that a source is unique on its page.
	partialBlocks bool
	Run           string `json:"retranslationRun,omitempty"`
	// PDF document information (Title, Author, …) as read by PDF.js.
	Metadata        map[string]any `json:"metadata"`
	IncompletePages []int          `json:"incompletePages"`
	// ParsedPages lists the pages of a book parsed so far; empty means all.
	ParsedPages []int      `json:"parsedPages,omitempty"`
	Pages       int        `json:"pages"`
	Blocks      []PDFBlock `json:"blocks"`
	Warnings    []string   `json:"warnings"`
}

var blockIDPattern = regexp.MustCompile(`^p[1-9][0-9]*-b[1-9][0-9]*$`)

// Older caches treated every page without a text layer as incomplete. Keep
// wire compatibility while dropping only that obsolete warning, not real errors.
var legacyNoTextWarning = regexp.MustCompile(`第 [0-9]+ 页无可提取文字；尚未接入 OCR，正文不完整。`)

func withoutNoTextWarning(value string) string {
	return strings.TrimSpace(legacyNoTextWarning.ReplaceAllString(value, ""))
}

func normalizeNoTextProcessing(p *Processing) {
	p.Incomplete = false
	p.Warning = withoutNoTextWarning(p.Warning)
	if p.Detail == "部分就绪：有页面缺少可提取文字，尚未接入 OCR" {
		p.Detail = "正文翻译已就绪"
	}
	if p.Translating != nil {
		p.Translating.Warning = withoutNoTextWarning(p.Translating.Warning)
	}
}

// Keep the successful prefix durable across restarts without exposing queue bookkeeping in the API.
type processingRecord struct {
	Processing
	DeferredOCR      map[string]bool `json:"deferredOCR,omitempty"`
	RetiredSuccesses int             `json:"retiredSuccesses,omitempty"`
}

func decodeProcessing(body string, p *Processing) error {
	var record struct {
		processingRecord
		LegacyVision   bool `json:"conversionsPaused"`
		LegacyFailures int  `json:"conversionFailures"`
	}
	if err := json.Unmarshal([]byte(body), &record); err != nil {
		return err
	}
	*p = record.Processing
	if p.Paused != nil && *p.Paused == (ProcessingPause{}) {
		p.Paused = nil
	}
	if record.LegacyVision {
		p.setPaused(stageVision, true)
	}
	if !p.Enabled && p.Phase == "translating" && !p.ManualTranslation && p.Status == "paused" {
		p.setPaused(stageTranslation, true)
	}
	// Older rows encoded one block ID here. Exact dependencies live on the crop rows.
	if strings.HasPrefix(p.WaitReason, "ocr:") {
		p.WaitReason = ocrWait
	}
	if p.ConversionsFailed == 0 {
		p.ConversionsFailed = record.LegacyFailures
	}
	p.retiredSuccesses = record.RetiredSuccesses
	p.deferredOCR = record.DeferredOCR
	normalizeNoTextProcessing(p)
	return nil
}

func (s *Store) processing(id string) (Processing, error) {
	var p Processing
	var body string
	if err := s.DB.QueryRow("SELECT body FROM document_processing WHERE document_id=?", id).Scan(&body); err != nil {
		return p, err
	}
	err := decodeProcessing(body, &p)
	return p, err
}
func (s *Store) saveProcessing(p Processing) error {
	return s.updateProcessing(p, replaceProcessing)
}
func (s *Store) updateProcessing(p Processing, op processingUpdate) error {
	defer s.processingLocks.lock(p.DocumentID)()
	return s.updateProcessingLocked(p, op)
}
func (s *Store) updateProcessingLocked(p Processing, op processingUpdate) error {
	if op != replaceProcessing {
		current, err := s.processing(p.DocumentID)
		if err != nil {
			return err
		}
		p = mergeProcessing(current, p, op)
	}
	if err := writeProcessing(s.DB, p); err != nil {
		return err
	}

	s.recordProcessing(p, nil)
	return nil
}

type processingWriter interface {
	Exec(string, ...any) (sql.Result, error)
}

func writeProcessing(db processingWriter, p Processing) error {
	normalizeNoTextProcessing(&p)
	if p.Paused != nil && *p.Paused == (ProcessingPause{}) {
		p.Paused = nil
	}
	p.UpdatedAt = now()
	record := processingRecord{Processing: p, DeferredOCR: p.deferredOCR}
	if len(p.TranslationBlocks) > 0 {
		record.RetiredSuccesses = p.retiredSuccesses
	}
	b, e := json.Marshal(record)
	if e != nil {
		return e
	}
	_, e = db.Exec("INSERT INTO document_processing(document_id,phase,status,body) VALUES(?,?,?,?) ON CONFLICT(document_id) DO UPDATE SET phase=excluded.phase,status=excluded.status,body=excluded.body", p.DocumentID, p.Phase, p.Status, b)
	return e
}
func initialProcessing(id string) Processing {
	return Processing{UsageTracked: true, DocumentID: id, Phase: "learning", Status: "paused", Detail: "翻译未开始", UpdatedAt: now()}
}

// Rows written before pause controls always ran; keep them runnable so queued,
// interrupted and retried work still continues.
func (s *Store) enableLegacyProcessing() error {
	_, err := s.DB.Exec("UPDATE document_processing SET body=json_set(body,'$.enabled',json('true')) WHERE json_type(body,'$.enabled') IS NULL")
	return err
}

// Imports and explicit reparses capture this preference; settings never wake a job.
// PDF books wait for an explicit chapter request before layout or translation.
func importedProcessing(id string, byChapter bool, value string) Processing {
	p := initialProcessing(id)
	var settings struct {
		AutoTranslateMaxPages *int `json:"autoTranslateMaxPages"`
	}
	if byChapter {
		// Book chapters are parsed and translated when the reader asks.
		p.Enabled, p.Status = true, "queued"
		p.Translating = &ProcessingStage{Status: "complete", Detail: "可按章节翻译"}
		aggregateProcessing(&p)
		return p
	}
	// Automatic translation spends model quota, so it stays off until the user sets a page limit.
	limit := 0
	if value != "" && json.Unmarshal([]byte(value), &settings) == nil && settings.AutoTranslateMaxPages != nil {
		limit = *settings.AutoTranslateMaxPages
	}
	p.AutoTranslateMaxPages = &limit
	p.Enabled, p.Status, p.Detail = true, "queued", "等待解析 PDF"
	return p
}

func initialDocumentProcessing(d Document, settings string) Processing {
	return importedProcessing(d.ID, d.ByChapter, settings)
}
func (s *Store) enqueueDocument(d Document) error {
	var value string
	_ = s.DB.QueryRow("SELECT value FROM settings WHERE key='neoread'").Scan(&value)
	p := initialDocumentProcessing(d, value)
	b, _ := json.Marshal(p)
	_, e := s.DB.Exec("INSERT OR IGNORE INTO document_processing(document_id,phase,status,body) VALUES(?,?,?,?)", d.ID, p.Phase, p.Status, b)
	if e == nil {
		e = s.queueDocumentCorpus(d.ID)
	}
	return e
}
func (s *processingService) processingList(w http.ResponseWriter, r *http.Request) {
	out, e := s.processingViews()
	if e != nil {
		fail(w, 500, "无法读取解析进度")
		return
	}
	respond(w, 200, out)
}

type processingView struct {
	Processing
	BookLayout *bookLayoutProgress  `json:"bookLayout,omitempty"`
	Telemetry  *processingTelemetry `json:"telemetry,omitempty"`
}

const processingViewSQL = `SELECT p.body,d.by_chapter,coalesce(j.status,''),coalesce(j.pages_done,0),coalesce(j.pages_total,0)
 FROM document_processing p JOIN documents d ON d.id=p.document_id
 LEFT JOIN book_layout_jobs j ON j.document_id=d.id WHERE d.type='pdf'`

func (s *processingService) processingViews() ([]processingView, error) {
	rows, e := s.Store.DB.Query(processingViewSQL + " ORDER BY p.rowid DESC")
	if e != nil {
		return nil, e
	}
	defer rows.Close()

	out := []processingView{}
	for rows.Next() {
		view, err := s.scanProcessingView(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, view)
	}
	return out, rows.Err()
}
func (s *processingService) scanProcessingView(row interface{ Scan(...any) error }) (processingView, error) {
	var b string
	var p Processing
	var book bool
	var job bookLayoutProgress
	if err := row.Scan(&b, &book, &job.Status, &job.PagesDone, &job.PagesTotal); err != nil {
		return processingView{}, err
	}
	if decodeProcessing(b, &p) != nil {
		return processingView{}, errors.New("解析进度损坏")
	}
	view := processingView{Processing: p}
	if job.Status != "" {
		view.BookLayout = &job
	}
	if t := s.Store.publishedTelemetry(p.DocumentID); t != nil {
		snapshot := t.snapshot(time.Now(), !book || !bookLayoutActive(job.Status))
		view.Telemetry = &snapshot
	}
	return view, nil
}

func (s *processingService) retryProcessing(w http.ResponseWriter, r *http.Request) {
	p, err := s.retryDocument(r.PathValue("id"))
	respondProcessing(w, p, err)
}
func (s *processingService) retryDocument(id string) (Processing, error) {
	defer s.queue.control.lock(id)()
	d, e := s.Store.ActiveDocument(id)
	if e != nil {
		return Processing{}, e
	}
	p, e := s.Store.processing(d.ID)
	if errors.Is(e, sql.ErrNoRows) {
		e = s.Store.enqueueDocument(d)
		if e == nil {
			p, e = s.Store.processing(d.ID)
		}
	}
	if e != nil {
		return p, e
	}
	if !p.runnable() {
		return p, translationRejection{409, "请先开始翻译"}
	}
	if p.Status == "complete" || p.Status == "running" && !hasFailedStage(p) {
		return p, nil
	}
	p.Status, p.Detail = "queued", "等待继续处理"
	if e = s.translation.resumeTranslation(p, retryFailed); e != nil {
		return p, e
	}
	return s.Store.processing(id)
}
func (s *processingService) documentBlocks(w http.ResponseWriter, r *http.Request) {
	d, e := s.Store.ActiveDocument(r.PathValue("id"))
	if e != nil {
		fail(w, 404, "文档不存在")
		return
	}
	if d.ByChapter {
		if err := s.prioritizeBookLayout(d.ID); err != nil {
			s.diagnosticEvent(slog.LevelWarn, "book.layout.progress_failed", "documentId", d.ID)
		}
	}
	manifest, e := s.readLayout(d.ID)
	if e != nil {
		if !errors.Is(e, os.ErrNotExist) {
			fail(w, 500, "无法读取版面索引")
			return
		}
		respond(w, 200, []PDFBlock{})
		return
	}
	blocks := []PDFBlock{}
	for _, b := range manifest.Blocks {
		// A text crop is inference input only. The reader renders its recognized prose.
		if b.OCR && !isImageAsset(b) && b.Text != "" {
			b.Image = ""
		}
		if b.Image != "" || strings.TrimSpace(b.Text) != "" {
			b.TOC = b.tocEntry()
			blocks = append(blocks, b)
		}
	}
	respond(w, 200, blocks)
}
func (s *documentAccess) analysisDir(id string) string {
	return filepath.Join(s.Store.Root, "cache", id, "analysis")
}
func (s *documentAccess) readLayout(id string) (layoutManifest, error) {
	m, err := s.cachedLayout(id)
	if err == nil {
		m = m.clone()
		err = s.applyOCR(id, m.Blocks)
	}
	return m, err
}

// StartProcessingAsync exposes settings and assets before background recovery.
// The returned stop waits for initialization and all workers before DB closure.
func (s *Server) StartProcessingAsync(parent context.Context) func() {
	ctx, cancel := context.WithCancel(parent)
	ready, done := make(chan struct{}), make(chan struct{})
	s.processing.processingReady = ready
	go func() {
		defer close(done)
		started := time.Now()
		stop := s.StartProcessing(ctx)
		close(ready)
		s.diagnosticEvent(slog.LevelInfo, "startup.processing_ready", "durationMs", time.Since(started).Milliseconds())
		<-ctx.Done()
		// The dispatcher may be waiting for a device probe. Cancel it before
		// joining the workers, which otherwise precedes Server.Close.
		s.processing.vision.Close()
		stop()
	}()
	return func() { cancel(); <-done }
}

// A layout queue keeps imports responsive; the post-layout queue translates.
// Stop waits for children before the library database is closed.
func (s *processingService) start(parent context.Context, background ...func(context.Context)) func() {
	ctx, cancel := context.WithCancel(parent)
	if err := s.Store.recoverUsage(); err != nil {
		log.Printf("cannot recover processing usage: %v", err)
	}
	if err := s.Store.dropSettlingState(); err != nil {
		log.Printf("cannot migrate processing state: %v", err)
	}
	if err := s.Store.enableLegacyProcessing(); err != nil {
		log.Printf("cannot migrate processing state: %v", err)
	}
	if _, err := s.Store.DB.Exec("UPDATE book_layout_jobs SET status='queued' WHERE status IN ('running','failed')"); err != nil {
		s.diagnosticEvent(slog.LevelWarn, "book.layout.recover_failed", "errorCode", fault.KindOf(err))
	}
	s.recoverConversions()
	var workers sync.WaitGroup
	workers.Add(1)
	go func() { defer workers.Done(); s.conversionWorker(ctx) }()
	workers.Add(1)
	go func() { defer workers.Done(); s.sealOriginals(ctx) }()
	if _, e := s.Store.DB.Exec("UPDATE document_corpus_jobs SET status='queued' WHERE status='running'"); e != nil {
		log.Printf("cannot recover document indexing: %v", e)
	}

	if _, e := s.Store.DB.Exec(`INSERT OR IGNORE INTO document_corpus_jobs(document_id,status)
 SELECT d.id,'queued' FROM documents d LEFT JOIN document_corpora c ON c.document_id=d.id
 WHERE d.type='pdf' AND c.document_id IS NULL AND d.deleted_at=''`); e != nil {
		log.Printf("cannot queue document indexing: %v", e)
	}
	rows, e := s.Store.DB.Query("SELECT body FROM document_processing WHERE status='running' OR json_extract(body,'$.translating.status')='running'")
	if e == nil {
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
			if !p.runnable() {
				continue
			}
			p.Status = "queued"
			p.Detail = "继续上次的处理"
			_ = s.Store.updateProcessing(p, recoverRunning)
		}
	}
	for _, phase := range processingLanes(physicalMemoryBytes()) {
		workers.Add(1)
		go func(phase string) {
			defer workers.Done()
			tick := time.NewTicker(time.Second)
			defer tick.Stop()
			for {
				select {
				case <-ctx.Done():
					return
				case <-tick.C:
				}
				p, workContext, task, e := s.queue.claim(ctx, phase)
				if e != nil {
					continue
				}
				work, finish, startErr := s.beginDocumentTask(workContext, p.DocumentID)
				if startErr != nil {
					// Leave a task that could not register runnable for the next poll.
					p.Status = "queued"
					p.Detail = "等待继续处理"
					_ = s.Store.updateProcessing(p, recoverRunning)
					s.queue.finish(p.DocumentID, task)
					continue
				}
				taskID := id()
				taskStarted := time.Now()
				s.diagnosticEvent(slog.LevelInfo, "processing.start", "taskId", taskID, "documentId", p.DocumentID, "phase", phase)
				if phase == "learning" {
					finishStage, stageErr := s.startUsageStage(p.DocumentID, "learning")
					if stageErr != nil {
						e = stageErr
					} else {
						e = s.learnPDF(work, &p)
						if endErr := finishStage(); e == nil {
							e = endErr
						}
					}
				} else {
					e = s.processTranslationStage(work, &p)
				}
				canceled := work.Err() != nil || errors.Is(e, context.Canceled)
				if e != nil && phase == "learning" {
					if canceled {
						p.Status = "queued"
						p.Detail = "已暂停，将在下次启动时继续"
					} else {
						p.Status = "failed"
						p.Detail = e.Error()
					}
					_ = s.Store.updateProcessing(p, learningFailure)
				}
				level := slog.LevelInfo
				kind := fault.Kind("")
				if e != nil && !canceled {
					level = slog.LevelError
					kind = fault.KindOf(e)
				}
				s.diagnosticEvent(level, "processing.finish", "taskId", taskID, "durationMs", time.Since(taskStarted).Milliseconds(), "documentId", p.DocumentID, "phase", phase, "canceled", canceled, "errorCode", kind)
				finish()
				s.queue.finish(p.DocumentID, task)
			}
		}(phase)
	}
	workers.Add(1)
	go func() { defer workers.Done(); s.corpusWorker(ctx) }()
	workers.Add(1)
	go func() { defer workers.Done(); s.bookLayoutWorker(ctx) }()
	for _, worker := range background {
		workers.Go(func() { worker(ctx) })
	}
	return func() { cancel(); workers.Wait() }
}

func (s *processingService) learnPDF(ctx context.Context, p *Processing) error {
	d, e := s.Store.ActiveDocument(p.DocumentID)
	if e != nil {
		return e
	}
	// Persist the refresh before publishing changed layout, so an interrupted
	// parse still prepares its index after restart.
	if e = s.Store.queueDocumentCorpus(d.ID); e != nil {
		return e
	}
	if d.ByChapter {
		if e = s.learnBookChapter(ctx, d, p); e != nil {
			return e
		}
	}
	_, e = s.cachedLayout(d.ID)
	if errors.Is(e, os.ErrNotExist) && !d.ByChapter {
		work := filepath.Join(s.Store.Root, "cache", d.ID, "analysis-work")
		fingerprint, err := s.corpusFingerprint(d)
		if err != nil {
			return err
		}
		if e = s.runCheckpointedLayout(ctx, d, work, fingerprint, p); e != nil {
			return e
		}
		if current, err := s.corpusFingerprint(d); err != nil || current != fingerprint {
			return errors.New("原文或版面已更新，请重新解析")
		}
		if e = s.publishLayout(ctx, d.ID, work, layoutTarget{pages: p.PagesTotal}); e != nil {
			return e
		}
		_, e = s.cachedLayout(d.ID)
	}
	if errors.Is(e, os.ErrNotExist) && d.ByChapter {
		return s.finishLearning(d, p)
	}
	if e != nil {
		return e
	}
	// Publish searchable original passages as part of parsing, before the
	// translation lane. Index failure must not invalidate a successful parse.
	if _, indexErr := s.documentCorpus(ctx, d.ID, nil); indexErr != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		_ = s.Store.queueDocumentCorpus(d.ID)
	}
	return s.finishLearning(d, p)
}

// Chapter admission owns the translation scope. Corpus preparation can overlap
// further admissions and OCR, so derive the final projection under one lock.
func (s *processingService) finishLearning(d Document, p *Processing) error {
	// The paper's automatic translation limit is an input to the parse job.
	// Changing settings while it runs must not change its authorization.
	limit := p.AutoTranslateMaxPages
	defer s.Store.processingLocks.lock(d.ID)()
	latest, e := s.Store.processing(d.ID)
	if e != nil {
		return e
	}
	*p = latest
	if p.isPaused(stageLayout) && p.Phase == "learning" {
		return context.Canceled
	}
	m, e := s.readLayout(d.ID)
	if errors.Is(e, os.ErrNotExist) && d.ByChapter && p.Chapter == nil {
		p.Translating = &ProcessingStage{Status: "complete", Detail: "可按章节翻译"}
		aggregateProcessing(p)
		return s.Store.updateProcessingLocked(*p, replaceProcessing)
	}
	if e != nil {
		return e
	}
	p.PagesDone = m.Pages
	p.PagesTotal = m.Pages
	p.Warning = strings.Join(m.Warnings, " ")
	p.Incomplete = false
	scope := m
	if len(p.TranslationBlocks) > 0 {
		scope = indexLayout(m).selectIDs(p.TranslationBlocks)
	}
	if e = s.queueConversionsLocked(d.ID, m.Blocks, false); e != nil {
		return e
	}
	items, e := s.translations(d.ID, scope)
	if e != nil {
		return e
	}
	if e = s.translation.countTranslationScope(p, items); e != nil {
		return e
	}
	if e = s.conversionProgress(p, m); e != nil {
		return e
	}
	if p.Phase != "learning" && p.Translating != nil {
		return s.Store.updateProcessingLocked(*p, replaceProcessing)
	}
	// A paper in the reader's first language needs no automatic translation;
	// only an explicit request translates it, and a requested reparse is explicit.
	inFirstLanguage := !p.Retranslating && !d.ByChapter &&
		s.sameLanguagePDF(d.Metadata.Language, m)
	if inFirstLanguage || (limit != nil && (*limit == 0 || m.Pages > *limit)) {
		detail := "解析完成，等待手动翻译"
		if inFirstLanguage {
			detail = "解析完成，原文与首语言相同，未自动翻译"
		}
		p.Enabled = false
		p.ManualTranslation = true
		p.Phase, p.Status, p.Detail = "translating", "paused", detail
		p.Translating = &ProcessingStage{Status: "paused", Detail: "等待手动翻译"}
		return s.Store.updateProcessingLocked(*p, replaceProcessing)
	}
	p.AutoTranslateMaxPages = nil
	p.Translating = &ProcessingStage{Status: "queued", Detail: "等待翻译正文"}
	if p.TranslationsDone == p.TranslationsTotal {
		p.Translating.Status = "complete"
	}
	aggregateProcessing(p)
	return s.Store.updateProcessingLocked(*p, replaceProcessing)
}

func (s *processingService) close() {
	tasks := s.tasks.shutdown()
	s.layoutWorkers.close()
	for _, task := range tasks {
		<-task.done
	}
	if s.vision != nil {
		s.vision.Close()
	}
}
