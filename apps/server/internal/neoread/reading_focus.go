package neoread

import (
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

type readingFocus struct {
	DocumentID string `json:"documentId"`
	Page       int    `json:"page"`
	SessionID  string `json:"sessionId"`
	Seq        int64  `json:"seq"`
	expires    time.Time
}

type focusState struct {
	current  atomic.Pointer[readingFocus]
	mu       sync.Mutex
	sessions map[string]readingFocus
}

func (f *focusState) load() readingFocus {
	if p := f.current.Load(); p != nil && time.Now().Before(p.expires) {
		return *p
	}
	return readingFocus{}
}

func (f *focusState) update(next readingFocus) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	now := time.Now()
	if f.sessions == nil {
		f.sessions = make(map[string]readingFocus)
	}
	for key, old := range f.sessions {
		if !now.Before(old.expires) {
			delete(f.sessions, key)
		}
	}
	old, known := f.sessions[next.SessionID]
	if known && (next.Seq <= old.Seq || old.DocumentID == "") {
		return false
	}
	next.expires = now.Add(time.Minute)
	f.sessions[next.SessionID] = next
	active := f.current.Load()
	if active != nil && active.SessionID != next.SessionID && next.DocumentID == "" {
		return false
	}
	if active != nil && active.SessionID != next.SessionID {
		// Retire the previous session so delayed page changes cannot steal focus.
		f.sessions[active.SessionID] = readingFocus{expires: next.expires}
	}
	f.current.Store(&next)
	return active == nil || !now.Before(active.expires) || active.DocumentID != next.DocumentID || active.Page != next.Page
}

func signalWork(ch chan struct{}) {
	select {
	case ch <- struct{}{}:
	default:
	}
}

func (s *processingService) setReadingFocus(w http.ResponseWriter, r *http.Request) {
	var next readingFocus
	if !decode(w, r, &next) {
		return
	}
	if strings.TrimSpace(next.SessionID) == "" || len(next.SessionID) > 128 || next.Seq < 1 || len(next.DocumentID) > 256 || next.Page < 0 || next.Page > 1<<31 || (next.DocumentID == "") != (next.Page == 0) {
		fail(w, 400, "阅读焦点无效")
		return
	}
	if s.focus.update(next) {
		signalWork(s.conversionWake)
		signalWork(s.layoutWake)
	}
	w.WriteHeader(http.StatusNoContent)
}

func (f readingFocus) window() [5]int {
	return [5]int{f.Page, f.Page - 1, f.Page + 1, f.Page - 2, f.Page + 2}
}
