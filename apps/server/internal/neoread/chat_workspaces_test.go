package neoread

import (
	"encoding/json"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
)

func TestChatWorkspaceBindingAndReusableSelection(t *testing.T) {
	s, _ := prepareConversationFixture(t)
	list := func() []chatWorkspace {
		t.Helper()
		out := request(t, s, "GET", "/api/chat-workspaces", nil)
		var workspaces []chatWorkspace
		if out.Code != 200 || json.Unmarshal(out.Body.Bytes(), &workspaces) != nil {
			t.Fatal(out.Code, out.Body.String())
		}
		return workspaces
	}
	patch := func(session ChatSession, fields map[string]string) *httptest.ResponseRecorder {
		t.Helper()
		return request(t, s, "PATCH", "/api/documents/doc/chat-sessions/"+session.ID, strings.NewReader(jsonText(fields)))
	}
	first, second := createSessionTest(t, s), createSessionTest(t, s)
	if len(list()) != 0 {
		t.Fatal("Chat created a workspace")
	}
	project := t.TempDir()
	if out := patch(first, map[string]string{"workDirectory": project}); out.Code != 200 {
		t.Fatal(out.Code, out.Body.String())
	}
	for _, fields := range []map[string]string{
		{"workDirectory": "relative"},
		{"workspaceId": "unknown", "workDirectory": ""},
	} {
		if out := patch(first, fields); out.Code != 400 {
			t.Fatal(out.Code, out.Body.String())
		}
	}
	s.chat.chatReservations = map[string]bool{first.ID: true}
	if out := patch(first, map[string]string{"workDirectory": ""}); out.Code != 409 {
		t.Fatal(out.Code, out.Body.String())
	}
	delete(s.chat.chatReservations, first.ID)
	if out := patch(first, map[string]string{"title": "Renamed"}); out.Code != 200 {
		t.Fatal(out.Code, out.Body.String())
	}
	bound, err := s.Store.chatSession("doc", first.ID)
	if err != nil || bound.WorkDirectory == "" {
		t.Fatal(bound, err)
	}
	if out := patch(first, map[string]string{"workDirectory": ""}); out.Code != 200 {
		t.Fatal(out.Code, out.Body.String())
	}
	unbound, err := s.Store.chatSession("doc", first.ID)
	if err != nil || unbound.WorkDirectory != "" {
		t.Fatal(unbound, err)
	}
	workspaces := list()
	if len(workspaces) != 1 || workspaces[0].ID == "" {
		t.Fatal(workspaces)
	}
	if out := patch(second, map[string]string{"workspaceId": workspaces[0].ID}); out.Code != 200 {
		t.Fatal(out.Code, out.Body.String())
	}
	project, err = filepath.EvalSymlinks(project)
	if err != nil {
		t.Fatal(err)
	}
	active, err := s.Store.chatSession("doc", second.ID)
	if err != nil || active.WorkDirectory != project {
		t.Fatal(active, err)
	}
}

func TestChatWorkspaceRegistryBackfillsExistingSessions(t *testing.T) {
	s, _ := prepareConversationFixture(t)
	session := createSessionTest(t, s)
	directory := t.TempDir()
	if _, err := s.Store.DB.Exec("INSERT INTO chat_workspaces(session_id,directory) VALUES(?,?)", session.ID, directory); err != nil {
		t.Fatal(err)
	}
	var previousID string
	for range 2 {
		store, err := OpenLibrary(s.Store.Root)
		if err != nil {
			t.Fatal(err)
		}
		var registered chatWorkspace
		err = store.DB.QueryRow("SELECT id,directory FROM chat_workspace_registry").Scan(&registered.ID, &registered.Directory)
		store.DB.Close()
		if err != nil || registered.Directory != directory || registered.ID == "" {
			t.Fatal(registered, err)
		}
		if previousID != "" && registered.ID != previousID {
			t.Fatal("workspace identity changed across opens")
		}
		previousID = registered.ID
	}
}
