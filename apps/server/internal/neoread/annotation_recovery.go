package neoread

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// A missing row is unchecked, including libraries created before this feature.
const annotationRecoveryTimeout = 5 * time.Second

var errRecoveryPending = errors.New("批注定位证据不足")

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
	if req.Force {
		if _, err = s.Store.DB.ExecContext(ctx, "UPDATE annotation_recovery SET checked=0 WHERE document_id=?", document); err != nil {
			fail(w, 500, "无法重置检查状态")
			return
		}
	}
	tx, err := s.Store.DB.BeginTx(ctx, nil)
	if err == nil {
		defer tx.Rollback()
		err = s.recoverAnnotationRows(ctx, tx, document, m, translations)
		if err == nil {
			_, err = tx.ExecContext(ctx, "INSERT INTO annotation_recovery(document_id,checked) VALUES(?,1) ON CONFLICT(document_id) DO UPDATE SET checked=1", document)
		}
		if err == nil {
			err = tx.Commit()
		}
	}
	if errors.Is(err, errRecoveryPending) {
		s.diagnosticEvent(slog.LevelInfo, "annotation.recovery.deferred", "documentId", document, "reasonCode", "anchor_pending")
		respond(w, 200, map[string]bool{"checked": false})
		return
	}
	if err != nil {
		fail(w, 500, "批注检查未完成，请稍后重试")
		return
	}
	respond(w, 200, map[string]bool{"checked": true})
}

func (s *annotationService) recoverAnnotationRows(ctx context.Context, tx *sql.Tx, document string, m translationInput, translations []TranslationBlock) error {
	before, err := annotationSnapshot(tx, document)
	if err != nil {
		return err
	}
	ids := make([]string, 0, len(before))
	for id := range before {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, key := range ids {
		if err = ctx.Err(); err != nil {
			return err
		}
		var a Annotation
		if err = json.Unmarshal([]byte(before[key]), &a); err != nil {
			return err
		}
		for _, item := range splitLegacyAnnotation(a, m) {
			recovered, keep, ready := recoverTranslationAnnotation(ctx, item, m, translations)
			if !ready {
				return errRecoveryPending
			}
			if err = ctx.Err(); err != nil {
				return err
			}
			if !keep {
				_, err = tx.ExecContext(ctx, "DELETE FROM annotations WHERE id=? AND document_id=?", item.ID, document)
			} else {
				_, err = tx.ExecContext(ctx, "INSERT INTO annotations(id,document_id,body) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body", recovered.ID, document, jsonText(recovered))
			}
			if err != nil {
				return err
			}
		}
	}
	return nil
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
		if len(mark.Ranges) == 0 {
			mark.Ranges = []translationMarkRange{mark.translationMarkRange}
			mark.Ranges[0].Quote = a.Quote
		}
		for i := range mark.Ranges {
			part := &mark.Ranges[i]
			for _, old := range link.Parts {
				if old.BlockID == part.BlockID {
					part.SourceText += sentencePartAnchor(old)
					part.TargetText += old.Target
				}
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
	loc["translation"] = json.RawMessage(jsonText(mark))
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

// Source text, not old sentence ordinals, determines the new sentence window.
func recoverySentenceIndexes(t TranslationBlock, source string) []int {
	source = recoveryNormalize(source)
	if source == "" {
		return nil
	}
	full := ""
	ends := []int{}
	for _, sentence := range t.Sentences {
		full += recoveryNormalize(recoverySentenceSource(sentence))
		ends = append(ends, len(full))
	}
	start := strings.Index(full, source)
	if start < 0 {
		return nil
	}
	out := []int{}
	previous := 0
	for i, end := range ends {
		if previous < start+len(source) && end > start {
			out = append(out, i)
		}
		previous = end
	}
	return out
}

// The layout line identifies the block. The translation input can cover a
// smaller span (a TOC title), so sentence lookup needs a separate anchor.
type recoveryMatch struct {
	translationParagraph
	anchor  string
	pending bool
}

func recoveryBlock(part translationMarkRange, loc map[string]json.RawMessage, m translationInput) (recoveryMatch, bool) {
	for _, p := range m.translationParagraphs() {
		if p.BlockID == part.BlockID && p.SourceHash == part.SourceHash {
			return recoveryMatch{translationParagraph: p, anchor: part.SourceText}, true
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
	if !ok {
		return recoveryMatch{pending: true}, false
	}
	page := recoverySourcePage(part, loc)
	var found recoveryMatch
	count := 0
	unconfirmed := false
	for _, b := range input.Blocks {
		if b.Page != page {
			continue
		}
		p := b.translationParagraph()
		match := recoveryMatch{translationParagraph: p, anchor: part.SourceText}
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
			match.anchor = p.Source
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
	return recoveryMatch{pending: unconfirmed || count > 1}, false
}

func recoverTranslationAnnotation(ctx context.Context, a Annotation, m translationInput, translations []TranslationBlock) (Annotation, bool, bool) {
	var loc map[string]json.RawMessage
	if json.Unmarshal(a.Location, &loc) != nil {
		return a, true, true
	}
	var mark translationMark
	if json.Unmarshal(loc["translation"], &mark) != nil || mark.BlockID == "" {
		return a, true, true
	}
	parts := mark.Ranges
	if len(parts) == 0 {
		parts = []translationMarkRange{mark.translationMarkRange}
		parts[0].Quote = a.Quote
	}
	out := []translationMarkRange{}
	for _, part := range parts {
		p, found := recoveryBlock(part, loc, m)
		if !found {
			if p.pending {
				return a, true, false
			}
			if input, ok := m.(layoutManifest); ok {
				page := recoverySourcePage(part, loc)
				if page <= 0 || slices.Contains(input.IncompletePages, page) ||
					(len(input.ParsedPages) > 0 && !slices.Contains(input.ParsedPages, page)) {
					return a, true, false
				}
			}
			continue
		}
		var current *TranslationBlock
		for i := range translations {
			if translations[i].BlockID == p.BlockID && translations[i].SourceHash == p.SourceHash {
				current = &translations[i]
				break
			}
		}
		if current == nil || current.Status != "complete" || len(current.Sentences) == 0 {
			return a, true, false
		}
		indexes := recoverySentenceIndexes(*current, p.anchor)
		// Source-side navigation quotes in historical translated marks can recover
		// the sentence even though their old sentence ordinals cannot be trusted.
		if len(indexes) == 0 {
			var q string
			_ = json.Unmarshal(loc["quote"], &q)
			indexes = recoverySentenceIndexes(*current, q)
		}
		if len(indexes) == 0 {
			indexes = []int{bestRecoverySentence(ctx, part.Quote, current.Sentences)}
		}
		source, target := "", ""
		for _, i := range indexes {
			source += recoverySentenceSource(current.Sentences[i])
			target += current.Sentences[i].Target
		}
		paragraphTarget := ""
		for _, sentence := range current.Sentences {
			paragraphTarget += sentence.Target
		}
		unchanged := part.SourceText != "" && part.TargetText == paragraphTarget && part.BlockID == p.BlockID && part.SourceHash == p.SourceHash && equalIndexes(part.SentenceIndexes, indexes)
		if !unchanged {
			part.Recovered = true
			part.MatchedQuote = ""
			if !part.WholeSentence {
				part.MatchedQuote = matchRecoveryQuote(ctx, part.Quote, target)
			}
			part.WholeSentence = part.WholeSentence || part.MatchedQuote == ""
		}
		part.BlockID, part.SourceHash, part.SentenceIndexes = p.BlockID, p.SourceHash, indexes
		part.SourceText, part.TargetText = source, paragraphTarget
		// Navigation to a reparsed block must use its current source geometry.
		if input, ok := m.(layoutManifest); ok && len(out) == 0 {
			for _, b := range input.Blocks {
				if b.ID == p.BlockID {
					loc["page"] = json.RawMessage(jsonText(b.Page))
					loc["rects"] = json.RawMessage(jsonText([]any{b.Bounds}))
					break
				}
			}
		}
		out = append(out, part)
	}
	if len(out) == 0 {
		return a, false, true
	}
	mark.translationMarkRange = out[0]
	mark.Ranges = out
	loc["translation"] = json.RawMessage(jsonText(mark))
	a.Location = json.RawMessage(jsonText(loc))
	return a, true, true
}
func equalIndexes(a, b []int) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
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
	if len(mark.Ranges) == 0 {
		mark.Ranges = []translationMarkRange{mark.translationMarkRange}
		mark.Ranges[0].Quote = a.Quote
	}
	for i := range mark.Ranges {
		part := &mark.Ranges[i]
		if part.SourceText != "" {
			continue
		}
		for _, t := range translations {
			if t.BlockID != part.BlockID || t.SourceHash != part.SourceHash || t.Status != "complete" {
				continue
			}
			source, target := "", ""
			for _, index := range part.SentenceIndexes {
				if index >= 0 && index < len(t.Sentences) {
					source += recoverySentenceSource(t.Sentences[index])
					target += t.Sentences[index].Target
				}
			}
			// Old indices are evidence only while their saved quote still
			// occurs in that sentence. Already-stale marks use source lookup.
			if part.Quote != "" && strings.Contains(target, part.Quote) {
				part.SourceText = source
				for _, sentence := range t.Sentences {
					part.TargetText += sentence.Target
				}
				part.WholeSentence = recoveryNormalize(part.Quote) == recoveryNormalize(target)
			}
		}
	}
	mark.translationMarkRange = mark.Ranges[0]
	loc["translation"] = json.RawMessage(jsonText(mark))
	a.Location = json.RawMessage(jsonText(loc))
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
