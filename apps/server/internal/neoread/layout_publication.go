package neoread

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
)

const maxLayoutBytes = 32 << 20

var errInvalidLayout = errors.New("版面索引无效")

// Retain the processor's original properties only when rewriting a manifest.
// Reader snapshots need neither the opaque fields nor a second copy of text.
type layoutFields struct {
	root   map[string]json.RawMessage
	blocks map[string]json.RawMessage
}

func readValidatedLayout(path string) (layoutManifest, error) {
	return readManifest(path, nil)
}

func readManifest(path string, fields *layoutFields) (layoutManifest, error) {
	f, err := os.Open(path)
	if err != nil {
		return layoutManifest{}, err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, maxLayoutBytes+1))
	if err != nil {
		return layoutManifest{}, err
	}
	return decodeManifest(data, fields)
}

func decodeManifest(data []byte, fields *layoutFields) (layoutManifest, error) {
	var m layoutManifest
	if len(data) > maxLayoutBytes {
		return m, fmt.Errorf("%w：版面索引过大", errInvalidLayout)
	}
	if json.Unmarshal(data, &m) != nil || m.Pages < 1 || (m.Run != "" && !validLayoutRun(m.Run)) {
		return layoutManifest{}, errInvalidLayout
	}
	pages := map[int]bool{}
	for _, page := range m.ParsedPages {
		if page < 1 || page > m.Pages || pages[page] {
			return layoutManifest{}, fmt.Errorf("%w：页码无效", errInvalidLayout)
		}
		pages[page] = true
	}
	ids := map[string]bool{}
	for _, b := range m.Blocks {
		if ids[b.ID] || !blockIDPattern.MatchString(b.ID) || !strings.HasPrefix(b.ID, "p"+strconv.Itoa(b.Page)+"-") || b.Page < 1 || b.Page > m.Pages || (len(pages) > 0 && !pages[b.Page]) || !b.Bounds.valid() || (b.Image != "" && !validBlockImage(b)) {
			return layoutManifest{}, fmt.Errorf("%w：版面位置无效", errInvalidLayout)
		}
		ids[b.ID] = true
	}
	if fields != nil {
		var blocks []json.RawMessage
		if json.Unmarshal(data, &fields.root) != nil || json.Unmarshal(fields.root["blocks"], &blocks) != nil || len(blocks) != len(m.Blocks) {
			return layoutManifest{}, errInvalidLayout
		}
		fields.blocks = make(map[string]json.RawMessage, len(blocks))
		for i, b := range m.Blocks {
			fields.blocks[b.ID] = blocks[i]
		}
		delete(fields.root, "blocks")
	} else {
		m.IncompletePages = nil
		warnings := []string{}
		for _, w := range m.Warnings {
			if value := withoutNoTextWarning(w); value != "" {
				warnings = append(warnings, value)
			}
		}
		m.Warnings = warnings
	}
	return m, nil
}

func (r pdfPageBounds) valid() bool {
	return r.X >= 0 && r.Y >= 0 && r.Width > 0 && r.Height > 0 && r.X+r.Width <= 1.001 && r.Y+r.Height <= 1.001
}

type layoutTarget struct {
	checkpoint bool
	pages      int
	span       PageRange
	run        string
}

func (t layoutTarget) check(m layoutManifest) error {
	if t.pages > 0 && m.Pages != t.pages || m.Run != "" {
		return errInvalidLayout
	}
	if t.span.From == 0 {
		if len(m.ParsedPages) != 0 {
			return errInvalidLayout
		}
		return nil
	}
	// Only the worker can clamp to EOF when the PDF page tree was unreadable.
	end := min(t.span.To, m.Pages)
	if end < t.span.From || len(m.ParsedPages) != end-t.span.From+1 {
		return fmt.Errorf("%w：解析未返回请求的页面", errInvalidLayout)
	}
	for _, page := range m.ParsedPages {
		if page < t.span.From || page > end {
			return errInvalidLayout
		}
	}
	return nil
}

func (fields *layoutFields) set(key string, value any) error {
	b, err := json.Marshal(value)
	if err == nil {
		fields.root[key] = b
	}
	return err
}

// A range replaces exactly its pages, including pages with no blocks.
func (fields *layoutFields) merge(current, added layoutManifest, extra layoutFields) ([]PDFBlock, error) {
	if current.Pages != added.Pages {
		return nil, errInvalidLayout
	}
	keep := func(page int) bool { return !slices.Contains(added.ParsedPages, page) }
	blocks := slices.DeleteFunc(current.Blocks, func(b PDFBlock) bool { return !keep(b.Page) })
	for _, b := range added.Blocks {
		fields.blocks[b.ID] = extra.blocks[b.ID]
	}
	blocks = append(blocks, added.Blocks...)
	slices.SortStableFunc(blocks, func(a, b PDFBlock) int { return a.Page - b.Page })
	parsed := current.ParsedPages
	if len(parsed) > 0 {
		parsed = append(parsed, added.ParsedPages...)
		slices.Sort(parsed)
		parsed = slices.Compact(parsed)
	}
	incomplete := slices.DeleteFunc(current.IncompletePages, func(p int) bool { return !keep(p) })
	incomplete = append(incomplete, added.IncompletePages...)
	slices.Sort(incomplete)
	warnings := current.Warnings
	for _, w := range added.Warnings {
		if !slices.Contains(warnings, w) {
			warnings = append(warnings, w)
		}
	}
	for key, value := range map[string]any{"parsedPages": parsed, "incompletePages": incomplete, "warnings": warnings} {
		if err := fields.set(key, value); err != nil {
			return nil, err
		}
	}
	return blocks, nil
}

type layoutDraft struct {
	pages  int
	data   []byte
	images map[string]string // published name -> work file
	paper  []byte
}

func prepareLayout(dir, work string, target layoutTarget) (layoutDraft, error) {
	draft := layoutDraft{images: map[string]string{}}
	var fields layoutFields
	added, err := readManifest(filepath.Join(work, "manifest.json"), &fields)
	if err != nil {
		return draft, err
	}
	if err = target.check(added); err != nil {
		return draft, err
	}
	draft.pages = added.Pages
	blocks := added.Blocks
	var currentFields layoutFields
	if target.span.From != 0 {
		current, readErr := readManifest(filepath.Join(dir, "manifest.json"), &currentFields)
		if readErr == nil {
			if target.checkpoint && (len(current.ParsedPages) != target.span.From-1 || (layoutTarget{span: PageRange{1, target.span.From - 1}}).check(current) != nil) {
				return draft, errInvalidLayout
			}
			blocks, err = currentFields.merge(current, added, fields)
			if err != nil {
				return draft, err
			}
			fields = currentFields
		} else if !errors.Is(readErr, os.ErrNotExist) || target.checkpoint && target.span.From != 1 {
			return draft, readErr
		}
	}
	if target.checkpoint && target.span.To >= added.Pages {
		delete(fields.root, "parsedPages")
	}
	if target.run != "" {
		if err = fields.set("retranslationRun", target.run); err != nil {
			return draft, err
		}
	}
	if currentFields.root == nil || target.checkpoint {
		draft.paper, err = os.ReadFile(filepath.Join(work, "paper.md"))
		if err != nil && (target.run != "" || target.checkpoint || !errors.Is(err, os.ErrNotExist)) {
			return draft, err
		}
	}
	version := id()
	var links []string
	for _, b := range added.Blocks {
		if b.Image == "" {
			continue
		}
		name := "assets/" + version + "_" + b.ID + ".png"
		draft.images[name] = b.Image
		var raw map[string]json.RawMessage
		if err = json.Unmarshal(fields.blocks[b.ID], &raw); err != nil {
			return draft, err
		}
		raw["image"], _ = json.Marshal(name)
		fields.blocks[b.ID], err = json.Marshal(raw)
		if err != nil {
			return draft, err
		}
		links = append(links, "]("+b.Image+")", "]("+name+")")
	}
	if draft.paper != nil && len(links) > 0 {
		draft.paper = []byte(strings.NewReplacer(links...).Replace(string(draft.paper)))
	}
	rows := make([]json.RawMessage, 0, len(blocks))
	for _, b := range blocks {
		rows = append(rows, fields.blocks[b.ID])
	}
	if err = fields.set("blocks", rows); err != nil {
		return draft, err
	}
	draft.data, err = json.Marshal(fields.root)
	if err != nil {
		return draft, err
	}
	final, err := decodeManifest(draft.data, nil)
	if err != nil {
		return draft, err
	}
	// Earlier private crops were checked when admitted (and on recovery).
	// The public installer still validates the complete image set.
	if target.checkpoint {
		return draft, validateLayoutImages(added, work, "", nil)
	}
	return draft, validateLayoutImages(final, dir, work, draft.images)
}

func validateLayoutImages(m layoutManifest, dir, work string, images map[string]string) error {
	for _, b := range m.Blocks {
		if b.Image == "" {
			continue
		}
		root, path := dir, b.Image
		if src, ok := images[path]; ok {
			root, path = work, src
		}
		f, err := os.OpenInRoot(root, path)
		if err != nil {
			return errors.New("版面图片缺失或不可读")
		}
		info, err := f.Stat()
		f.Close()
		if err != nil || !info.Mode().IsRegular() || info.Size() == 0 {
			return errors.New("版面图片无效")
		}
	}
	return nil
}

func installCrop(root *os.Root, work, src, name string) error {
	in, err := os.OpenInRoot(work, src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := root.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	n, err := io.Copy(out, in)
	if n == 0 && err == nil {
		err = io.ErrUnexpectedEOF
	}
	if err = errors.Join(err, out.Sync(), out.Close()); err != nil {
		_ = root.Remove(name)
	}
	return err
}

// The manifest rename is the only commit point. An interrupted attempt may
// leave unreferenced crops, but cannot overwrite any previously published crop.
func (s *processingService) publishLayout(ctx context.Context, documentID, work string, target layoutTarget) (err error) {
	defer s.Store.processingLocks.lock(documentID)()
	if err = s.publishLayoutLocked(ctx, documentID, work, target); err != nil {
		return err
	}
	// Translation admission takes this same document lock. A new manifest
	// must not become translatable before its crop keys have been queued.
	m, err := s.cachedLayout(documentID)
	if err != nil {
		return err
	}
	if err = s.reconcilePublishedLocked(documentID, m, false); err != nil {
		s.diagnosticEvent(slog.LevelError, "pdf.publish.failed", "documentId", documentID, "phase", "conversion_queue")
	}
	return err
}
func (s *processingService) publishLayoutLocked(ctx context.Context, documentID, work string, target layoutTarget) (err error) {
	phase := "validation"
	defer func() {
		if err != nil && ctx.Err() == nil {
			s.diagnosticEvent(slog.LevelError, "pdf.publish.failed", "documentId", documentID, "phase", phase, "fromPage", target.span.From, "toPage", target.span.To)
		}
	}()
	dir := s.analysisDir(documentID)
	draft, err := prepareLayout(dir, work, target)
	if err != nil {
		return err
	}
	phase = "publish"
	// Stage and sync outside the feed lock. Only the rename changes generation.
	var retired translationSubscribers
	if err = draft.install(ctx, dir, work, "paper.md", func(tmp, path string) error {
		s.translation.feed.mu.Lock()
		defer s.translation.feed.mu.Unlock()
		if err := os.Rename(tmp, path); err != nil {
			return err
		}
		s.manifests.invalidate(documentID)
		if target.span.From == 0 {
			retired = s.translation.feed.resetLocked(documentID)
		}
		return nil
	}); err != nil {
		return err
	}
	retired.waitWrites()
	if os.RemoveAll(work) != nil {
		s.diagnosticEvent(slog.LevelWarn, "pdf.publish.cleanup_failed", "documentId", documentID)
	}
	return nil
}

// The manifest is the commit point for a private checkpoint and for the
// published layout. Only publication has subscribers and a manifest cache.
func (draft layoutDraft) install(ctx context.Context, dir, work, paperName string, commit func(string, string) error) (err error) {
	if err = ctx.Err(); err != nil {
		return err
	}
	if err = os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return err
	}
	defer root.Close()
	if err = root.MkdirAll("assets", 0700); err != nil {
		return err
	}
	var installed []string
	defer func() {
		if err != nil {
			for _, name := range installed {
				_ = root.Remove(name)
			}
		}
	}()
	for name, src := range draft.images {
		if err = ctx.Err(); err != nil {
			return err
		}
		if err = installCrop(root, work, src, name); err != nil {
			return err
		}
		installed = append(installed, name)
	}
	if err = ctx.Err(); err != nil {
		return err
	}
	if draft.paper != nil {
		path := filepath.Join(dir, paperName)
		old, readErr := os.ReadFile(path)
		if readErr != nil && !errors.Is(readErr, os.ErrNotExist) {
			return readErr
		}
		if err = atomicFile(path, draft.paper); err != nil {
			return err
		}
		defer func() {
			if err != nil {
				if readErr == nil {
					err = errors.Join(err, atomicFile(path, old))
				} else {
					err = errors.Join(err, os.Remove(path))
				}
			}
		}()
	}
	return commitFile(filepath.Join(dir, "manifest.json"), draft.data, commit)
}
