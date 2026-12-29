package neoread

import (
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// SetWriteDeadline is the frame boundary: encoding has finished but admission
// has not started. Flush runs within the admitted frame's critical section.
type pausedTranslationWriter struct {
	*httptest.ResponseRecorder
	flushed, release, formatted chan struct{}
	pauseFormatted              bool
	frame, writes, flushes      int
}

func (w *pausedTranslationWriter) Write(frame []byte) (int, error) {
	w.writes++
	return w.ResponseRecorder.Write(frame)
}
func (w *pausedTranslationWriter) Flush() {
	w.flushes++
	w.ResponseRecorder.Flush()
	if w.frame == 1 {
		close(w.flushed)
		if !w.pauseFormatted {
			<-w.release
		}
	}
}
func (w *pausedTranslationWriter) SetWriteDeadline(deadline time.Time) error {
	if deadline.IsZero() {
		return nil
	}
	w.frame++
	if w.pauseFormatted && w.frame == 2 {
		close(w.formatted)
		<-w.release
	}
	return nil
}
func TestTranslationStreamResetDropsOldGeneration(t *testing.T) {
	for _, phase := range []string{"buffered", "formatted"} {
		t.Run(phase, func(t *testing.T) {
			s, _, m := translationFixture(t)
			w := &pausedTranslationWriter{
				ResponseRecorder: httptest.NewRecorder(),
				flushed:          make(chan struct{}),
				release:          make(chan struct{}),
				formatted:        make(chan struct{}),
				pauseFormatted:   phase == "formatted",
			}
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
				if err := s.translation.saveTranslation("doc", item, layoutManifest{}); err != nil {
					t.Fatal(err)
				}
			}
			if w.pauseFormatted {
				wait(w.formatted)
			}
			feed := s.translation.feed
			feed.mu.Lock()
			var queue *translationQueue
			for sub := range feed.subscribers["doc"] {
				queue = sub.translationQueue
			}
			feed.mu.Unlock()
			if queue == nil || len(queue.ch) == 0 {
				t.Fatal("expected a queued old-generation event")
			}
			resetDone := make(chan struct{})
			go func() { feed.reset("doc"); close(resetDone) }()
			wait(queue.done)
			if w.pauseFormatted {
				// A fully formatted but unadmitted frame must not delay reset.
				wait(resetDone)
			} else {
				// The snapshot flush is still in flight. Reset must wait for this
				// writer without denying other subscribers access to the registry.
				if queue.writeMu.TryLock() {
					queue.writeMu.Unlock()
					t.Fatal("flush outside write lock")
				}
				select {
				case <-resetDone:
					t.Fatal("reset passed in-flight flush")
				default:
				}
				registered := make(chan struct{})
				go func() { _, stop := feed.register("other"); stop(); close(registered) }()
				wait(registered)
			}
			close(w.release)
			wait(resetDone)
			wait(done)
			if w.writes != 1 || w.flushes != 1 {
				t.Fatalf("got %d writes and %d flushes, want only snapshot", w.writes, w.flushes)
			}
			body := w.Body.String()
			if !strings.HasPrefix(body, "event: snapshot\n") || strings.Contains(body, "event: translation\n") {
				t.Fatal("retired generation escaped", body)
			}
		})
	}
}
