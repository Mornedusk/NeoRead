package neoread

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
)

func batchPaper(from int) string { return fmt.Sprintf("paper-%d.md", from) }

// Only a contiguous prefix is resumable. The marker identifies the source,
// while the atomic manifest rename alone advances the durable page count.
func readLayoutCheckpoint(work, key string) (done, total int, err error) {
	marker, err := os.ReadFile(filepath.Join(work, "checkpoint.json"))
	if err != nil {
		return 0, 0, err
	}
	if string(marker) != jsonText(key) {
		return 0, 0, errInvalidLayout
	}
	m, err := readValidatedLayout(filepath.Join(work, "manifest.json"))
	if err != nil {
		return 0, 0, err
	}
	done = len(m.ParsedPages)
	if err = validateLayoutImages(m, work, "", nil); err != nil {
		return 0, 0, err
	}
	if done == 0 {
		// The last private rename seals the manifest. A stopped process may not
		// yet have handed the complete output to the public installer.
		if info, e := os.Stat(filepath.Join(work, "paper.md")); m.Run != "" || e != nil || !info.Mode().IsRegular() {
			return 0, 0, errInvalidLayout
		}
		return m.Pages, m.Pages, nil
	}
	if done >= m.Pages || done%bookLayoutPages != 0 {
		return 0, 0, errInvalidLayout
	}
	if err = (layoutTarget{span: PageRange{1, done}}).check(m); err != nil {
		return 0, 0, err
	}
	for from := 1; from <= done; from += bookLayoutPages {
		if info, e := os.Stat(filepath.Join(work, batchPaper(from))); e != nil || !info.Mode().IsRegular() {
			return 0, 0, errInvalidLayout
		}
	}
	return done, m.Pages, nil
}

// Page events are provisional until the batch commits. Persist only the
// counters on exit, even if the control endpoint has already saved a pause.
func (s *processingService) runCheckpointedLayout(ctx context.Context, d Document, work, key string, p *Processing) (err error) {
	if err = ctx.Err(); err != nil {
		return err
	}
	done, total, readErr := readLayoutCheckpoint(work, key)
	if readErr != nil {
		if !errors.Is(readErr, os.ErrNotExist) {
			s.diagnosticEvent(slog.LevelWarn, "pdf.checkpoint.reset", "documentId", d.ID, "reasonCode", "invalid_or_stale")
		}
		if err = os.RemoveAll(work); err != nil {
			return err
		}
		if err = atomicFile(filepath.Join(work, "checkpoint.json"), []byte(jsonText(key))); err != nil {
			return err
		}
	} else {
		s.diagnosticEvent(slog.LevelInfo, "pdf.checkpoint.resume", "documentId", d.ID, "pagesDone", done, "pagesTotal", total)
	}
	batch := filepath.Join(work, "batch")
	if done != p.PagesDone || total > 0 && total != p.PagesTotal {
		p.PagesDone = done
		if total > 0 {
			p.PagesTotal = total
		}
		if err = s.Store.updateProcessing(*p, checkpointProgress); err != nil {
			return err
		}
	}
	defer func() {
		p.PagesDone = done
		if total > 0 {
			p.PagesTotal = total
		}
		s.Store.recordLayout(d.ID, done, false, p.PagesTotal > 0)
		err = errors.Join(err, s.Store.updateProcessing(*p, checkpointProgress))
	}()
	for total == 0 || done < total {
		if err = ctx.Err(); err != nil {
			return err
		}
		span := PageRange{done + 1, done + bookLayoutPages}
		if total != 0 {
			span.To = min(span.To, total)
		}
		err = s.runLayout(ctx, d, batch, span.From, span.To, p)
		var pages int
		if err == nil {
			pages, err = mergeLayoutBatch(ctx, work, batch, layoutTarget{pages: total, span: span, checkpoint: true})
			if err != nil && ctx.Err() == nil {
				s.diagnosticEvent(slog.LevelError, "pdf.checkpoint.failed", "documentId", d.ID, "fromPage", span.From, "toPage", span.To)
			}
		}
		if e := os.RemoveAll(batch); e != nil {
			s.diagnosticEvent(slog.LevelWarn, "pdf.checkpoint.cleanup_failed", "documentId", d.ID)
		}
		if err != nil {
			return err
		}
		total = pages
		done = min(span.To, total)
	}
	if err = ctx.Err(); err != nil {
		return err
	}
	return os.Remove(filepath.Join(work, "checkpoint.json"))
}

func mergeLayoutBatch(ctx context.Context, work, batch string, target layoutTarget) (int, error) {
	draft, err := prepareLayout(work, batch, target)
	if err != nil {
		return 0, err
	}
	// A separate Markdown fragment per batch makes retries idempotent, even
	// after a crash between the fragment write and the manifest rename.
	name := batchPaper(target.span.From)
	if target.span.To >= draft.pages {
		name = "paper.md"
		var paper bytes.Buffer
		for from := 1; from < target.span.From; from += bookLayoutPages {
			part, err := os.ReadFile(filepath.Join(work, batchPaper(from)))
			if err != nil {
				return 0, err
			}
			paper.Write(part)
			paper.WriteByte('\n')
		}
		paper.Write(draft.paper)
		draft.paper = paper.Bytes()
	}
	return draft.pages, draft.install(ctx, work, batch, name, os.Rename)
}
