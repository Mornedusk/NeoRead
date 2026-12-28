package neoread

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"neoread.local/server/internal/harness"
)

func TestSessionReadSourcesBeforeDone(t *testing.T) {

	s, a := prepareConversationFixture(t)
	var read, searchOnly documentEvidence
	for i, passage := range a.corpus.Passages {
		switch {
		case strings.Contains(passage.Text, "serial transactions"):
			read = a.passageEvidence(i)
		case strings.Contains(passage.Text, "37 transactions"):
			searchOnly = a.passageEvidence(i)
		}
	}
	if read.BlockID == "" || searchOnly.BlockID == "" || read.BlockID == searchOnly.BlockID {
		t.Fatal("missing distinct fixture passages")
	}

	citation := "[" + read.SourceID + "]"
	finish := make(chan struct{})
	var releaseOnce sync.Once
	release := func() { releaseOnce.Do(func() { close(finish) }) }

	defer release()
	installHarness(t, s, "codex", func(ctx context.Context, req harness.Request, emit func(harness.Event) error) (harness.Result, error) {
		if !strings.Contains(req.Prompt, read.Text) {
			t.Error("missing passage")
		}
		text := "原文段落 " + citation
		if err := emit(harness.Event{Text: text}); err != nil {
			return harness.Result{}, err
		}
		select {
		case <-ctx.Done():
			return harness.Result{}, ctx.Err()
		case <-finish:
		}
		return harness.Result{Text: text, FinishReason: "stop"}, nil
	})
	host := httptest.NewServer(s.Handler())
	defer host.Close()
	session := createSessionTest(t, s)
	other := createSessionTest(t, s)
	run := startSessionTest(t, s, session, "Read and compare")
	path := "/api/documents/doc/chat-sessions/" + session.ID + "/runs/" + run.ID
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, host.URL+path+"/events", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer test-secret")
	stream, err := host.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer stream.Body.Close()
	if stream.StatusCode != http.StatusOK {
		t.Fatal(stream.StatusCode)
	}

	// Observe the citation on the live SSE stream while the provider is still blocked.
	var attempt, event string
	var keys []string
	var text strings.Builder
	scanner := bufio.NewScanner(stream.Body)
	for scanner.Scan() {
		line := scanner.Text()
		if name, ok := strings.CutPrefix(line, "event: "); ok {
			event = name
			continue
		}
		data, ok := strings.CutPrefix(line, "data: ")
		if !ok {
			continue
		}
		switch event {
		case "read_sources":
			var frame chatReadSourcesEvent
			if json.Unmarshal([]byte(data), &frame) != nil || frame.RunID != run.ID || frame.AttemptID == "" || frame.Keys == nil {
				t.Fatalf("invalid live read frame: %s", data)
			}
			if attempt != "" && attempt != frame.AttemptID {
				t.Fatalf("attempt changed without a restart: %q -> %q", attempt, frame.AttemptID)
			}
			attempt = frame.AttemptID
			keys = append(keys, frame.Keys...)
		case "draft", "delta":
			var frame struct{ Text string }
			if err := json.Unmarshal([]byte(data), &frame); err != nil {
				t.Fatal(err)
			}
			text.WriteString(frame.Text)
		case "done", "error":
			t.Fatalf("terminal event before citation click: %s %s", event, data)
		}
		if strings.Contains(text.String(), citation) {
			break
		}
	}
	// Each supplied passage has a numbered and stable ID.
	if !strings.Contains(text.String(), citation) || len(keys) != 2*len(a.corpus.Passages) || !slices.Contains(keys, read.SourceID) || !slices.Contains(keys, read.BlockID) {
		t.Fatalf("citation arrived without its exact read proof: keys=%v text=%q err=%v", keys, text.String(), scanner.Err())
	}
	lookup := path + "/read-sources/" + attempt + "/"
	assertCitation := func(key, sourceID string) {
		t.Helper()
		out := request(t, s, http.MethodGet, lookup+key, nil)
		var source struct {
			SourceID, BlockID, Text, Kind, CorpusRevision, ContentHash string
			Location                                                   json.RawMessage
		}
		if out.Code != http.StatusOK || json.Unmarshal(out.Body.Bytes(), &source) != nil || source.SourceID != sourceID || source.BlockID != read.BlockID || source.Text != read.Text || source.Kind != "section" || source.CorpusRevision != read.Revision || source.ContentHash != read.Hash || !bytes.Equal(source.Location, read.Location) {
			t.Fatalf("lookup did not resolve to the native PDF passage: %d %s", out.Code, out.Body.String())
		}
	}
	assertCitation(read.SourceID, read.SourceID)
	assertCitation(read.BlockID, "")
	for _, stale := range []string{
		lookup + "S999999",
		path + "/read-sources/previous-attempt/" + read.SourceID,
		strings.Replace(lookup, run.ID, "wrong-run", 1) + read.SourceID,
		strings.Replace(lookup, session.ID, other.ID, 1) + read.SourceID,
		strings.Replace(lookup, "/documents/doc/", "/documents/other/", 1) + read.SourceID,
	} {
		if out := request(t, s, http.MethodGet, stale, nil); out.Code != http.StatusNotFound {
			t.Fatalf("accepted unknown source %s: %d %s", stale, out.Code, out.Body.String())
		}
	}
	if history, err := s.Store.chatHistory("doc", session.ID); err != nil || len(history) != 1 {
		t.Fatalf("answer persisted before provider completion: %v %v", history, err)
	}

	release()
	var completed bool
	for scanner.Scan() {
		switch scanner.Text() {
		case "event: done":
			completed = true
		case "event: error":
			t.Fatal("run emitted an error after the citation")
		}
	}
	if !completed || scanner.Err() != nil {
		t.Fatalf("run did not complete: %v", scanner.Err())
	}
	assertCitation(read.SourceID, read.SourceID)
	replay := request(t, s, http.MethodGet, path+"/events", nil)
	if replay.Code != http.StatusOK || !strings.Contains(replay.Body.String(), `"attemptId":"`+attempt+`"`) || !strings.Contains(replay.Body.String(), "event: done") {
		t.Fatalf("replay lost the settled attempt: %d %s", replay.Code, replay.Body.String())
	}

	if _, err := s.Store.DB.Exec("UPDATE document_corpora SET revision='stale' WHERE document_id='doc'"); err != nil {
		t.Fatal(err)
	}
	if out := request(t, s, http.MethodGet, lookup+read.SourceID, nil); out.Code != http.StatusConflict {
		t.Fatalf("changed revision accepted: %d %s", out.Code, out.Body.String())
	}
	if _, err := s.Store.DB.Exec("UPDATE document_corpora SET revision=? WHERE document_id='doc'", read.Revision); err != nil {
		t.Fatal(err)
	}
	doc, err := s.Store.Document("doc")
	if err != nil {
		t.Fatal(err)
	}
	file := s.Store.File(doc)
	info, err := os.Stat(file)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(file, info.ModTime(), info.ModTime().Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	if out := request(t, s, http.MethodGet, lookup+read.SourceID, nil); out.Code != http.StatusConflict {
		t.Fatalf("changed file fingerprint accepted: %d %s", out.Code, out.Body.String())
	}
}

func TestSessionReadSourcesSupersededAttempt(t *testing.T) {
	s, a := prepareConversationFixture(t)
	session := createSessionTest(t, s)
	run := &chatRun{ctx: t.Context(), changed: make(chan struct{}), record: chatRunRecord{ChatRun: ChatRun{ID: id(), SessionID: session.ID, DocumentID: "doc", Status: "running"}}}
	if _, err := s.Store.DB.Exec("INSERT INTO chat_runs(id,session_id,body) VALUES(?,?,?)", run.record.ID, session.ID, jsonText(run.record)); err != nil {
		t.Fatal(err)
	}
	s.chat.chatRuns = map[string]*chatRun{session.ID: run}
	t.Cleanup(func() { s.chat.chatRuns = nil })
	a.run = run
	passage := a.passageEvidence(0)
	lookup := func(attempt string, want int) {
		t.Helper()
		path := "/api/documents/doc/chat-sessions/" + session.ID + "/runs/" + run.record.ID + "/read-sources/" + attempt + "/" + passage.SourceID
		if out := request(t, s, http.MethodGet, path, nil); out.Code != want {
			t.Fatalf("attempt %s: want %d, got %d %s", attempt, want, out.Code, out.Body.String())
		}
	}
	read := func(provider string) string {
		t.Helper()
		a.resetAttempt(provider)
		args := json.RawMessage(jsonText(map[string]string{"blockId": passage.BlockID}))
		if _, err := a.call(t.Context(), "read_passage", args); err != nil {
			t.Fatal(err)
		}
		return a.ID
	}
	first := read("api")
	lookup(first, http.StatusOK)
	if err := run.send("fallback", map[string]string{"message": "switched providers"}); err != nil {
		t.Fatal(err)
	}
	lookup(first, http.StatusNotFound)
	second := read("text-api")
	lookup(second, http.StatusOK)
	lookup(first, http.StatusNotFound)
	if err := run.send("error", map[string]string{"error": "cancelled"}); err != nil {
		t.Fatal(err)
	}
	lookup(second, http.StatusNotFound)
}
