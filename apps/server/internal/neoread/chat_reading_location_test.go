package neoread

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
)

func TestChatReadingLocationValidation(t *testing.T) {
	s, _ := prepareConversationFixture(t)
	for _, location := range []string{
		`{"type":"pdf","page":1}`, `{"type":"epub","href":"../outside"}`,
		`{"type":"epub","href":"a.xhtml","progression":2}`, `null`,
		`{"type":"epub","href":"a.xhtml","locator":"invalid"}`,
		`{"type":"epub","href":"a.xhtml","extra":"` + strings.Repeat("x", 16384) + `"}`,
	} {
		out := request(t, s, "POST", "/api/documents/doc/chat", strings.NewReader(`{"provider":"codex","prompt":"这里是什么","context":"","readingLocation":`+location+`}`))
		if out.Code != http.StatusBadRequest {
			t.Fatalf("accepted invalid reading location: %d", out.Code)
		}
	}
	history, _ := s.Store.chatHistory("doc")
	if len(history) != 0 {
		t.Fatal("invalid position saved a message")
	}
}

func TestDocumentReadingLocationIsNavigationUntilToolRead(t *testing.T) {
	_, a := prepareConversationFixture(t)
	position := json.RawMessage(`{"type":"epub","href":"b.xhtml#end","progression":0.7,"locator":"{}"}`)
	in := AIInput{Chat: &chatInput{Title: "test", Question: "这里的实验是什么", ReadingLocation: position}}
	prompt := string(readingLocationSelector(in.Chat.ReadingLocation))
	if !strings.Contains(prompt, `"sectionId":"b.xhtml"`) || strings.Contains(prompt, "37 transactions") || strings.Contains(prompt, "COBALT-19") || len(a.Evidence) != 0 {
		t.Fatal("navigation attached original text or counted as evidence", prompt)
	}
	if _, err := a.call(t.Context(), "read_passage", readingLocationSelector(position)); err != nil {
		t.Fatal(err)
	}
	if len(a.Evidence) == 0 || !strings.Contains(jsonText(a.Evidence), "37 transactions") {
		t.Fatal("could not read the captured chapter")
	}
	for _, e := range a.Evidence {
		if !strings.Contains(string(e.Location), "b.xhtml") {
			t.Fatal("read another chapter")
		}
	}
	if string(readingLocationSelector(json.RawMessage(`{"type":"pdf","page":13}`))) != `{"fromPage":13,"toPage":13}` {
		t.Fatal("PDF snapshot did not map to the exact page")
	}
}
