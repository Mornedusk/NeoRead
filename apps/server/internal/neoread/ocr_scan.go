package neoread

import (
	"context"
	"database/sql"
	"errors"
	"log/slog"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

type ocrProbes struct {
	active sync.Map
	gate   sync.Mutex
}

// An empty archive or asset-only page is not evidence of a scan. Look for an
// empty, substantial body region in an old layout before asking the worker to
// verify the original PDF. This prefilter never generates a notice by itself.
func cachedScanCandidate(m layoutManifest) int {
	if m.ScanDetectionVersion >= 1 {
		return 0
	}
	page := 0
	for _, b := range m.Blocks {
		switch b.Label {
		case "text", "vertical_text", "abstract", "content", "reference_content":
			if b.Image == "" && strings.TrimSpace(b.Text) == "" && b.Bounds.Width*b.Bounds.Height >= .025 && (page == 0 || b.Page < page) {
				page = b.Page
			}
		}
	}
	return page
}

func (s *Server) probeCachedScan(d Document, from int) {
	worker, node := os.Getenv("NEOREAD_PROCESSOR"), os.Getenv("NEOREAD_NODE")
	if d.Type != "pdf" || worker == "" || node == "" || ocrModelReady(s.ocrModelDir()) {
		return
	}
	var state int
	if err := s.Store.DB.QueryRow("SELECT state FROM ocr_scan_notices WHERE document_id=?", d.ID).Scan(&state); !errors.Is(err, sql.ErrNoRows) {
		return
	}
	if _, active := s.ocrProbes.active.LoadOrStore(d.ID, struct{}{}); active {
		return
	}
	ctx, finish, err := s.beginDocumentTask(context.Background(), d.ID)
	if err != nil {
		s.ocrProbes.active.Delete(d.ID)
		return
	}
	go func() {
		defer finish()
		defer s.ocrProbes.active.Delete(d.ID)
		if from == 0 {
			m, err := s.readLayout(d.ID)
			if err != nil {
				return
			}
			from = cachedScanCandidate(m)
			if from == 0 {
				return
			}
		}
		s.ocrProbes.gate.Lock()
		defer s.ocrProbes.gate.Unlock()
		if ctx.Err() != nil || ocrModelReady(s.ocrModelDir()) {
			return
		}
		var recorded int
		if err := s.Store.DB.QueryRowContext(ctx, "SELECT state FROM ocr_scan_notices WHERE document_id=?", d.ID).Scan(&recorded); !errors.Is(err, sql.ErrNoRows) {
			return
		}
		s.runCachedScanProbe(ctx, d, node, worker, from)
	}()
}

func (s *Server) runCachedScanProbe(ctx context.Context, d Document, node, worker string, from int) {
	child, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	started, runID := time.Now(), id()
	ortProvider := s.layoutORTProvider()
	s.diagnosticEvent(slog.LevelInfo, "ocr.scan_probe.start", "runId", runID, "documentId", d.ID, "fromPage", from, "ortProvider", ortProvider)
	outcome, reason := "failed", "worker"
	defer func() {
		level := slog.LevelInfo
		if ctx.Err() != nil {
			outcome, reason = "cancelled", "document_task"
		} else if child.Err() == context.DeadlineExceeded {
			outcome, reason = "failed", "timeout"
		}
		if outcome == "failed" {
			level = slog.LevelWarn
		}
		s.diagnosticEvent(level, "ocr.scan_probe.finish", "runId", runID, "documentId", d.ID,
			"outcome", outcome, "ortProvider", ortProvider, "errorCode", reason, "durationMs", time.Since(started).Milliseconds())
	}()
	found := false
	for {
		lastStage := "bootstrap"
		args := []string{"--input", s.Store.File(d), "--scan-only", "--from-page", strconv.Itoa(from)}
		config := layoutConfig{node, worker, ortProvider, "none", ""}
		stderr := &layoutStderr{}
		exitCode, signal, err := s.layoutJob(child, config, runID, d.ID, args, stderr, func(event layoutDiagnostic) error {
			if event.Event == "diagnostic" && event.valid() {
				lastStage = event.Stage
			} else if event.validScan() {
				found = true
				s.recordScan(runID, d.ID, event)
			}
			return nil
		})
		if err == nil {
			break
		}
		if ctx.Err() != nil || child.Err() != nil || ortProvider == "cpu" || !layoutNeedsCPU(lastStage, stderr) {
			return
		}
		s.layoutCPUOnly.Store(true)
		ortProvider = "cpu"
		s.diagnosticEvent(slog.LevelWarn, "pdf.parse.gpu_fallback", "runId", runID, "documentId", d.ID,
			"stage", lastStage, "page", 0, "exitCode", exitCode, "exitCodeHex", layoutExitHex(exitCode), "signal", signal)
	}
	if !found {
		_, err := s.Store.DB.Exec(`INSERT INTO ocr_scan_notices(document_id,state)
			SELECT id,0 FROM documents WHERE id=? ON CONFLICT(document_id) DO NOTHING`, d.ID)
		if err != nil {
			reason = "store"
			return
		}
	}
	outcome, reason = "complete", ""
}
