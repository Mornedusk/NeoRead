package neoread

import (
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// Pause a real SSE handler either while flushing the snapshot (updates still
// buffered) or after receiving an update but before writing its frame.
type pausedTranslationWriter struct {
	*httptest.ResponseRecorder
	flushed, release, received chan struct{}
	pauseUpdate                bool
	frame                      int
}

func (w *pausedTranslationWriter) Flush() {
	w.ResponseRecorder.Flush()
	if w.frame == 1 {
		close(w.flushed)
		if !w.pauseUpdate {
			<-w.release
		}
	}
}
func (w *pausedTranslationWriter) SetWriteDeadline(deadline time.Time) error {
	if !deadline.IsZero() {
		w.frame++
	}
	if w.pauseUpdate && w.frame == 2 && !deadline.IsZero() {
		close(w.received)
		<-w.release
	}
	return nil
}
func TestStreamResetDropsOldGeneration(t *testing.T) {
	for _, phase := range []string{"buffered", "dequeued"} {
		t.Run(phase, func(t *testing.T) {
			s, _, m := translationFixture(t)
			w := &pausedTranslationWriter{ResponseRecorder: httptest.NewRecorder(), flushed: make(chan struct{}), release: make(chan struct{}), received: make(chan struct{}), pauseUpdate: phase == "dequeued"}
			r := httptest.NewRequest("GET", "/api/documents/doc/translations/stream", nil)
			r.SetPathValue("id", "doc")
			done := make(chan struct{})
			go func() { defer close(done); s.translation.streamTranslations(w, r) }()
			defer func() {
				select {
				case <-w.release:
				default:
					close(w.release)
				}
			}()
			wait := func(signal <-chan struct{}) {
				t.Helper()
				select {
				case <-signal:
				case <-time.After(3 * time.Second):
					t.Fatal("stream did not advance", phase)
				}
			}
			wait(w.flushed)
			for _, b := range m.Blocks {
				item := newTranslation(b)
				item.Status = "running"
				if err := s.translation.saveTranslation("doc", item); err != nil {
					t.Fatal(err)
				}
			}
			if w.pauseUpdate {
				wait(w.received)
			}
			feed := s.translation.feed
			feed.mu.Lock()
			buffered := 0
			for sub := range feed.subscribers["doc"] {
				buffered += len(sub.ch)
			}
			feed.mu.Unlock()
			if buffered == 0 {
				t.Error("expected a queued old-generation event")
			}
			feed.reset("doc")
			close(w.release)
			wait(done)
			body := w.Body.String()
			if !strings.HasPrefix(body, "event: snapshot\n") || strings.Contains(body, "event: translation\n") {
				t.Fatal("retired generation escaped", body)
			}
		})
	}
}
