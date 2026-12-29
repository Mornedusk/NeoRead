package neoread

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log/slog"
	"maps"
	"net/http"
	"reflect"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"neoread.local/server/internal/fault"
)

// A missing row is unchecked, including libraries created before this feature.
const annotationRecoveryTimeout = 5 * time.Second

type translationMarkRange struct {
	BlockID         string          `json:"blockId"`
	SourceHash      string          `json:"sourceHash"`
	SentenceIndexes []int           `json:"sentenceIndexes"`
	Start           int             `json:"start"`
	End             int             `json:"end"`
	Quote           string          `json:"quote,omitempty"`
	Location        json.RawMessage `json:"location,omitempty"`
	SourceText      string          `json:"sourceText,omitempty"`
	TargetText      string          `json:"targetText,omitempty"`
	RenderedText    string          `json:"renderedText,omitempty"`
	Unresolved      bool            `json:"unresolved,omitempty"`
	Recovered       bool            `json:"recovered,omitempty"`
	WholeSentence   bool            `json:"wholeSentence,omitempty"`
	MatchedQuote    string          `json:"matchedQuote,omitempty"`
}
type translationMark struct {
	translationMarkRange
	Ranges []translationMarkRange `json:"ranges,omitempty"`
}
type legacySentencePart struct {
	BlockID       string `json:"blockId"`
	SourceHash    string `json:"sourceHash"`
	SentenceIndex int    `json:"sentenceIndex"`
	Source        string `json:"source"`
	Target        string `json:"target"`
	Anchor        string `json:"anchor,omitempty"`
}
type legacySentenceLink struct {
	Origin string               `json:"origin"`
	Parts  []legacySentencePart `json:"parts"`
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
	translations, err := s.translations(document, m)
	if err != nil {
		fail(w, 500, "无法读取译文")
		return
	}
	// Failed or unfinished translations are not evidence that a mark is orphaned.
	for _, t := range translations {
		if t.Status != "complete" && t.Status != "idle" {
			respond(w, 200, map[string]bool{"checked": false})
			return
		}
	}
	tx, err := s.Store.DB.BeginTx(ctx, nil)
	changed := 0
	if err == nil {
		defer tx.Rollback()
		changed, checked, err = s.recoverAnnotationRows(ctx, tx, document, m, translations)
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

func (s *annotationService) recoverAnnotationRows(ctx context.Context, tx *sql.Tx, document string, m translationInput, translations []TranslationBlock) (int, bool, error) {
	before, err := annotationSnapshot(tx, document)
	if err != nil {
		return 0, false, err
	}
	ids := make([]string, 0, len(before))
	for id := range before {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	changed, checked := 0, true
	for _, key := range ids {
		if err = ctx.Err(); err != nil {
			return 0, false, err
		}
		body := before[key]
		var a Annotation
		if err = json.Unmarshal([]byte(body), &a); err != nil {
			return 0, false, err
		}
		for _, item := range splitLegacyAnnotation(a, m) {
			recovered, outcome := recoverTranslationAnnotation(item, m, translations, false)
			checked = checked && outcome != recoveryPending
			if bytes.Equal(a.Location, recovered.Location) && item.ID == a.ID {
				continue
			}
			if item.ID == a.ID {
				_, err = tx.ExecContext(ctx, "UPDATE annotations SET body=json_set(body,'$.location',json(?)) WHERE id=? AND document_id=?", string(recovered.Location), key, document)
			} else {
				// Only a split legacy link creates a new row. Preserve all metadata,
				// including fields unknown to this version of Annotation.
				_, err = tx.ExecContext(ctx, `INSERT INTO annotations(id,document_id,body)
    VALUES(?,?,json_set(?,'$.id',?,'$.quote',?,'$.location',json(?)))`, item.ID, document, body, item.ID, item.Quote, string(recovered.Location))
			}
			if err != nil {
				return 0, false, err
			}
			changed++
		}
	}
	return changed, checked, ctx.Err()
}

// sentenceLink was persisted only by the legacy cross-side creation path.
// Removing it in the same transaction as inserting the second side makes the
// migration idempotent, without relying on dates or application versions.
func splitLegacyAnnotation(a Annotation, m translationInput) []Annotation {
	var loc map[string]json.RawMessage
	if json.Unmarshal(a.Location, &loc) != nil {
		return []Annotation{a}
	}
	var link legacySentenceLink
	if json.Unmarshal(loc["sentenceLink"], &link) != nil || len(link.Parts) == 0 {
		return []Annotation{a}
	}
	delete(loc, "sentenceLink")
	source := a
	deleteTranslation := func() { delete(loc, "translation"); source.Location = json.RawMessage(jsonText(loc)) }
	translated := a
	var mark translationMark
	hasTranslation := json.Unmarshal(loc["translation"], &mark) == nil && mark.BlockID != ""
	if hasTranslation {
		mark.Ranges = mark.parts(a.Quote)
		for i := range mark.Ranges {
			part := &mark.Ranges[i]
			var source, target strings.Builder
			for _, old := range link.Parts {
				if old.BlockID == part.BlockID && old.SourceHash == part.SourceHash {
					source.WriteString(sentencePartAnchor(old))
					target.WriteString(old.Target)
				}
			}
			if part.SourceText == "" {
				part.SourceText = source.String()
			}
			if part.TargetText == "" {
				part.TargetText = target.String()
			}
		}
	} else {
		for _, part := range link.Parts {
			mark.Ranges = append(mark.Ranges, translationMarkRange{BlockID: part.BlockID, SourceHash: part.SourceHash, SentenceIndexes: []int{part.SentenceIndex}, Quote: part.Target, SourceText: sentencePartAnchor(part), WholeSentence: true})
		}
		mark.translationMarkRange = mark.Ranges[0]
		translated.Quote = ""
		for _, part := range link.Parts {
			translated.Quote += part.Target
		}
	}
	if hasTranslation {
		storeTranslationRanges(loc, mark.Ranges)
	} else {
		loc["translation"] = json.RawMessage(jsonText(mark))
	}
	translated.Location = json.RawMessage(jsonText(loc))
	if link.Origin == "translation" {
		source.ID = id()
		var quote string
		_ = json.Unmarshal(loc["quote"], &quote)
		if quote == "" {
			for _, part := range link.Parts {
				quote += sentencePartAnchor(part)
			}
		}
		source.Quote = quote
		// A translation-origin legacy record stored paragraph geometry only.
		// Keep independent source anchors so PDF.js can draw the exact source
		// sentences, rather than turning that paragraph box into a highlight.
		if input, ok := m.(layoutManifest); ok {
			anchors := []map[string]any{}
			for _, part := range link.Parts {
				p, found := recoveryBlock(translationMarkRange{BlockID: part.BlockID, SourceHash: part.SourceHash, SourceText: sentencePartAnchor(part)}, loc, m)
				if !found {
					continue
				}
				for _, b := range input.Blocks {
					if b.ID == p.BlockID {
						anchors = append(anchors, map[string]any{"blockId": b.ID, "source": sentencePartAnchor(part), "page": b.Page, "bounds": b.Bounds})
						break
					}
				}
			}
			if len(anchors) > 0 {
				loc["sourceAnchors"] = json.RawMessage(jsonText(anchors))
				delete(loc, "rects")
			}
		}
	} else {
		translated.ID = id()
	}
	deleteTranslation()
	return []Annotation{source, translated}
}
func sentencePartAnchor(p legacySentencePart) string {
	if p.Anchor != "" {
		return p.Anchor
	}
	return p.Source
}
func recoverySentenceSource(p TranslationSentence) string {
	if p.Anchor != "" {
		return p.Anchor
	}
	return p.Source
}
func recoveryNormalize(s string) string { return strings.Join(strings.Fields(s), "") }

type recoveryMatch struct {
	translationParagraph
	pending bool
}

func recoveryBlock(part translationMarkRange, loc map[string]json.RawMessage, m translationInput) (recoveryMatch, bool) {
	for _, p := range m.translationParagraphs() {
		if p.BlockID == part.BlockID && p.SourceHash == part.SourceHash {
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
	input, ok := m.(layoutManifest)
	if !ok || input.partialBlocks {
		return recoveryMatch{pending: true}, false
	}
	page := recoverySourcePage(part, loc)
	if page <= 0 || slices.Contains(input.IncompletePages, page) || (len(input.ParsedPages) > 0 && !slices.Contains(input.ParsedPages, page)) {
		return recoveryMatch{pending: true}, false
	}
	var found recoveryMatch
	count := 0
	unconfirmed := false
	for _, b := range input.Blocks {
		if b.Page != page {
			continue
		}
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
			if b.ID == part.BlockID {
				return match, true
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

func (mark translationMark) parts(quote string) []translationMarkRange {
	if len(mark.Ranges) > 0 {
		return mark.Ranges
	}
	part := mark.translationMarkRange
	if part.Quote == "" {
		part.Quote = quote
	}
	return []translationMarkRange{part}
}

// Apply only the changes to known fields. In particular an unresolved range
// keeps its original snapshots, optional offsets, and any extra evidence.
func storeTranslationRanges(loc map[string]json.RawMessage, parts []translationMarkRange) {
	type fields = map[string]json.RawMessage
	var top fields
	_ = json.Unmarshal(loc["translation"], &top)
	var ranges []fields
	_ = json.Unmarshal(top["ranges"], &ranges)
	var original translationMark
	_ = json.Unmarshal(loc["translation"], &original)
	if len(ranges) == 0 {
		first := maps.Clone(top)
		delete(first, "ranges")
		ranges = []fields{first}
	}
	update := func(raw fields, part translationMarkRange) {
		if raw == nil {
			return
		}
		if part.Unresolved {
			raw["unresolved"] = json.RawMessage("true")
			// The current reader treats recovered without an exact quote as
			// permission to paint a whole sentence. Only allow saved-range checks.
			delete(raw, "recovered")
			if part.Quote != "" {
				raw["quote"] = json.RawMessage(jsonText(part.Quote))
			}
			return
		}
		for _, key := range []string{"unresolved", "recovered", "wholeSentence", "matchedQuote", "renderedText"} {
			delete(raw, key)
		}
		var values fields
		_ = json.Unmarshal([]byte(jsonText(part)), &values)
		maps.Copy(raw, values)
	}
	for i, part := range parts {
		if len(original.Ranges) == 0 || !reflect.DeepEqual(original.Ranges[i], part) {
			update(ranges[i], part)
		}
	}
	if len(original.Ranges) == 0 || !reflect.DeepEqual(original.Ranges[0], parts[0]) {
		update(top, parts[0])
	}
	top["ranges"] = json.RawMessage(jsonText(ranges))
	loc["translation"] = json.RawMessage(jsonText(top))
}

type recoveryOutcome int

const (
	recoveryResolved recoveryOutcome = iota
	recoveryUnresolved
	recoveryPending
)

// A successful replacement only owns its own ranges. Explicit recovery
// examines every range, and leaves the document unchecked for missing pages.
func recoverTranslationAnnotation(a Annotation, m translationInput, translations []TranslationBlock, scoped bool) (Annotation, recoveryOutcome) {
	var loc map[string]json.RawMessage
	if json.Unmarshal(a.Location, &loc) != nil {
		return a, recoveryResolved
	}
	var mark translationMark
	if json.Unmarshal(loc["translation"], &mark) != nil || (mark.BlockID == "" && len(mark.Ranges) == 0) {
		return a, recoveryResolved
	}
	parts := mark.parts(a.Quote)
	changed, outcome := false, recoveryResolved
	for i, part := range parts {
		p, found := recoveryBlock(part, loc, m)
		var current *TranslationBlock
		if found {
			for j := range translations {
				t := &translations[j]
				if t.BlockID == p.BlockID && t.SourceHash == p.SourceHash {
					current = t
					break
				}
			}
		}
		if current == nil && scoped {
			continue
		}
		if p.pending {
			outcome = recoveryPending
		}
		if found && (current == nil || current.Status != "complete" || len(current.Sentences) == 0) {
			// An idle title is still waiting for its first translation.
			outcome = recoveryPending
			continue
		}
		updated := part
		updated.Unresolved = true
		if current != nil {
			updated = resolveTranslationRange(part, *current)
		}
		if updated.Unresolved {
			outcome = max(outcome, recoveryUnresolved)
		}
		if reflect.DeepEqual(part, updated) {
			continue
		}
		changed = true
		parts[i] = updated
		moved := part.BlockID != p.BlockID || part.SourceHash != p.SourceHash
		if input, ok := m.(layoutManifest); ok && i == 0 && moved && !updated.Unresolved && len(loc["sourceAnchors"]) == 0 {
			for _, b := range input.Blocks {
				if b.ID == p.BlockID {
					loc["page"] = json.RawMessage(jsonText(b.Page))
					loc["rects"] = json.RawMessage(jsonText([]any{b.Bounds}))
					break
				}
			}
		}
	}
	if changed {
		storeTranslationRanges(loc, parts)
		a.Location = json.RawMessage(jsonText(loc))
	}
	return a, outcome
}

func resolveTranslationRange(part translationMarkRange, current TranslationBlock) translationMarkRange {
	targets := make([]string, len(current.Sentences))
	for i, sentence := range current.Sentences {
		targets[i] = sentence.Target
	}
	model := newMarkTextModel(targets)
	match, atoms := model.locate(part)
	if len(atoms) == 0 {
		part.Unresolved = true
		return part
	}
	first, last := model.sentence(atoms[0].src), model.sentence(atoms[len(atoms)-1].src)
	indexes := make([]int, 0, last-first+1)
	var source strings.Builder
	for i := first; i <= last; i++ {
		indexes = append(indexes, i)
		source.WriteString(recoverySentenceSource(current.Sentences[i]))
	}
	target := model.target
	sameSnapshot := part.TargetText == target && (part.RenderedText == model.visible || part.RenderedText == "" && target == model.visible)
	sameRange := part.Start == match.start && part.End == match.end && part.Quote == match.text && slices.Equal(indexes, part.SentenceIndexes)
	if sameSnapshot && sameRange && !part.Unresolved && !part.Recovered && part.SourceText != "" &&
		part.BlockID == current.BlockID && part.SourceHash == current.SourceHash {
		return part
	}
	part.BlockID, part.SourceHash, part.SentenceIndexes = current.BlockID, current.SourceHash, indexes
	part.Start, part.End = match.start, match.end
	part.SourceText, part.TargetText = source.String(), target
	part.RenderedText = model.visible
	part.Unresolved, part.WholeSentence = false, false
	// The legacy recovered path searches the first occurrence in a sentence
	// and uses raw KaTeX DOM offsets. Draw verified offsets directly for those
	// cases, just like a selection created on this snapshot.
	part.Recovered = !strings.Contains(model.visible, "$") && strings.Index(model.visible, match.text) == strings.LastIndex(model.visible, match.text)
	part.MatchedQuote = match.text
	if !part.Recovered {
		part.Quote = match.text
		part.MatchedQuote = ""
	}
	return part
}

// Capture while the old translation still exists. This also covers annotations
// made by older clients which do not send sentence context yet.
func enrichTranslationAnnotation(a Annotation, translations []TranslationBlock) Annotation {
	var loc map[string]json.RawMessage
	if json.Unmarshal(a.Location, &loc) != nil {
		return a
	}
	var mark translationMark
	if json.Unmarshal(loc["translation"], &mark) != nil || mark.BlockID == "" {
		return a
	}
	mark.Ranges = mark.parts(a.Quote)
	changed := false
	for i := range mark.Ranges {
		part := &mark.Ranges[i]
		if part.Unresolved || part.SourceText != "" {
			continue
		}
		for _, t := range translations {
			if t.BlockID != part.BlockID || t.SourceHash != part.SourceHash || t.Status != "complete" {
				continue
			}
			// Capture only evidence which also identifies the selected text.
			resolved := resolveTranslationRange(*part, t)
			if !resolved.Unresolved && slices.Equal(part.SentenceIndexes, resolved.SentenceIndexes) && (part.TargetText == "" || part.TargetText == resolved.TargetText) {
				changed = true
				part.SourceText, part.TargetText = resolved.SourceText, resolved.TargetText
			}
		}
	}
	if changed {
		storeTranslationRanges(loc, mark.Ranges)
		a.Location = json.RawMessage(jsonText(loc))
	}
	return a
}
func captureAnnotationAnchors(tx *sql.Tx, document string, translations []TranslationBlock) error {
	rows, err := annotationSnapshot(tx, document)
	if err != nil {
		return err
	}
	for key, body := range rows {
		var anchor struct {
			Location json.RawMessage
			Quote    string
		}
		if err = json.Unmarshal([]byte(body), &anchor); err != nil {
			return err
		}
		a := Annotation{Location: anchor.Location, Quote: anchor.Quote}
		updated := enrichTranslationAnnotation(a, translations)
		if bytes.Equal(updated.Location, a.Location) {
			continue
		}
		if _, err = tx.Exec("UPDATE annotations SET body=json_set(body,'$.location',json(?)) WHERE id=? AND document_id=?", string(updated.Location), key, document); err != nil {
			return err
		}
	}
	return nil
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
