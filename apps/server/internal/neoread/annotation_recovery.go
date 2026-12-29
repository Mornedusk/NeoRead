package neoread

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"neoread.local/server/internal/fault"
)

// A missing row is unchecked, including libraries created before this feature.
const annotationRecoveryTimeout = 5 * time.Second

type translationMarkRange struct {
	BlockID      string `json:"blockId"`
	SourceHash   string `json:"sourceHash"`
	Start        *int   `json:"start,omitempty"`
	End          *int   `json:"end,omitempty"`
	Quote        string `json:"quote"`
	SourceText   string `json:"sourceText,omitempty"`
	TargetText   string `json:"targetText,omitempty"`
	RenderedText string `json:"renderedText,omitempty"`
	WholeBlock   bool   `json:"wholeBlock,omitempty"`
	Unresolved   bool   `json:"unresolved,omitempty"`
}
type translationMark struct {
	Ranges []translationMarkRange `json:"ranges"`
}

func (s *annotationService) annotationRecoveryLock(document string) *sync.Mutex {
	value, _ := s.annotationCheckLocks.LoadOrStore(document, &sync.Mutex{})
	return value.(*sync.Mutex)
}

func (s *annotationService) recoverAnnotations(w http.ResponseWriter, r *http.Request) {
	document := r.PathValue("id")

	ctx, cancel := context.WithTimeout(r.Context(), annotationRecoveryTimeout)
	defer cancel()
	var req struct {
		Force bool `json:"force"`
	}
	if !decode(w, r, &req) {
		return
	}
	checked := false
	readCheck := func() error {
		return s.Store.DB.QueryRowContext(ctx, `SELECT COALESCE(r.checked,0) FROM documents d LEFT JOIN annotation_recovery r ON r.document_id=d.id WHERE d.id=? AND d.deleted_at=''`, document).Scan(&checked)
	}
	err := readCheck()
	if errors.Is(err, sql.ErrNoRows) {
		fail(w, 404, "文档不存在")
		return
	}
	if err != nil {
		fail(w, 500, "无法读取批注检查状态")
		return
	}
	// Checked documents never wait for another document's recovery locks.
	if checked && !req.Force {
		respond(w, 200, map[string]bool{"checked": true})
		return
	}
	lock := s.annotationRecoveryLock(document)
	if !lock.TryLock() {
		fail(w, 409, "正在检查批注或开始重译，请稍后重试")
		return
	}
	defer lock.Unlock()
	// Recovery yields to interactive mutations and translation on this document.
	release := s.annotationWrites.tryLock(document)
	if release == nil {
		fail(w, 409, "正在修改批注，请稍后重试")
		return
	}
	defer release()
	unlock := s.Store.processingLocks.tryLock(document)
	if unlock == nil {
		fail(w, 409, "正在更新译文，请稍后重试")
		return
	}
	defer unlock()
	if err = readCheck(); err != nil {
		fail(w, 500, "无法读取批注检查状态")
		return
	}
	if checked && !req.Force {
		respond(w, 200, map[string]bool{"checked": true})
		return
	}
	p, err := s.Store.processing(document)
	if err != nil || p.Status != "complete" || p.Retranslating {
		respond(w, 200, map[string]bool{"checked": false})
		return
	}
	m, err := s.readLayout(document)
	if err != nil || len(m.translationParagraphs()) == 0 {
		respond(w, 200, map[string]bool{"checked": false})
		return
	}
	translations, err := s.visibleTranslations(document, m)
	if err != nil {
		fail(w, 500, "无法读取译文")
		return
	}
	// Failed or unfinished translations are not evidence that a mark is orphaned.
	for _, t := range translations {
		if !t.readable() && t.Status != "complete" && t.Status != "idle" {
			respond(w, 200, map[string]bool{"checked": false})
			return
		}
	}
	tx, err := s.Store.DB.BeginTx(ctx, nil)
	changed := 0
	if err == nil {
		defer tx.Rollback()
		changed, checked, err = recoverAnnotationRows(ctx, tx, document, m, translations, false)
		if err == nil {
			_, err = tx.ExecContext(ctx, "INSERT INTO annotation_recovery(document_id,checked) VALUES(?,?) ON CONFLICT(document_id) DO UPDATE SET checked=excluded.checked", document, checked)
		}
		if err == nil {
			err = tx.Commit()
		}
	}
	if err != nil {
		s.diagnosticEvent(slog.LevelWarn, "annotation.recovery.failed", "documentId", document, "errorCode", fault.KindOf(err))
		fail(w, 500, "批注检查未完成，请稍后重试")
		return
	}
	if changed > 0 {
		s.publishAnnotationChange(document)
	}
	if !checked {
		s.diagnosticEvent(slog.LevelInfo, "annotation.recovery.deferred", "documentId", document, "reasonCode", "anchor_pending")
	}
	respond(w, 200, map[string]bool{"checked": checked})
}

func recoveryNormalize(s string) string { return strings.Join(strings.Fields(s), "") }

type recoveryMatch struct {
	translationParagraph
	pending bool
}

func recoveryBlock(part translationMarkRange, loc map[string]json.RawMessage, input indexedLayout) (recoveryMatch, bool) {
	if index, exists := input.index().byID[part.BlockID]; exists {
		p := input.Blocks[index].translationParagraph()
		if p.Source != "" && p.SourceHash == part.SourceHash {
			return recoveryMatch{translationParagraph: p}, true
		}
	}
	// A layout can renumber blocks. Only exact source evidence on the original
	// page may establish a replacement; fuzzy targets never pick a block.
	source := recoveryNormalize(part.SourceText)
	if source == "" {
		var q string
		_ = json.Unmarshal(loc["quote"], &q)
		source = recoveryNormalize(q)
	}
	if input.partialBlocks {
		return recoveryMatch{pending: true}, false
	}
	page := recoverySourcePage(part, loc)
	if page <= 0 || slices.Contains(input.IncompletePages, page) || (len(input.ParsedPages) > 0 && !slices.Contains(input.ParsedPages, page)) {
		return recoveryMatch{pending: true}, false
	}
	var found recoveryMatch
	count := 0
	unconfirmed := false
	for _, i := range input.index().byPage[page] {
		b := input.Blocks[i]
		p := b.translationParagraph()
		match := recoveryMatch{translationParagraph: p}
		matchesInput := p.Source != "" && (p.SourceHash == part.SourceHash ||
			(source != "" && strings.Contains(recoveryNormalize(p.Source), source)))
		if !matchesInput {
			line := b.prose()
			if line == p.Source || b.tocEntry() == nil {
				continue
			}
			// Only a verified original line may project onto the entire title.
			verified := translationHash(line) == part.SourceHash || recoveryNormalize(line) == source
			if !verified || p.Source == "" {
				unconfirmed = unconfirmed || verified || b.ID == part.BlockID
				continue
			}
		}
		found = match
		count++
	}
	if count == 1 {
		return found, true
	}
	return recoveryMatch{pending: unconfirmed}, false
}

func recoverySourcePage(part translationMarkRange, loc map[string]json.RawMessage) int {
	var page int
	_ = json.Unmarshal(loc["page"], &page)
	// PDF block identifiers encode their page, including later pages in a
	// multi-paragraph selection whose top-level location names only the first.
	if blockIDPattern.MatchString(part.BlockID) {
		prefix, _, _ := strings.Cut(part.BlockID, "-")
		if n, err := strconv.Atoi(strings.TrimPrefix(prefix, "p")); err == nil {
			return n
		}
	}
	return page
}

func (r translationMarkRange) offsets() (int, int) {
	if r.Start == nil || r.End == nil {
		return -1, -1
	}
	return *r.Start, *r.End
}

func (r translationMarkRange) snapshot() string {
	if r.RenderedText != "" {
		return r.RenderedText
	}
	return r.TargetText
}

func resolveTranslationRange(part translationMarkRange, p translationParagraph, t TranslationBlock) translationMarkRange {
	projection := projectTarget(t.Target)
	start, end := part.offsets()
	if part.WholeBlock && part.TargetText == t.Target {
		part.BlockID, part.SourceHash, part.SourceText = p.BlockID, p.SourceHash, p.Source
		part.Unresolved = false
		return part
	}
	// A renderer-specific snapshot remains valid only for the exact Markdown
	// it was captured on. Never translate its offsets to another renderer.
	if part.TargetText == t.Target && part.RenderedText != "" && part.RenderedText != projection.visible {
		if old, ok := textMarkSlice(part.RenderedText, start, end); ok && strings.TrimSpace(old) == strings.TrimSpace(part.Quote) {
			part.BlockID, part.SourceHash, part.SourceText = p.BlockID, p.SourceHash, p.Source
			part.Unresolved = false
			return part
		}
	}
	match, ok := projection.matchQuote(part.Quote, part.snapshot(), start, end)
	if !ok {
		part.Unresolved = true
		return part
	}
	return resolvedRange(part, p, t.Target, projection, match)
}

func resolvedRange(part translationMarkRange, p translationParagraph, target string, projection targetProjection, match quoteMatch) translationMarkRange {
	part.BlockID, part.SourceHash, part.SourceText = p.BlockID, p.SourceHash, p.Source
	part.Start, part.End = new(match.start), new(match.end)
	part.TargetText, part.Quote, part.RenderedText = target, match.text, ""
	if projection.visible != target {
		part.RenderedText = projection.visible
	}
	part.Unresolved, part.WholeBlock = false, false
	return part
}

func recoverTranslationLocation(raw json.RawMessage, m indexedLayout, translations map[translationKey]TranslationBlock, scoped bool) (json.RawMessage, bool) {
	var loc map[string]json.RawMessage
	var mark translationMark
	if json.Unmarshal(raw, &loc) != nil || json.Unmarshal(loc["translation"], &mark) != nil {
		return raw, true
	}
	var ranges struct {
		Ranges []map[string]json.RawMessage `json:"ranges"`
	}
	if json.Unmarshal(loc["translation"], &ranges) != nil {
		return raw, false
	}
	changed, checked := false, true
	for i, part := range mark.Ranges {
		if ranges.Ranges[i] == nil {
			checked = false
			continue
		}
		p, found := recoveryBlock(part, loc, m)
		current, ok := translations[translationKey{p.BlockID, p.SourceHash}]
		if scoped && !ok {
			continue
		}
		updated := part
		if !found || !ok || !current.readable() {
			updated.Unresolved = true
			if found || p.pending {
				checked = false
			}
		} else {
			updated = resolveTranslationRange(part, p.translationParagraph, current)
		}
		if reflect.DeepEqual(part, updated) {
			continue
		}
		changed = true
		// Preserve unknown per-range evidence when the known coordinates change.
		var fields map[string]json.RawMessage
		json.Unmarshal([]byte(jsonText(updated)), &fields)
		for _, key := range []string{"sourceText", "targetText", "renderedText", "start", "end", "wholeBlock", "unresolved"} {
			delete(ranges.Ranges[i], key)
		}
		for key, v := range fields {
			ranges.Ranges[i][key] = v
		}
		if i == 0 && !updated.Unresolved && len(loc["sourceAnchors"]) == 0 && (part.BlockID != p.BlockID || part.SourceHash != p.SourceHash) {
			b := m.Blocks[m.index().byID[p.BlockID]]

			loc["page"] = json.RawMessage(jsonText(b.Page))
			loc["rects"] = json.RawMessage(jsonText([]any{b.Bounds}))
		}
	}
	if !changed {
		return raw, checked
	}
	loc["translation"] = json.RawMessage(jsonText(ranges))
	return json.RawMessage(jsonText(loc)), checked
}
