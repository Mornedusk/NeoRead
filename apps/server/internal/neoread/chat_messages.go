package neoread

import (
	"encoding/json"
	"net/http"
)

func (s *chatService) messages(w http.ResponseWriter, r *http.Request) {
	var defaultID string
	if s.Store.DB.QueryRow("SELECT id FROM chat_sessions WHERE document_id=? ORDER BY rowid LIMIT 1", r.PathValue("id")).Scan(&defaultID) == nil {
		r.SetPathValue("session", defaultID)
		s.sessionMessages(w, r)
		return
	}
	rows, err := s.Store.DB.Query("SELECT body FROM messages WHERE document_id=? ORDER BY created_at", r.PathValue("id"))
	if err != nil {
		fail(w, 500, "读取对话失败")
		return
	}
	defer rows.Close()
	out := []json.RawMessage{}
	for rows.Next() {
		var b string
		if rows.Scan(&b) == nil {
			out = append(out, json.RawMessage(b))
		}
	}
	respond(w, 200, out)
}
func (s *Store) saveMessage(m Message) error {
	if m.ID == "" {
		m.ID = id()
	}
	m.CreatedAt = now()
	b, err := json.Marshal(m)
	if err != nil {
		return err
	}
	_, err = s.DB.Exec("INSERT INTO messages VALUES(?,?,?,?)", m.ID, m.DocumentID, string(b), m.CreatedAt)
	return err
}
