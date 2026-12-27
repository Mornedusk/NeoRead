package neoread

import (
	"context"
	"encoding/json"
	"net/http"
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
	var location struct {
		Translation *translationMark `json:"translation"`
	}
	json.Unmarshal(a.Location, &location)
	if location.Translation != nil {
		if m, e := s.readLayout(d.ID); e == nil {
			if translations, e := s.visibleTranslations(d.ID, m); e == nil {
				a = enrichTranslationAnnotation(a, translations)
			}
		}
	}
	result, err := s.Store.saveAnnotation(a)
	if err != nil {
		fail(w, 500, "批注保存失败")
		return
	}
	respond(w, 201, result)
}
