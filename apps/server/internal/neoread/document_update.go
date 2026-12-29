package neoread

import (
	"bytes"
	"encoding/json"
	"net/http"
)

func validLocation(data json.RawMessage, kind string) bool {
	var l struct {
		Type string `json:"type"`
		Page int    `json:"page"`
	}
	if json.Unmarshal(data, &l) != nil || l.Type != kind {
		return false
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal(data, &fields) != nil {
		return false
	}
	for name, value := range fields {
		switch name {
		case "type", "page", "x", "y", "rects", "quote", "quoteContext", "sourceAnchors", "reflowBlockId", "reflowPosition", "unresolved":
		case "translation":
			var mark translationMark
			decoder := json.NewDecoder(bytes.NewReader(value))
			decoder.DisallowUnknownFields()
			if decoder.Decode(&mark) != nil || len(mark.Ranges) == 0 || len(mark.Ranges) > 512 {
				return false
			}
		default:
			return false
		}
	}
	return kind == "pdf" && l.Page > 0
}
func (s *libraryService) updateDocument(w http.ResponseWriter, r *http.Request) {
	d, err := s.Store.Document(r.PathValue("id"))
	if err != nil {
		fail(w, 404, "文档不存在")
		return
	}
	var v struct {
		Title           json.RawMessage            `json:"title"`
		Author          json.RawMessage            `json:"author"`
		Category        json.RawMessage            `json:"category"`
		Tags            json.RawMessage            `json:"tags"`
		Folders         json.RawMessage            `json:"folders"`
		ExpectedFolders []string                   `json:"expectedFolders"`
		Favorite        *bool                      `json:"favorite"`
		Progress        json.RawMessage            `json:"progress"`
		Percentage      *float64                   `json:"percentage"`
		Metadata        map[string]json.RawMessage `json:"metadata"`
		Status          *string                    `json:"readingStatus"`
	}
	if !decode(w, r, &v) {
		return
	}
	var title, author, category, tags, folders, metadata, status any
	if v.Title != nil {
		title, err = metadataText(v.Title, 300, false)
		if err != nil {
			fail(w, 400, "标题须为 1–300 个字符，不能包含控制字符")
			return
		}
	}
	if v.Author != nil {
		author, err = metadataText(v.Author, 200, true)
		if err != nil {
			fail(w, 400, "作者最多 200 个字符，不能包含控制字符")
			return
		}
	}
	if v.Metadata != nil || v.Title != nil {
		m := d.Metadata
		if err = m.ApplyManual(v.Metadata); err != nil {
			fail(w, 400, err.Error())
			return
		}
		if v.Title != nil {
			if title == m.SuggestedTitle {
				m.SuggestedTitle = ""
			}
			if m.Sources == nil {
				m.Sources = map[string]string{}
			}
			m.Sources["title"] = "manual"
		}
		if _, ok := v.Metadata["creators"]; ok && v.Author == nil {
			author = CreatorNames(m.Creators)
		}
		b, _ := json.Marshal(m)
		metadata = string(b)
	}
	if v.Status != nil {
		if !validReadingStatus(*v.Status) {
			fail(w, 400, "阅读状态须为未读、在读或已读")
			return
		}
		status = *v.Status
	} else if v.Percentage != nil && *v.Percentage > 0 && d.ReadingStatus == "unread" {
		// Reading starts on the first progress; finishing stays a user decision.
		status = "reading"
	}
	if v.Category != nil {
		var c string
		if json.Unmarshal(v.Category, &c) != nil || !validCategory(c) {
			fail(w, 400, "类型必须为书籍、文章或论文")
			return
		}
		category = c
	}
	if v.Tags != nil {
		normalized, e := normalizeTags(v.Tags)
		if e != nil {
			fail(w, 400, e.Error())
			return
		}
		b, _ := json.Marshal(normalized)
		tags = string(b)
	}
	if v.Folders != nil {
		normalized, e := normalizeTags(v.Folders)
		if e != nil {
			fail(w, 400, "分类必须为数组，最多 30 个，每个 1–40 个字符")
			return
		}
		b, _ := json.Marshal(normalized)
		folders = string(b)
	}
	if v.Progress != nil {
		if !validLocation(v.Progress, d.Type) {
			fail(w, 400, "无效阅读位置")
			return
		}
		d.Progress = v.Progress
	}
	if v.Percentage != nil {
		if *v.Percentage < 0 || *v.Percentage > 1 {
			fail(w, 400, "无效进度")
			return
		}
		d.Percentage = *v.Percentage
	}
	if v.Favorite != nil {
		d.Favorite = *v.Favorite
	}
	var openedAt any
	// Organization and favorites must not move a document into recent reading.
	if v.Progress != nil || v.Percentage != nil || (v.Favorite == nil && v.Category == nil && v.Tags == nil && v.Folders == nil && v.Title == nil && v.Author == nil && v.Metadata == nil && v.Status == nil) {
		openedAt = now()
	}
	var progress any
	if v.Progress != nil {
		progress = string(v.Progress)
	}
	query := "UPDATE documents SET title=COALESCE(?,title),author=COALESCE(?,author),favorite=COALESCE(?,favorite),progress=COALESCE(?,progress),percentage=COALESCE(?,percentage),last_opened_at=COALESCE(?,last_opened_at),category=COALESCE(?,category),tags=COALESCE(?,tags),folders=COALESCE(?,folders),metadata=COALESCE(?,metadata),reading_status=COALESCE(?,reading_status),category_source=CASE WHEN ? IS NOT NULL THEN 'manual' ELSE category_source END,classification_status=CASE WHEN ? IS NOT NULL THEN 'done' ELSE classification_status END,classification_error=CASE WHEN ? IS NOT NULL THEN '' ELSE classification_error END WHERE id=?"
	args := []any{title, author, v.Favorite, progress, v.Percentage, openedAt, category, tags, folders, metadata, status, category, category, category, d.ID}
	if v.ExpectedFolders != nil {
		if v.Folders == nil {
			fail(w, 400, "须同时指定分类")
			return
		}
		// Compare the membership snapshot in the write itself: a folder migration
		// may commit between loading the document and updating it.
		expected, _ := json.Marshal(v.ExpectedFolders)
		query += " AND (SELECT json_group_array(value) FROM json_each(folders)) = (SELECT json_group_array(value) FROM json_each(?))"
		args = append(args, string(expected))
	}
	result, err := s.Store.DB.Exec(query, args...)
	if err != nil {
		fail(w, 500, "保存失败")
		return
	}
	if v.ExpectedFolders != nil {
		changed, err := result.RowsAffected()
		if err != nil {
			fail(w, 500, "无法确认分类更新")
			return
		}
		if changed == 0 {
			fail(w, 409, "论文归属已变更，请按最新分类重试")
			return
		}
	}
	d, err = s.Store.Document(d.ID)
	if err != nil {
		fail(w, 500, "无法读取文档")
		return
	}
	respond(w, 200, d)
}
