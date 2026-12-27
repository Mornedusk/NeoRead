package neoread

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"neoread.local/server/internal/harness"
)

type adapterFunc func(context.Context, harness.Request, func(harness.Event) error) (harness.Result, error)

func (f adapterFunc) Stream(c context.Context, r harness.Request, e func(harness.Event) error) (harness.Result, error) {
	return f(c, r, e)
}
func TestGenerationAttemptBoundaries(t *testing.T) {
	for _, tc := range []struct {
		name      string
		returned  string
		reason    string
		wantError bool
	}{
		{"match", "a", "stop", false}, {"rewrite", "b", "stop", true}, {"no-terminal", "a", "", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var late func(harness.Event) error
			var text string
			a := adapterFunc(func(ctx context.Context, req harness.Request, emit func(harness.Event) error) (harness.Result, error) {
				late = emit
				_ = emit(harness.Event{Text: "a"})
				return harness.Result{Text: tc.returned, FinishReason: tc.reason}, nil
			})
			_, err := runAttempt(t.Context(), a, harness.Request{}, func(e harness.Event) error { text += e.Text; return nil })
			if (err != nil) != tc.wantError {
				t.Fatal(err)
			}
			if late(harness.Event{Text: "late"}) == nil || text != "a" {
				t.Fatal("late event escaped")
			}
		})
	}
	t.Run("consumer-error", func(t *testing.T) {
		failure := errors.New("write failed")
		calls := 0
		a := adapterFunc(func(ctx context.Context, req harness.Request, emit func(harness.Event) error) (harness.Result, error) {
			_ = emit(harness.Event{Text: "a"})
			_ = emit(harness.Event{Text: "late"})
			if ctx.Err() == nil {
				t.Error("not canceled")
			}
			return harness.Result{Text: "alate", FinishReason: "stop"}, nil
		})
		_, err := runAttempt(t.Context(), a, harness.Request{}, func(e harness.Event) error { calls++; return failure })
		if !errors.Is(err, failure) || calls != 1 {
			t.Fatal(calls, err)
		}
	})
}
func TestChatSaveFailureAndWriteFailure(t *testing.T) {
	for _, mode := range []string{"save", "write", "flush"} {
		t.Run(mode, func(t *testing.T) {
			s, _ := imageFixture(t)
			fixtureHarness(t, s, "claude", "")
			if mode == "save" {
				// SQLite trigger fails only assistant insertion; user record stays intact.
				_, err := s.Store.DB.Exec(`CREATE TRIGGER reject_assistant BEFORE INSERT ON messages WHEN json_extract(NEW.body,'$.role')='assistant' BEGIN SELECT RAISE(FAIL,'test'); END`)
				if err != nil {
					t.Fatal(err)
				}
				res := request(t, s, "POST", "/api/documents/doc/chat", strings.NewReader(`{"provider":"claude","prompt":"test","context":""}`))
				if strings.Count(res.Body.String(), "event: error") != 1 || strings.Contains(res.Body.String(), "event: done") {
					t.Fatal(res.Body.String())
				}
				var count int
				if err := s.Store.DB.QueryRow("SELECT count(*) FROM messages").Scan(&count); err != nil || count != 1 {
					t.Fatal(count, err)
				}
			} else {
				ctx, cancel := context.WithCancel(t.Context())
				defer cancel()
				recorder := httptest.NewRecorder()
				out := &chatStreamWriter{w: &brokenWriter{ResponseRecorder: recorder, flush: mode == "flush"}, cancel: cancel}
				if out.send("delta", map[string]string{"text": "test"}) == nil || ctx.Err() == nil {
					t.Fatal("write failure did not cancel")
				}
				if out.send("done", map[string]bool{"ok": true}) == nil {
					t.Fatal("terminal gate open")
				}
			}
		})
	}
}

type brokenWriter struct {
	*httptest.ResponseRecorder
	flush bool
}

func (w *brokenWriter) Write(b []byte) (int, error) {
	if !w.flush {
		return 0, errors.New("broken pipe")
	}
	return w.ResponseRecorder.Write(b)
}
func (w *brokenWriter) FlushError() error { return errors.New("flush failed") }

var _ http.ResponseWriter = (*brokenWriter)(nil)

func TestHTTPDisconnectCancelsGeneration(t *testing.T) {
	for _, provider := range []string{"codex", "claude", "dsh"} {
		t.Run(provider, func(t *testing.T) {
			s, _ := imageFixture(t)
			fixtureHarness(t, s, provider, "cancel")
			server := httptest.NewServer(s.Handler())
			defer server.Close()
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			req, _ := http.NewRequestWithContext(ctx, "POST", server.URL+"/api/documents/doc/chat", strings.NewReader(fmt.Sprintf(`{"provider":%q,"prompt":"test","context":""}`, provider)))
			req.Header.Set("Authorization", "Bearer test-secret")
			res, err := server.Client().Do(req)
			if err != nil {
				t.Fatal(err)
			}
			scan := bufio.NewScanner(res.Body)
			saw := false
			for scan.Scan() {
				if scan.Text() == "event: delta" {
					saw = true
					break
				}
			}
			_ = res.Body.Close()
			cancel()
			if !saw {
				t.Fatal("no first delta")
			}
			deadline := time.Now().Add(2 * time.Second)
			for !s.chat.aiMu.TryLock() {
				if time.Now().After(deadline) {
					t.Fatal("interactive lock leaked")
				}
				time.Sleep(10 * time.Millisecond)
			}
			s.chat.aiMu.Unlock()
			var count int
			if err := s.Store.DB.QueryRow("SELECT count(*) FROM messages").Scan(&count); err != nil || count != 1 {
				t.Fatal("partial answer saved", count, err)
			}
		})
	}
}

type lostDoneWriter struct{ *httptest.ResponseRecorder }

func (w lostDoneWriter) Write(b []byte) (int, error) {
	if strings.HasPrefix(string(b), "event: done") {
		return 0, errors.New("disconnected after save")
	}
	return w.ResponseRecorder.Write(b)
}
func TestDoneLossDoesNotRollbackSavedAnswer(t *testing.T) {
	s, _ := imageFixture(t)
	fixtureHarness(t, s, "claude", "")
	req := httptest.NewRequest("POST", "http://127.0.0.1:17840/api/documents/doc/chat", strings.NewReader(`{"provider":"claude","prompt":"test","context":""}`))
	req.Header.Set("Authorization", "Bearer test-secret")
	w := lostDoneWriter{httptest.NewRecorder()}
	s.Handler().ServeHTTP(w, req)
	if strings.Contains(w.Body.String(), "event: done") || strings.Contains(w.Body.String(), "event: error") {
		t.Fatal(w.Body.String())
	}
	var count int
	if err := s.Store.DB.QueryRow("SELECT count(*) FROM messages").Scan(&count); err != nil || count != 2 {
		t.Fatal("saved answer lost", count, err)
	}
}
func TestChatRequiredFields(t *testing.T) {
	s, _ := imageFixture(t)
	for _, body := range []string{`{"prompt":"test","context":""}`, `{"provider":"codex","prompt":"test"}`, `{"provider":"codex","prompt":"test","context":null}`} {
		res := request(t, s, "POST", "/api/documents/doc/chat", strings.NewReader(body))
		if res.Code != 400 {
			t.Fatal(res.Code, res.Body.String())
		}
	}
}

func TestChatGenerationDeadlineAppliesToAllProviders(t *testing.T) {
	for _, provider := range []string{"agy", "codex", "claude", "dsh"} {
		t.Run(provider, func(t *testing.T) {
			adapter := adapterFunc(func(ctx context.Context, _ harness.Request, emit func(harness.Event) error) (harness.Result, error) {
				deadline, ok := ctx.Deadline()
				if !ok || time.Until(deadline) < 59*time.Minute || time.Until(deadline) > time.Hour {
					t.Errorf("unexpected chat deadline %v", deadline)
				}
				if err := emit(harness.Event{Text: "complete"}); err != nil {
					return harness.Result{}, err
				}
				return harness.Result{Text: "complete", FinishReason: "stop"}, nil
			})
			service := &GenerationService{primary: provider, harness: adapter}
			_, err := service.Generate(context.Background(), AIInput{Chat: &chatInput{}}, true, nil)
			if err != nil {
				t.Fatal(err)
			}
		})
	}
}
