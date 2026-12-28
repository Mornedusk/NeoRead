package neoread

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"neoread.local/server/internal/fault"
)

type ChatSession struct {
	ID            string   `json:"id"`
	DocumentID    string   `json:"documentId"`
	Title         string   `json:"title"`
	Provider      string   `json:"provider"`
	CreatedAt     string   `json:"createdAt"`
	UpdatedAt     string   `json:"updatedAt"`
	WorkDirectory string   `json:"workDirectory,omitempty"`
	LatestRun     *ChatRun `json:"latestRun,omitempty"`
}

// Migrate in a single transaction. IDs, evidence, reading positions and annotation
// links stay intact.
func (s *Store) ensureDefaultChatSession(documentID, provider string) (string, error) {
	tx, err := s.DB.Begin()
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	var sessionID string
	err = tx.QueryRow("SELECT id FROM chat_sessions WHERE document_id=? ORDER BY rowid LIMIT 1", documentID).Scan(&sessionID)
	if err == nil {
		return sessionID, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return "", err
	}
	sessionID = id()
	stamp := now()
	if _, err = tx.Exec("INSERT INTO chat_sessions(id,document_id,title,provider,created_at,updated_at) VALUES(?,?,?,?,?,?)", sessionID, documentID, "默认会话", provider, stamp, stamp); err != nil {
		return "", err
	}
	if _, err = tx.Exec("UPDATE messages SET body=json_set(body,'$.sessionId',?) WHERE document_id=? AND COALESCE(json_extract(body,'$.sessionId'),'')=''", sessionID, documentID); err != nil {
		return "", err
	}
	return sessionID, tx.Commit()
}

const chatSessionColumns = "c.id,c.document_id,c.title,c.provider,c.created_at,c.updated_at,COALESCE(w.directory,'')"
const chatSessionTables = " FROM chat_sessions c LEFT JOIN chat_workspaces w ON w.session_id=c.id"

func (v *ChatSession) scan(row interface{ Scan(...any) error }) error {
	return row.Scan(&v.ID, &v.DocumentID, &v.Title, &v.Provider, &v.CreatedAt, &v.UpdatedAt, &v.WorkDirectory)
}

func validateBoundDirectory(directory string) error {
	resolved, err := resolveChatWorkDirectory(directory)
	if err != nil || resolved != directory {
		return errors.New("工作目录已变化或不可用，请重新选择")
	}
	return nil
}

func resolveChatWorkDirectory(input string) (string, error) {
	if !filepath.IsAbs(input) {
		return "", errors.New("请选择工作目录的绝对路径")
	}
	directory, err := filepath.EvalSymlinks(input)
	if err != nil {
		return "", errors.New("无法访问工作目录")
	}
	info, err := os.Stat(directory)
	if err != nil || !info.IsDir() {
		return "", errors.New("无法访问工作目录")
	}
	return directory, nil
}

func (s *Store) chatSession(documentID, sessionID string) (ChatSession, error) {
	var session ChatSession
	err := session.scan(s.DB.QueryRow("SELECT "+chatSessionColumns+chatSessionTables+" WHERE c.id=? AND c.document_id=?", sessionID, documentID))
	return session, err
}

// Avoid taking the legacy generation lock for ordinary session polling.
func (s *chatService) ensureChatSession(documentID, provider string) (string, error) {
	var existing string
	err := s.Store.DB.QueryRow("SELECT id FROM chat_sessions WHERE document_id=? ORDER BY rowid LIMIT 1", documentID).Scan(&existing)
	if err == nil {
		return existing, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return "", err
	}
	s.aiMu.Lock()
	defer s.aiMu.Unlock()
	return s.Store.ensureDefaultChatSession(documentID, provider)
}
func (s *chatService) listChatSessions(w http.ResponseWriter, r *http.Request) {
	doc, err := s.Store.Document(r.PathValue("id"))
	if err != nil || doc.DeletedAt != "" {
		fail(w, 404, "文档不存在")
		return
	}
	provider := s.aiConfig().Primary
	_, err = s.ensureChatSession(doc.ID, provider)
	if err != nil {
		fail(w, 500, "无法迁移会话历史")
		return
	}
	rows, err := s.Store.DB.Query("SELECT "+chatSessionColumns+chatSessionTables+" WHERE c.document_id=? ORDER BY c.rowid", doc.ID)
	if err != nil {
		fail(w, 500, "无法读取会话")
		return
	}
	sessions := []ChatSession{}
	for rows.Next() {
		var v ChatSession
		if err = v.scan(rows); err != nil {
			break
		}
		sessions = append(sessions, v)
	}
	rowErr := rows.Err()
	rows.Close()
	if err != nil || rowErr != nil {
		fail(w, 500, "无法读取会话")
		return
	}
	for i := range sessions {
		run, err := s.Store.latestChatRun(sessions[i].ID)
		if err == nil {
			sessions[i].LatestRun = &run
		} else if !errors.Is(err, sql.ErrNoRows) {
			fail(w, 500, "无法读取运行状态")
			return
		}
	}
	respond(w, 200, sessions)
}
func (s *chatService) createChatSession(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Title    string `json:"title"`
		Provider string `json:"provider"`
	}
	if !decode(w, r, &req) {
		return
	}
	if req.Title == "" {
		req.Title = "新会话"
	}
	title, err := metadataText(json.RawMessage(jsonText(req.Title)), 80, false)
	if err != nil || req.Provider != "" && !s.validAgent(req.Provider) {
		fail(w, 400, "会话名称或后端无效")
		return
	}
	doc, err := s.Store.Document(r.PathValue("id"))
	if err != nil || doc.DeletedAt != "" {
		fail(w, 404, "文档不存在")
		return
	}
	ctx, finish, err := s.beginDocumentTask(r.Context(), doc.ID)
	if err != nil {
		fail(w, 409, "文档不可用")
		return
	}
	defer finish()
	_, err = s.ensureChatSession(doc.ID, req.Provider)
	if err != nil {
		fail(w, 500, "无法迁移会话历史")
		return
	}
	v := ChatSession{ID: id(), DocumentID: doc.ID, Title: title, Provider: req.Provider, CreatedAt: now(), UpdatedAt: now()}
	_, err = s.Store.DB.ExecContext(ctx, "INSERT INTO chat_sessions(id,document_id,title,provider,created_at,updated_at) VALUES(?,?,?,?,?,?)", v.ID, v.DocumentID, v.Title, v.Provider, v.CreatedAt, v.UpdatedAt)
	if err != nil {
		fail(w, 500, "无法创建会话")
		return
	}
	respond(w, 201, v)
}
func (s *chatService) updateChatSession(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Title         *string `json:"title"`
		Provider      *string `json:"provider"`
		WorkspaceID   *string `json:"workspaceId"`
		WorkDirectory *string `json:"workDirectory"`
	}
	if !decode(w, r, &req) {
		return
	}
	s.chatMu.Lock()
	defer s.chatMu.Unlock()
	v, err := s.Store.chatSession(r.PathValue("id"), r.PathValue("session"))
	if err != nil {
		fail(w, 404, "会话不存在")
		return
	}
	if req.Title != nil {
		title, e := metadataText(json.RawMessage(jsonText(*req.Title)), 80, false)
		if e != nil {
			fail(w, 400, "会话名称无效")
			return
		}
		v.Title = title
	}
	if req.Provider != nil {
		if !s.validAgent(*req.Provider) {
			fail(w, 400, "后端无效")
			return
		}
		if s.chatRuns[v.ID] != nil || s.chatReservations[v.ID] {
			fail(w, 409, "请等待当前会话运行结束后切换后端")
			return
		}
		v.Provider = *req.Provider
	}
	oldDirectory := v.WorkDirectory
	if req.WorkspaceID != nil || req.WorkDirectory != nil {
		if req.WorkspaceID != nil && req.WorkDirectory != nil {
			fail(w, 400, "请选择一个工作目录")
			return
		}
		if s.chatRuns[v.ID] != nil || s.chatReservations[v.ID] {
			fail(w, 409, "请等待当前会话运行结束后切换目录")
			return
		}
		directory, status, err := s.selectChatWorkspace(r.Context(), req.WorkspaceID, req.WorkDirectory)
		if err != nil {
			fail(w, status, err.Error())
			return
		}
		v.WorkDirectory = directory
	}
	v.UpdatedAt = now()
	if err = s.Store.updateChatSession(v, oldDirectory); err != nil {
		fail(w, 500, "无法保存会话")
		return
	}
	if oldDirectory != v.WorkDirectory {
		s.diagnosticEvent(slog.LevelInfo, "chat.session.directory_changed", "requestId", requestID(r.Context()), "documentId", v.DocumentID, "sessionId", v.ID, "bound", v.WorkDirectory != "")
	}
	respond(w, 200, v)
}

func (s *Store) updateChatSession(v ChatSession, oldDirectory string) error {
	workspaceChanged := oldDirectory != v.WorkDirectory
	tx, err := s.DB.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err = tx.Exec("UPDATE chat_sessions SET title=?,provider=?,updated_at=? WHERE id=?", v.Title, v.Provider, v.UpdatedAt, v.ID); err != nil {
		return err
	}
	if v.WorkDirectory != "" && workspaceChanged {
		_, err = tx.Exec(`INSERT INTO chat_workspace_registry(id,directory) VALUES(?,?) ON CONFLICT(directory) DO NOTHING`, id(), v.WorkDirectory)
		if err != nil {
			return err
		}
	}
	if workspaceChanged {
		if v.WorkDirectory == "" {
			_, err = tx.Exec("DELETE FROM chat_workspaces WHERE session_id=?", v.ID)
		} else {
			_, err = tx.Exec("INSERT INTO chat_workspaces(session_id,directory) VALUES(?,?) ON CONFLICT(session_id) DO UPDATE SET directory=excluded.directory", v.ID, v.WorkDirectory)
		}
		if err != nil {
			return err
		}
	}
	return tx.Commit()
}

// deleteChatSession removes a finished session with its messages, runs and
// activity records. Annotations keep their text but lose the link to a
// deleted answer; usage records are kept so totals stay accurate.
func (s *chatService) deleteChatSession(w http.ResponseWriter, r *http.Request) {
	s.chatMu.Lock()
	defer s.chatMu.Unlock()
	v, err := s.Store.chatSession(r.PathValue("id"), r.PathValue("session"))
	if err != nil {
		fail(w, 404, "会话不存在")
		return
	}
	if s.chatRuns[v.ID] != nil || s.chatReservations[v.ID] {
		fail(w, 409, "请等待当前会话运行结束后删除")
		return
	}
	if err = s.Store.deleteChatSession(v.DocumentID, v.ID); err != nil {
		s.diagnosticEvent(slog.LevelWarn, "chat.session.delete_failed", "documentId", v.DocumentID, "sessionId", v.ID, "errorCode", fault.KindOf(err))
		fail(w, 500, "无法删除会话")
		return
	}
	s.diagnosticEvent(slog.LevelInfo, "chat.session.deleted", "documentId", v.DocumentID, "sessionId", v.ID)
	respond(w, 200, map[string]bool{"ok": true})
}

func (s *Store) deleteChatSession(documentID, sessionID string) error {
	tx, err := s.DB.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	const sessionMessages = "SELECT id FROM messages WHERE document_id=? AND json_extract(body,'$.sessionId')=?"
	for _, q := range []string{
		"UPDATE annotations SET body=json_set(body,'$.answerId','') WHERE document_id=? AND json_extract(body,'$.answerId') IN (" + sessionMessages + ")",
		"DELETE FROM chat_agent_runs WHERE document_id=? AND json_extract(body,'$.messageId') IN (" + sessionMessages + ")",
	} {
		if _, err = tx.Exec(q, documentID, documentID, sessionID); err != nil {
			return err
		}
	}
	if _, err = tx.Exec("DELETE FROM messages WHERE document_id=? AND json_extract(body,'$.sessionId')=?", documentID, sessionID); err != nil {
		return err
	}
	if _, err = tx.Exec("DELETE FROM chat_sessions WHERE id=? AND document_id=?", sessionID, documentID); err != nil {
		return err
	}
	return tx.Commit()
}
func (s *chatService) sessionMessages(w http.ResponseWriter, r *http.Request) {
	v, err := s.Store.chatSession(r.PathValue("id"), r.PathValue("session"))
	if err != nil {
		fail(w, 404, "会话不存在")
		return
	}
	messages, err := s.Store.chatHistory(v.DocumentID, v.ID)
	if err != nil {
		fail(w, 500, "无法读取对话")
		return
	}
	if messages == nil {
		messages = []Message{}
	}
	s.Store.restoreWorkTimelines(r.Context(), v.ID, messages)
	respond(w, 200, messages)
}
func sessionTitle(question string) string {
	runes := []rune(strings.Join(strings.Fields(question), " "))
	if len(runes) > 32 {
		return string(runes[:32]) + "…"
	}
	return string(runes)
}

// visibleReasoning drops reasoning with no visible text; some providers stream
// thinking that is only line breaks.
func visibleReasoning(reasoning string) string {
	if strings.TrimSpace(reasoning) == "" {
		return ""
	}
	return reasoning
}

func (s *Store) saveChatAnswer(ctx context.Context, chat *chatInput, text, reasoning string) error {
	message := Message{ID: id(), CreatedAt: now(), DocumentID: chat.DocumentID, SessionID: chat.SessionID, Role: "assistant", Content: text, Reasoning: visibleReasoning(reasoning), Tools: chat.toolSnapshot(), WebSources: chat.webSourcesSnapshot(), WorkTimeline: chat.workTimelineSnapshot()}
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err = tx.ExecContext(ctx, "INSERT INTO messages VALUES(?,?,?,?)", message.ID, message.DocumentID, jsonText(message), message.CreatedAt); err != nil {
		return err
	}
	return tx.Commit()
}
