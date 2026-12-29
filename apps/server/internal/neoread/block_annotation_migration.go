package neoread

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"errors"
	"maps"
	"strings"
)

type oldRange struct {
	translationMarkRange
	SentenceIndexes          []int
	WholeSentence, Recovered bool
	MatchedQuote             string
}

type oldLink struct {
	Origin string
	Parts  []struct {
		BlockID, SourceHash, Source, Anchor, Target string
		SentenceIndex                               int
	}
}
type migrationObject map[string]json.RawMessage

func (o migrationObject) put(key string, v any) { o[key] = json.RawMessage(jsonText(v)) }

func (m *blockMigration) annotations() error {
	// Bound the scan before inserting copies. Never merge historical records.
	var end, last int64
	if err := m.tx.QueryRow("SELECT coalesce(max(rowid),0) FROM annotations WHERE document_id=?", m.doc).Scan(&end); err != nil {
		return err
	}
	changed := false
	for last < end {
		rows, err := m.tx.Query(`SELECT rowid,id,body FROM annotations WHERE document_id=? AND rowid>? AND rowid<=?
 AND (json_type(body,'$.location.translation')='object' OR json_type(body,'$.location.sentenceLink')='object')
 ORDER BY rowid LIMIT 64`, m.doc, last, end)
		if err != nil {
			return err
		}
		type record struct{ id, body string }
		var batch []record
		for rows.Next() {
			var a record
			if err = rows.Scan(&last, &a.id, &a.body); err != nil {
				rows.Close()
				return err
			}
			batch = append(batch, a)
		}
		if err = rows.Err(); err != nil {
			return err
		}
		if len(batch) == 0 {
			break
		}
		for _, a := range batch {
			var body, loc migrationObject
			if json.Unmarshal([]byte(a.body), &body) != nil || json.Unmarshal(body["location"], &loc) != nil {
				return errors.New("invalid annotation")
			}
			copyID, copyBody, archive, err := m.splitLegacyAnnotation(body, loc)
			if err != nil {
				return err
			}
			if archive {
				// Exceptional evidence has no public representation. Its lifetime is
				// bounded by the original annotation, including document purge.
				if _, err = m.tx.Exec(`CREATE TABLE IF NOT EXISTS block_migration_evidence(annotation_id TEXT PRIMARY KEY REFERENCES annotations(id) ON DELETE CASCADE,location TEXT NOT NULL)`); err != nil {
					return err
				}
				if _, err = m.tx.Exec("INSERT OR IGNORE INTO block_migration_evidence(annotation_id,location) VALUES(?,json_extract(?,'$.location'))", a.id, a.body); err != nil {
					return err
				}
			}
			if err = updateMigrated(m.tx, "UPDATE annotations SET body=? WHERE id=? AND document_id=?", jsonText(body), a.id, m.doc); err != nil {
				return err
			}
			if copyID != "" {
				if _, err = m.tx.Exec("INSERT INTO annotations(id,document_id,body) VALUES(?,?,?)", copyID, m.doc, jsonText(copyBody)); err != nil {
					return err
				}
			}
			changed = true
			m.advance()
		}
	}
	if !changed {
		return nil
	}
	_, err := m.tx.Exec("INSERT INTO annotation_recovery(document_id,checked) VALUES(?,0) ON CONFLICT(document_id) DO UPDATE SET checked=0", m.doc)
	return err
}

func (m *blockMigration) splitLegacyAnnotation(body, loc migrationObject) (string, migrationObject, bool, error) {
	var mark struct {
		oldRange
		Ranges []oldRange
	}
	var link oldLink
	var quote string
	_ = json.Unmarshal(body["quote"], &quote)
	if raw := loc["translation"]; len(raw) > 0 && json.Unmarshal(raw, &mark) != nil {
		return "", nil, false, errors.New("invalid translation mark")
	}
	if raw := loc["sentenceLink"]; len(raw) > 0 && json.Unmarshal(raw, &link) != nil {
		return "", nil, false, errors.New("invalid linked mark")
	}
	source, translated := maps.Clone(loc), maps.Clone(loc)
	delete(source, "sentenceLink")
	delete(translated, "sentenceLink")
	delete(source, "translation")
	parts := mark.Ranges
	if len(parts) == 0 && mark.BlockID != "" {
		parts = []oldRange{mark.oldRange}
	}
	if len(parts) == 1 && parts[0].Quote == "" {
		parts[0].Quote = quote
	}
	var original, target strings.Builder
	var anchors []map[string]any
	for _, l := range link.Parts {
		anchor := l.Anchor
		if anchor == "" {
			anchor = l.Source
		}
		original.WriteString(anchor)
		target.WriteString(l.Target)
		if len(mark.Ranges) == 0 && mark.BlockID == "" {
			parts = append(parts, oldRange{translationMarkRange: translationMarkRange{BlockID: l.BlockID, SourceHash: l.SourceHash, Quote: l.Target, SourceText: anchor}, WholeSentence: true, SentenceIndexes: []int{l.SentenceIndex}})
		}
		if link.Origin != "translation" {
			continue
		}
		b, ok := m.blocks[l.BlockID]
		p := b.translationParagraph()
		if !ok || p.SourceHash != l.SourceHash || anchor == "" || !strings.Contains(p.Source, anchor) || strings.Index(p.Source, anchor) != strings.LastIndex(p.Source, anchor) {
			continue
		}
		start := utf16Length(p.Source[:strings.Index(p.Source, anchor)])
		anchors = append(anchors, map[string]any{"blockId": b.ID, "sourceHash": p.SourceHash, "source": anchor, "text": p.Source, "start": start, "end": start + utf16Length(anchor), "page": b.Page, "bounds": b.Bounds})
	}
	archive := loc["sentenceLink"] != nil || len(parts) == 0
	if !archive {
		// Unknown legacy attributes (including nested range locations) are
		// retained privately even when the public selection converts exactly.
		decoder := json.NewDecoder(bytes.NewReader(loc["translation"]))
		decoder.DisallowUnknownFields()
		var known struct {
			oldRange
			Ranges []oldRange
		}
		archive = decoder.Decode(&known) != nil
	}
	var ranges []translationMarkRange
	for _, r := range parts {
		if r.BlockID == "" || r.SourceHash == "" {
			archive = true
			translated.put("unresolved", true)
			continue
		}
		part, err := m.convertRange(r)
		if err != nil {
			return "", nil, false, err
		}
		archive = archive || part.Unresolved || r.Recovered || r.RenderedText != part.RenderedText || r.Quote != part.Quote
		ranges = append(ranges, part)
	}
	if len(ranges) > 0 {
		translated.put("translation", translationMark{Ranges: ranges})
	} else {
		delete(translated, "translation")
		translated.put("unresolved", true)
	}
	if len(link.Parts) == 0 {
		body.put("location", translated)
		return "", nil, archive, nil
	}
	other := maps.Clone(body)
	otherID := id()
	other.put("id", otherID)
	if link.Origin == "translation" {
		delete(source, "rects")
		if source["sourceAnchors"] == nil {
			if len(anchors) == len(link.Parts) {
				source.put("sourceAnchors", anchors)
			} else {
				source.put("unresolved", true)
			}
		}
		source.put("quote", original.String())
		other.put("quote", original.String())
		other.put("location", source)
		body.put("location", translated)
	} else {
		delete(translated, "sourceAnchors")
		other.put("quote", target.String())
		other.put("location", translated)
		body.put("location", source)
	}
	return otherID, other, true, nil
}

func (m *blockMigration) convertRange(r oldRange) (translationMarkRange, error) {
	part := r.translationMarkRange
	start, end := part.offsets()
	if start < 0 || start >= end {
		part.Start, part.End = nil, nil
	}
	part.Unresolved = true
	var best oldText
	for _, table := range []string{"translation_previous", "translations"} {
		var raw string
		err := m.tx.QueryRow("SELECT body FROM "+table+" WHERE document_id=? AND block_id=? AND source_hash=?", m.doc, part.BlockID, part.SourceHash).Scan(&raw)
		if errors.Is(err, sql.ErrNoRows) {
			continue
		}
		if err != nil {
			return part, err
		}
		var old oldText
		if err = json.Unmarshal([]byte(raw), &old); err != nil {
			return part, err
		}
		if err = m.joinTarget(&old); err != nil {
			return part, err
		}
		if old.Status != "complete" || !old.readable() {
			continue
		}
		if best.Target == "" || part.TargetText == old.Target {
			best = old
		}
		if part.TargetText == "" || part.TargetText == best.Target {
			break
		}
	}
	if best.Target == "" {
		return part, nil
	}
	b, found := m.blocks[part.BlockID]
	p := b.translationParagraph()
	if len(m.blocks) > 0 && (!found || p.SourceHash != part.SourceHash) {
		return part, nil
	}
	if !found {
		p = translationParagraph{BlockID: part.BlockID, SourceHash: part.SourceHash, Source: part.SourceText}
	}
	projection := projectTarget(best.Target)
	candidate := part
	if r.MatchedQuote != "" {
		candidate.Quote = r.MatchedQuote
	}
	if candidate.WholeBlock && candidate.TargetText == best.Target {
		return resolveTranslationRange(candidate, p, best.TranslationBlock), nil
	}
	// A status prefix used to belong to the caption DOM. Shift only if
	// both the original and the projected slice prove the same quote.
	saved := candidate.snapshot()
	if candidate.TargetText == best.Target && saved != projection.visible && strings.HasSuffix(saved, projection.visible) {
		shift := utf16Length(strings.TrimSuffix(saved, projection.visible))
		old, ok := textMarkSlice(saved, start, end)
		current, valid := textMarkSlice(projection.visible, start-shift, end-shift)
		if ok && valid && old == current && strings.TrimSpace(old) == strings.TrimSpace(candidate.Quote) {
			start -= shift
			end -= shift
			saved = projection.visible
		}
	}
	if saved == "" && len(r.SentenceIndexes) > 0 {
		if old, a, b, ok := best.window(r.SentenceIndexes); ok {
			selected, valid := textMarkSlice(old, start, end)
			window, _ := textMarkSlice(old, a, b)
			switch {
			case r.WholeSentence && strings.TrimSpace(window) == strings.TrimSpace(candidate.Quote):
				saved, start, end = old, a, b
			case valid && start >= a && end <= b && strings.TrimSpace(selected) == strings.TrimSpace(candidate.Quote):
				saved = old
			}
		}
	}
	match, ok := projection.matchQuote(candidate.Quote, saved, start, end)
	if !ok {
		return part, nil
	}
	return resolvedRange(candidate, p, best.Target, projection, match), nil
}

func (old oldText) window(indexes []int) (string, int, int, bool) {
	for i, n := range indexes {
		if n < 0 || n >= len(old.Sentences) || i > 0 && n != indexes[i-1]+1 {
			return "", 0, 0, false
		}
	}
	var text strings.Builder
	var start, end, offset int
	for i, s := range old.Sentences {
		if i == indexes[0] {
			start = offset
		}
		visible := projectTarget(*s.Target).visible
		text.WriteString(visible)
		offset += utf16Length(visible)
		if i == indexes[len(indexes)-1] {
			end = offset
		}
	}
	return text.String(), start, end, true
}
