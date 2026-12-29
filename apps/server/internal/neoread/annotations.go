package neoread

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
)

func (s *annotationService) annotations(w http.ResponseWriter, r *http.Request) {
	items, err := s.Store.documentAnnotations(r.Context(), r.PathValue("id"))
	if err != nil {
		fail(w, 500, "无法读取批注")
		return
	}
	respond(w, 200, items)
}

func (s *Store) documentAnnotations(ctx context.Context, documentID string) ([]json.RawMessage, error) {
	rows, err := s.DB.QueryContext(ctx, "SELECT body FROM annotations WHERE document_id=? ORDER BY rowid", documentID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := []json.RawMessage{}
	for rows.Next() {
		var b string
		if err = rows.Scan(&b); err != nil {
			return nil, err
		}
		items = append(items, json.RawMessage(b))
	}
	return items, rows.Err()
}

func (s *annotationService) saveAnnotation(w http.ResponseWriter, r *http.Request) {
	d, err := s.Store.Document(r.PathValue("id"))
	if err != nil {
		fail(w, 404, "文档不存在")
		return
	}
	var a Annotation
	if !decode(w, r, &a) {
		return
	}
	if !validLocation(a.Location, d.Type) || (a.Kind != "highlight" && a.Kind != "underline" && a.Kind != "note" && a.Kind != "question" && a.Kind != "bookmark") {
		fail(w, 400, "批注类型或位置无效")
		return
	}
	a.ID = id()
	a.DocumentID = d.ID
	a.CreatedAt = now()
	a.AnswerID, a.Resolved = "", false
	var loc map[string]json.RawMessage
	json.Unmarshal(a.Location, &loc)
	if raw := loc["translation"]; len(raw) != 0 {
		defer s.Store.processingLocks.lock(d.ID)()
		var mark translationMark
		json.Unmarshal(raw, &mark)
		switch s.validateTranslationRanges(d.ID, mark.Ranges) {
		case 400:
			fail(w, 400, "译文选区无效")
			return
		case 409:
			fail(w, 409, "译文已更新，请重新选择")
			return
		case 500:
			fail(w, 500, "无法读取译文")
			return
		}
		loc["translation"] = json.RawMessage(jsonText(mark))
		a.Location = json.RawMessage(jsonText(loc))
	}
	result, err := s.Store.saveAnnotation(a)
	if err != nil {
		fail(w, 500, "批注保存失败")
		return
	}
	respond(w, 201, result)
}

func (s *annotationService) validateTranslationRanges(document string, ranges []translationMarkRange) int {
	ids := make([]string, len(ranges))
	for i, r := range ranges {
		start, end := r.offsets()
		if r.Unresolved || r.BlockID == "" || r.SourceHash == "" || strings.TrimSpace(r.Quote) == "" || len(r.snapshot()) > 1<<20 ||
			r.WholeBlock && (r.Start != nil || r.End != nil) || !r.WholeBlock && (start < 0 || start >= end) {
			return 400
		}
		ids[i] = r.BlockID
	}
	m, err := s.readTranslationBlocks(document, ids)
	if err != nil {
		return 409
	}
	items, err := s.translationRecords(document, m, readingView, ids)
	if err != nil {
		return 500
	}
	current := map[translationKey]TranslationBlock{}
	for _, t := range items {
		if t.readable() {
			current[t.key()] = t
		}
	}
	blocks := map[string]int{}
	for i, b := range m.Blocks {
		blocks[b.ID] = i
	}
	last, previousEnd := -1, 0
	for i, r := range ranges {
		t, ok := current[translationKey{r.BlockID, r.SourceHash}]
		if !ok || r.TargetText != "" && r.TargetText != t.Target {
			return 409
		}
		index := blocks[r.BlockID]
		start, end := r.offsets()
		if index < last || index == last && (start < previousEnd || previousEnd < 0) {
			return 400
		}
		last, previousEnd = index, end
		p := projectTarget(t.Target)
		if r.WholeBlock {
			if strings.TrimSpace(r.Quote) != strings.TrimSpace(t.Target) && strings.TrimSpace(r.Quote) != strings.TrimSpace(p.visible) {
				return 400
			}
			r.RenderedText = ""
		} else {
			visible := p.visible
			if r.RenderedText != "" && r.RenderedText != visible {
				if r.TargetText == "" {
					return 400
				}
				visible = r.RenderedText
			} else if _, ok := p.selection(start, end); !ok {
				return 400
			}
			selected, ok := textMarkSlice(visible, start, end)
			if !ok || strings.TrimSpace(selected) != strings.TrimSpace(r.Quote) {
				return 400
			}
			r.RenderedText = ""
			if visible != t.Target {
				r.RenderedText = visible
			}
		}
		r.TargetText, r.SourceText = t.Target, translationSource(m.Blocks[index])
		ranges[i] = r
	}
	return 0
}
