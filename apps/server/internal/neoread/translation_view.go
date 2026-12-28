package neoread

import (
	"database/sql"
	"encoding/json"
	"errors"
)

// Work sees only current rows. Chapter status detects displaced translations
// but counts current progress. Readers also retain the last successful value.
type translationProjection int

const (
	workRows translationProjection = iota
	chapterProgress
	readingView
)

type translationKey struct{ block, hash string }

func (t TranslationBlock) key() translationKey { return translationKey{t.BlockID, t.SourceHash} }

type translationRows struct {
	current, previous map[translationKey]TranslationBlock
	translated        map[string]bool
}

type translationQuery interface {
	Query(string, ...any) (*sql.Rows, error)
}

// nil ids selects the document. Restrict both tables at the SQL boundary
// for a chapter or an incremental update.
func loadTranslationRows(db translationQuery, documentID string, ids []string, history bool) (translationRows, error) {
	result := translationRows{current: map[translationKey]TranslationBlock{}}
	filter := " WHERE document_id=?"
	args := []any{documentID}
	if ids != nil {
		filter += " AND block_id IN (SELECT value FROM json_each(?))"
		args = append(args, jsonText(ids))
	}
	query := "SELECT body,0 FROM translations" + filter
	if history {
		result.previous = map[translationKey]TranslationBlock{}
		result.translated = map[string]bool{}
		query += " UNION ALL SELECT body,1 FROM translation_previous" + filter
		args = append(args, args...)
	}
	rows, err := db.Query(query, args...)
	if err != nil {
		return result, err
	}
	defer rows.Close()
	for rows.Next() {
		var body string
		var previous bool
		var item TranslationBlock
		if err := rows.Scan(&body, &previous); err != nil {
			return result, err
		}
		if json.Unmarshal([]byte(body), &item) != nil {
			return result, errors.New("译文记录损坏")
		}
		item.Table = nil
		if item.Sentences == nil {
			item.Sentences = []TranslationSentence{}
		}
		if previous {
			result.previous[item.key()] = item
		} else {
			result.current[item.key()] = item
		}
		if history && item.Conversion == "" && (previous || item.Status == "complete") {
			result.translated[item.BlockID] = true
		}
	}
	return result, rows.Err()
}

func (r translationRows) project(base TranslationBlock, projection translationProjection, idle, replaced bool) TranslationBlock {
	current, exists := r.current[base.key()]
	if projection == readingView {
		if previous, ok := r.previous[base.key()]; ok {
			if current.Status == "failed" {
				previous.Status, previous.Error = current.Status, current.Error
			}
			return previous
		}
	}
	if exists {
		return current
	}
	if base.Conversion == "" && replaced && r.translated[base.BlockID] {
		base.Status, base.Error = "failed", "重新解析后匹配错误，需要重新翻译"
	} else if idle {
		base.Status = "idle"
	}
	return base
}

// A subscription pins source keys, not a copy of the reader DTO or prose.
type translationDescription struct {
	id, textHash, conversionHash, kind, source string
}

func (rows translationRows) describeTranslation(b PDFBlock) translationDescription {
	d := translationDescription{id: b.ID}

	if kind, source, ok := conversionWork(b); ok {
		d.kind, d.conversionHash = kind, translationHash(source)
		if kind == conversionOCR {
			b = b.withOCR(rows.current[translationKey{b.ID, d.conversionHash}])
		}
		if kind == conversionTable {
			d.source = source
		}
	}
	if text := translationSource(b); text != "" {
		d.textHash = translationHash(text)
	}
	return d
}

// Compose each block directly from the two independently keyed work units.
func composeTranslation(d translationDescription, rows translationRows, projection translationProjection, idle, replaced bool) (TranslationBlock, bool) {
	var item TranslationBlock
	if d.textHash != "" {
		item = rows.project(TranslationBlock{BlockID: d.id, SourceHash: d.textHash, Status: "pending", Sentences: []TranslationSentence{}}, projection, idle, replaced)
	}
	if d.conversionHash == "" {
		return item, d.textHash != ""
	}
	conv := rows.project(TranslationBlock{BlockID: d.id, Conversion: d.kind, SourceHash: d.conversionHash, Status: "idle", Sentences: []TranslationSentence{}}, projection, true, false)
	if d.textHash == "" {
		item = conv
	}
	switch d.kind {
	case conversionTable:
		item.Table = &TableConversion{Source: d.source, Status: conv.Status, Error: conv.Error, Markdown: conv.TableMarkdown}
	case conversionOCR:
		item.OCRText, item.OCRStatus = conv.OCRText, conv.Status
	}
	return item, true
}

func (s *documentAccess) translations(documentID string, m translationInput) ([]TranslationBlock, error) {
	return s.translationRecords(documentID, m, workRows, nil)
}

func (s *documentAccess) visibleTranslations(documentID string, m translationInput) ([]TranslationBlock, error) {
	return s.translationRecords(documentID, m, readingView, nil)
}

func (m layoutManifest) blockIDs() []string {
	ids := make([]string, len(m.Blocks))
	for i, b := range m.Blocks {
		ids[i] = b.ID
	}
	return ids
}

func (s *documentAccess) translationRecords(documentID string, m translationInput, projection translationProjection, ids []string) ([]TranslationBlock, error) {
	var byChapter bool
	if err := s.Store.DB.QueryRow("SELECT by_chapter FROM documents WHERE id=? AND type='pdf'", documentID).Scan(&byChapter); err != nil {
		return nil, err
	}
	rows, err := loadTranslationRows(s.Store.DB, documentID, ids, projection != workRows)
	if err != nil {
		return nil, err
	}
	out := []TranslationBlock{}
	if layout, ok := m.(layoutManifest); ok {
		replaced := projection != workRows && layout.Run != ""
		for _, b := range layout.Blocks {
			d := rows.describeTranslation(b)
			if projection == workRows && d.kind == conversionOCR && !translatableBlock(b) {
				continue
			}
			if item, ok := composeTranslation(d, rows, projection, byChapter || replaced, replaced); ok {
				out = append(out, item)
			}
		}
	} else {
		for _, base := range m.translationItems() {
			out = append(out, rows.project(base, projection, byChapter, false))
		}
	}
	return out, nil
}
