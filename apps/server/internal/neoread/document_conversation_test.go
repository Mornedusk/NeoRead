package neoread

import (
	"encoding/json"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

func prepareConversationFixture(t *testing.T) (*Server, *documentAgent) {
	t.Helper()
	s, a := originalDocumentFixture(t)
	d, _ := s.Store.Document("doc")
	if err := os.WriteFile(s.Store.File(d), []byte("original fixture"), 0600); err != nil {
		t.Fatal(err)
	}
	c, err := s.processing.documentCorpus(t.Context(), "doc", nil)
	if err != nil {
		t.Fatal(err)
	}
	a.corpus = c
	return s, a
}
func conversationRequest(t *testing.T, s *Server, provider, prompt string) *httptest.ResponseRecorder {
	t.Helper()
	return request(t, s, "POST", "/api/documents/doc/chat", strings.NewReader(jsonText(map[string]any{"provider": provider, "prompt": prompt, "context": ""})))
}
func TestHistoricalCitationsValidateChatScopeAndOriginalContent(t *testing.T) {
	for _, scenario := range []string{"valid", "legacy", "old revision", "different document", "different session", "user message", "unknown block", "altered text", "wrong hash"} {
		t.Run(scenario, func(t *testing.T) {
			_, a := originalDocumentFixture(t)
			a.provider, a.sessionID = "claude", "current-session"
			ev := a.passageEvidence(0)
			message := Message{ID: "previous-answer", Role: "assistant", DocumentID: "doc", SessionID: a.sessionID}
			switch scenario {
			case "legacy":
				ev.BlockID = ""
			case "old revision":
				ev.Revision = "old"
			case "different document":
				message.DocumentID = "another-document"
			case "different session":
				message.SessionID = "another-session"
			case "user message":
				message.Role = "user"
			case "unknown block":
				ev.BlockID = "unreturned-999"
			case "altered text":
				ev.Text = "not the original"
				ev.Hash = sourceKey(ev.Text)
			case "wrong hash":
				ev.Hash = "wrong"
			}
			message.References = json.RawMessage(jsonText([]documentEvidence{ev}))
			input := AIInput{Chat: &chatInput{Agent: a, History: []Message{message}}}
			a.restoreHistoricalEvidence(input.Chat.History)
			refs, err := a.references("Answer [" + ev.SourceID + "]")
			var parsed []documentEvidence
			if err != nil || json.Unmarshal(refs, &parsed) != nil {
				t.Fatal(string(refs), err)
			}
			want := 0
			if scenario == "valid" || scenario == "legacy" {
				want = 1
			}
			if len(parsed) != want {
				t.Fatalf("unsafe or lost historical citation: %s", refs)
			}
			coverage := a.readingCoverage().(map[string]any)
			if coverage["readPassages"] != 0 || len(a.Evidence) != 0 {
				t.Fatal("historical citation inflated reading coverage", coverage)
			}
		})
	}
}

func TestHistoricalSourceLabelConflictsDoNotGuessTargets(t *testing.T) {
	_, a := originalDocumentFixture(t)
	first, second := a.passageEvidence(0), a.passageEvidence(1)
	second.SourceID = first.SourceID
	message := Message{Role: "assistant", DocumentID: "doc", References: json.RawMessage(jsonText([]documentEvidence{first, second}))}
	a.restoreHistoricalEvidence([]Message{message})
	if refs, err := a.references("[" + first.SourceID + "]"); err != nil || string(refs) != "[]" {
		t.Fatalf("ambiguous historical label acquired a target: %s %v", refs, err)
	}
	refs, err := a.references("[" + first.BlockID + "][" + second.BlockID + "]")
	var parsed []documentEvidence
	if err != nil || json.Unmarshal(refs, &parsed) != nil || len(parsed) != 2 {
		t.Fatalf("unambiguous block citations were lost: %s %v", refs, err)
	}
}
