package neoread

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"sync/atomic"
	"time"
	"unicode/utf8"
)

type focusLease struct {
	SessionID  string `json:"sessionId"`
	Generation int64  `json:"generation"`
	Seq        int64  `json:"seq"`
}

type readingFocus struct {
	focusLease
	DocumentID string `json:"documentId"`
	Page       int    `json:"page"`
	expires    time.Time
}

// One immutable high-water mark outlives the lease. A release retires its
// generation even when it arrives before the corresponding activation.
type focusState struct{ current atomic.Pointer[readingFocus] }

func (f *focusState) load() readingFocus {
	if p := f.current.Load(); p != nil && p.DocumentID != "" && time.Now().Before(p.expires) {
		return *p
	}
	return readingFocus{}
}

func (f *focusState) update(next readingFocus) bool {
	now := time.Now()
	next.expires = now.Add(time.Minute)
	for {
		old := f.current.Load()
		if old != nil {
			if next.Generation < old.Generation {
				return false
			}
			if next.Generation == old.Generation && (old.DocumentID == "" || next.SessionID != old.SessionID || next.Seq <= old.Seq || next.DocumentID != "" && next.DocumentID != old.DocumentID) {
				return false
			}
		}
		if f.current.CompareAndSwap(old, &next) {
			return old == nil || !now.Before(old.expires) || old.DocumentID != next.DocumentID || old.Page != next.Page
		}
	}
}

func signalWork(ch chan struct{}) {
	select {
	case ch <- struct{}{}:
	default:
	}
}

// JSON field names are case sensitive. Consume each required field once,
// rejecting aliases, duplicates, missing fields and trailing JSON values.
func (next *readingFocus) decode(body io.Reader, activate bool) bool {
	fields := map[string]any{"sessionId": &next.SessionID, "generation": &next.Generation, "seq": &next.Seq}
	if activate {
		fields["documentId"] = &next.DocumentID
		fields["page"] = &next.Page
	}
	d := json.NewDecoder(body)
	if token, err := d.Token(); err != nil || token != json.Delim('{') {
		return false
	}
	for d.More() {
		token, err := d.Token()
		key, ok := token.(string)
		if err != nil || !ok || fields[key] == nil || d.Decode(fields[key]) != nil {
			return false
		}
		delete(fields, key)
	}
	if token, err := d.Token(); err != nil || token != json.Delim('}') || len(fields) != 0 || d.Decode(new(any)) != io.EOF {
		return false
	}
	const maxSafeInteger = 1<<53 - 1
	if strings.TrimSpace(next.SessionID) == "" || utf8.RuneCountInString(next.SessionID) > 128 ||
		next.Generation < 1 || next.Generation > maxSafeInteger || next.Seq < 1 || next.Seq > maxSafeInteger {
		return false
	}
	return !activate || strings.TrimSpace(next.DocumentID) != "" && utf8.RuneCountInString(next.DocumentID) <= 256 && next.Page >= 1 && next.Page <= 1<<31-1
}

func (s *processingService) setReadingFocus(w http.ResponseWriter, r *http.Request) {
	var next readingFocus
	if !next.decode(http.MaxBytesReader(w, r.Body, 8192), r.Method == http.MethodPut) {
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
