package neoread

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"neoread.local/server/internal/fault"
)

// Parse long chapters in bounded worker runs, continuing automatically.
const bookLayoutPages = 30

const layoutIdleTimeout = 30 * time.Minute

var errLayoutIdle = fault.New(fault.ErrorTimeout, "PDF 解析长时间无进展")

type PageRange struct {
	From int `json:"fromPage"`
	To   int `json:"toPage"`
}

// runLayout parses the PDF into work. from and to bound a book chapter; zero
// parses the whole document. A nil p runs without reporting page progress.
func (s *processingService) runLayout(ctx context.Context, d Document, work string, from, to int, p *Processing) error {
	return s.runLayoutWithIdleTimeout(ctx, d, work, from, to, p, layoutIdleTimeout)
}

// Layout keeps chart/image panels at or above this score; lower values find
// more subfigures. Panels below 0.5 still need a numbered caption to survive.
const (
	defaultLayoutPanelConfidence = 0.25
	minLayoutPanelConfidence     = 0.2
	maxLayoutPanelConfidence     = 0.5
)

func (s *processingService) layoutPanelConfidence() float64 {
	var body string
	var settings struct {
		FigurePanelConfidence *float64 `json:"figurePanelConfidence"`
	}
	if s.Store.DB.QueryRow("SELECT value FROM settings WHERE key='neoread'").Scan(&body) == nil {
		_ = json.Unmarshal([]byte(body), &settings)
	}
	if v := settings.FigurePanelConfidence; v != nil && *v >= minLayoutPanelConfidence && *v <= maxLayoutPanelConfidence {
		return *v
	}
	return defaultLayoutPanelConfidence
}

// A native crash while drawing one page must not cost the whole document:
// the parse runs again without rendering that page, which then keeps only
// its text. A document gets at most this many such pages.
const maxLayoutSkippedPages = 3

func (s *processingService) layoutORTProvider() string {
	if os.Getenv("NEOREAD_ORT_EP") == "cpu" || s.layoutCPUOnly.Load() {
		return "cpu"
	}
	return "auto"
}

// The native session remains allocated during page preparation and output.
// An allocator failure there can also be relieved by a fresh CPU process.
func layoutNeedsCPU(stage string, stderr *layoutStderr) bool {
	if stage == "session_create" || stage == "page_inference" {
		return true
	}
	for _, code := range stderr.nativeCodes() {
		switch code {
		case "javascript_heap_oom", "allocation_failed", "native_bad_alloc":
			return true
		}
	}
	return false
}

func (s *processingService) runLayoutWithIdleTimeout(ctx context.Context, d Document, work string, from, to int, p *Processing, idleTimeout time.Duration) error {
	skip := []int{}
	for {
		ortProvider := s.layoutORTProvider()
		crashed, fallbackCPU, err := s.runLayoutOnce(ctx, d, work, from, to, p, idleTimeout, skip, ortProvider)
		if fallbackCPU {
			continue
		}
		if crashed == 0 || len(skip) == maxLayoutSkippedPages {
			return err
		}
		skip = append(skip, crashed)
	}
}

// runLayoutOnce runs the parser process once. crashed is the page whose
// rendering killed it, or zero for any other outcome; fallbackCPU reports
// whether a GPU session/inference failure switched the server to CPU-only.
func (s *processingService) runLayoutOnce(ctx context.Context, d Document, work string, from, to int, p *Processing, idleTimeout time.Duration, skip []int, ortProvider string) (crashed int, fallbackCPU bool, result error) {
	runID := id()
	started := time.Now()
	lastStage := "prepare"
	lastPage := 0
	exitCode := -1
	signal := ""
	stderr := &layoutStderr{}
	model := s.resolveLocalModel("layout")
	panelConfidence := s.layoutPanelConfidence()
	s.diagnosticEvent(slog.LevelInfo, "pdf.parse.start", "runId", runID, "documentId", d.ID, "fromPage", from, "toPage", to, "modelOrigin", model.Origin, "ortProvider", ortProvider, "panelConfidence", panelConfidence, "skipRenderPages", skip)
	defer func() {
		level := slog.LevelInfo
		outcome := "complete"
		if result != nil {
			level = slog.LevelError
			outcome = "failed"
		}
		s.diagnosticEvent(level, "pdf.parse.finish", "runId", runID, "documentId", d.ID,
			"stage", lastStage, "page", lastPage, "outcome", outcome, "ortProvider", ortProvider, "exitCode", exitCode, "signal", signal,
			"fromPage", from, "toPage", to,
			"exitCodeHex", layoutExitHex(exitCode), "nativeDiagnostics", stderr.nativeCodes(), "nativeTrace", stderr.nativeTrace(),
			"durationMs", time.Since(started).Milliseconds(), "stderrBytes", stderr.total,
			"stderrFingerprint", stderr.fingerprint(), "stderrTruncated", stderr.total > int64(len(stderr.tail)),
			"canceled", ctx.Err() != nil)
	}()
	worker := os.Getenv("NEOREAD_PROCESSOR")
	node := os.Getenv("NEOREAD_NODE")
	if worker == "" || node == "" {
		return 0, false, fault.New(fault.ErrorLocalParse, "本地解析程序未启动，请重新构建并打开 NeoRead")
	}
	if err := os.RemoveAll(work); err != nil {
		return 0, false, fault.New(fault.ErrorSave, "无法清理未完成的解析")
	}
	// A long scan can take hours while making steady page progress. Bound
	// inactivity instead of total runtime, while retaining caller cancellation.
	child, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	idle := time.AfterFunc(idleTimeout, func() { cancel(errLayoutIdle) })
	defer idle.Stop()
	args := []string{"--input", s.Store.File(d), "--output", work,
		"--panel-confidence", strconv.FormatFloat(panelConfidence, 'f', -1, 64)}
	if from > 0 {
		args = append(args, "--from-page", strconv.Itoa(from), "--to-page", strconv.Itoa(to))
	}
	if len(skip) > 0 {
		pages := make([]string, len(skip))
		for i, page := range skip {
			pages[i] = strconv.Itoa(page)
		}
		args = append(args, "--skip-render", strings.Join(pages, ","))
	}
	var saveErr error
	lastStage = "bootstrap"
	if model.Error != "" {
		return 0, false, fault.New(fault.ErrorLocalParse, model.Error)
	}
	base := 0
	if from > 0 {
		if m, e := s.cachedLayout(d.ID); e == nil {
			base = len(m.ParsedPages)
		}
	}
	done := base
	s.Store.recordLayout(d.ID, done, true, false)
	defer func() { s.Store.recordLayout(d.ID, done, false, result == nil && from == 0) }()
	config := layoutConfig{node, worker, ortProvider, model.Path}
	var err error
	exitCode, signal, err = s.layoutJob(child, config, runID, d.ID, args, stderr, func(event layoutDiagnostic) error {
		switch event.Event {
		case "diagnostic":
			if !event.valid() {
				return nil
			}
			idle.Reset(idleTimeout)
			lastStage, lastPage = event.Stage, event.Page
			level := slog.LevelInfo
			if event.Status == "failed" {
				level = slog.LevelError
			}
			s.diagnosticEvent(level, "pdf.parse.stage", "runId", runID, "documentId", d.ID,
				"stage", event.Stage, "status", event.Status, "page", event.Page,
				"durationMs", event.DurationMs, "errorType", event.ErrorType,
				"errorCode", event.ErrorCode, "errorFingerprint", event.ErrorFingerprint,
				"executionProvider", event.ExecutionProvider, "onnxVersion", event.OnnxVersion, "nodeVersion", event.NodeVersion, "electronVersion", event.ElectronVersion,
				"rssBytes", event.RSSBytes, "heapUsedBytes", event.HeapUsedBytes,
				"externalBytes", event.ExternalBytes, "freeMemoryBytes", event.FreeMemoryBytes,
				"totalMemoryBytes", event.TotalMemoryBytes)
			return nil
		case "page":
			if event.Page < 1 || event.Total < event.Page {
				return nil
			}
			idle.Reset(idleTimeout)
			done = base + event.Page - max(1, from) + 1
			s.Store.recordLayout(d.ID, done, true, true)
			if p == nil {
				return nil
			}
			p.PagesDone, p.PagesTotal = event.Page, event.Total
			p.Detail = fmt.Sprintf("已解析 %d / %d 页", event.Page, event.Total)
			if from > 0 {
				p.PagesDone, p.PagesTotal = event.Page-from+1, min(to, event.Total)-from+1
				p.Detail = fmt.Sprintf("正在解析本章 · %d / %d 页", p.PagesDone, p.PagesTotal)
			}
		default:
			return nil
		}
		if p.Retranslating {
			saveErr = s.Store.updateProcessing(*p, reparseLayoutProgress)
		} else if p.Chapter != nil {
			saveErr = s.Store.updateProcessing(*p, chapterLayoutProgress)
		} else {
			saveErr = s.Store.updateProcessing(*p, controlProgress)
		}
		return saveErr
	})
	if errors.Is(context.Cause(child), errLayoutIdle) {
		lastStage = "timeout"
		return 0, false, errLayoutIdle
	}
	if ctx.Err() != nil {
		return 0, false, ctx.Err()
	}
	if saveErr != nil {
		return 0, false, fault.New(fault.ErrorSave, "无法保存解析进度")
	}
	if err != nil {
		if ortProvider != "cpu" && layoutNeedsCPU(lastStage, stderr) {
			s.layoutCPUOnly.Store(true)
			fallbackCPU = true
			s.diagnosticEvent(slog.LevelWarn, "pdf.parse.gpu_fallback", "runId", runID, "documentId", d.ID,
				"stage", lastStage, "page", lastPage, "exitCode", exitCode, "exitCodeHex", layoutExitHex(exitCode), "signal", signal)
		} else if lastStage == "page_render" && layoutCrashed(signal, exitCode) {
			crashed = lastPage
		}
		return crashed, fallbackCPU, fault.New(fault.ErrorLocalParse, "PDF 解析未完成。请检查文件，或重新构建或安装 NeoRead 后重试")
	}
	return 0, false, nil
}

func parsedPage(m *layoutManifest, page int) bool {
	return m != nil && (len(m.ParsedPages) == 0 || slices.Contains(m.ParsedPages, page))
}

// chapterWindow returns the next pages of [from, to] that still need work:
// it starts at the first unparsed page or the first page with untranslated
// paragraphs and extends to the end of the requested chapter.
func chapterWindow(m *layoutManifest, items []TranslationBlock, from, to int) (start, end int, ok bool) {
	open := map[int]bool{}
	if m != nil {
		to = min(to, m.Pages)
		status := map[string]string{}
		for _, t := range items {
			if t.Conversion == "" {
				status[t.BlockID] = t.Status
			}
		}
		for _, b := range m.Blocks {
			if s := status[b.ID]; s == "idle" || s == "failed" || s == "pending" || s == "running" {
				open[b.Page] = true
			}
		}
	}
	if gap, missing := (PageRange{from, to}).nextMissing(m); missing {
		start = gap.From
		ok = true
	}
	for page := range open {
		if page >= from && page <= to && (!ok || page < start) {
			start, ok = page, true
		}
	}
	if !ok {
		return 0, 0, false
	}
	return start, to, true
}

// Use an independent total whenever the PDF page tree is readable. Only
// a first batch with an unknown total may rely on the worker to clamp to EOF.
func (s *documentAccess) bookPageCount(d Document, known *layoutManifest) int {
	if known != nil {
		return known.Pages
	}
	total, _ := pdfPageCount(s.Store.File(d))
	return total
}

// Counting and choosing the next bounded run need no allocation per page,
// even when the page tree is missing and the client supplied a large end.
func (span PageRange) unparsed(m *layoutManifest) int {
	if m == nil {
		return span.To - span.From + 1
	}
	span.To = min(span.To, m.Pages)
	if span.From > span.To || len(m.ParsedPages) == 0 {
		return 0
	}
	count := span.To - span.From + 1
	for _, p := range m.ParsedPages {
		if p >= span.From && p <= span.To {
			count--
		}
	}
	return count
}

func (span PageRange) nextMissing(m *layoutManifest) (PageRange, bool) {
	if m != nil && len(m.ParsedPages) == 0 {
		return PageRange{}, false
	}
	parsed := map[int]bool{}
	if m != nil {
		for _, page := range m.ParsedPages {
			parsed[page] = true
		}
	}
	for span.From <= span.To && parsed[span.From] {
		if span.From == span.To {
			return PageRange{}, false
		}
		span.From++
	}
	if span.From > span.To {
		return PageRange{}, false
	}
	last := span.From
	for last < span.To && last-span.From < bookLayoutPages-1 && !parsed[last+1] {
		last++
	}
	return PageRange{span.From, last}, true
}

// learnBookChapter parses the missing pages of a requested chapter, merges
// them into the manifest and queues the chapter's translation.
func (s *processingService) learnBookChapter(ctx context.Context, d Document, p *Processing) error {
	if p.Chapter == nil {
		return nil
	}
	var known *layoutManifest
	var items []TranslationBlock
	if m, err := s.readLayout(d.ID); err == nil {
		known = &m
		chapter := m.inRange(*p.Chapter)
		if items, err = s.translationRecords(d.ID, chapter, workRows, chapter.blockIDs()); err != nil {
			return err
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if start, end, ok := chapterWindow(known, items, p.Chapter.From, p.Chapter.To); ok {
		// The requested chapter goes ahead of background book parsing.
		s.interruptBookLayout(d.ID)
		lock := s.bookLayoutLock(d.ID)
		lock.Lock()
		defer lock.Unlock()
		if m, err := s.readLayout(d.ID); err == nil {
			known = &m
		} else if !errors.Is(err, os.ErrNotExist) {
			return err
		}
		total := s.bookPageCount(d, known)
		for {
			span, ok := (PageRange{start, end}).nextMissing(known)
			if !ok {
				break
			}
			if err := ctx.Err(); err != nil {
				return err
			}
			work := filepath.Join(s.Store.Root, "cache", d.ID, "analysis-work")
			if err := s.runLayout(ctx, d, work, span.From, span.To, p); err != nil {
				return err
			}
			if err := s.publishLayout(ctx, d.ID, work, layoutTarget{pages: total, span: span}); err != nil {
				return err
			}
			m, err := s.readLayout(d.ID)
			if err != nil {
				return err
			}
			known = &m
			total = m.Pages
			end = min(end, m.Pages)
		}
	}
	// Admit new crops before choosing translation keys for this chapter.
	if err := s.admitBookConversions(d.ID); err != nil {
		return err
	}
	_, err := s.translation.enqueueTranslationLocked(translationRequest{document: d.ID, chapter: p.Chapter}, true)
	if err == nil {
		*p, err = s.Store.processing(d.ID)
	}
	if err != nil {
		return err
	}
	p.Chapter = nil
	return nil
}
