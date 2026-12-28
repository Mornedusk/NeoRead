package neoread

import (
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestFocusActivationWatermark(t *testing.T) {
	var f focusState
	a := readingFocus{focusLease: focusLease{"a", 1, 1}, DocumentID: "A", Page: 1}
	b := readingFocus{focusLease: focusLease{"b", 2, 4}, DocumentID: "B", Page: 250}
	f.update(b)
	f.update(a)
	f.update(readingFocus{focusLease: focusLease{"a", 1, 9}})
	if f.load().DocumentID != "B" {
		t.Fatal("delayed first activation displaced B")
	}
	expired := *f.current.Load()
	expired.expires = time.Now().Add(-time.Second)
	f.current.Store(&expired)
	b.Seq = 3
	f.update(b)
	if f.load().DocumentID != "" {
		t.Fatal("expired lease replayed")
	}
	b.Seq = 5
	f.update(b)
	if f.load().DocumentID != "B" {
		t.Fatal("renewal rejected")
	}
	f.update(readingFocus{focusLease: focusLease{"b", 2, 6}})
	b.Seq = 7
	f.update(b)
	if f.load().DocumentID != "" {
		t.Fatal("retired generation replayed")
	}
	a.Generation = 3
	f.update(a)
	if f.load().DocumentID != "A" {
		t.Fatal("reactivation rejected")
	}
	f.update(readingFocus{focusLease: focusLease{"c", 4, 2}})
	f.update(readingFocus{focusLease: focusLease{"c", 4, 1}, DocumentID: "C", Page: 2})
	if f.load().DocumentID != "" {
		t.Fatal("release arrived before activation")
	}
}

func TestFocusContract(t *testing.T) {
	s, _, _ := formulaFixture(t)
	h := s.Handler()
	request := func(method, body string, want int) {
		t.Helper()
		r := httptest.NewRequest(method, "http://127.0.0.1/api/reading-focus", strings.NewReader(body))
		r.Header.Set("Authorization", "Bearer "+s.Token)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != want {
			t.Fatalf("%s %s got %d", method, body, w.Code)
		}
	}
	lease := `"sessionId":"session","generation":1,"seq":2`
	active := `{"documentId":"doc","page":1,` + lease + "}"
	request("PUT", active, 204)
	for _, body := range []string{
		"", "null", "{}", active + "{}", "{" + lease + "}",
		`{"documentId":null,"page":1,` + lease + "}",
		`{"documentId":" ","page":1,` + lease + "}",
		`{"documentId":"doc","page":null,` + lease + "}",
		strings.Replace(active, `"page":1`, `"page":2147483648`, 1),
		strings.Replace(active, `"page":1`, `"page":0`, 1),
		strings.Replace(active, `"page":1`, `"Page":1`, 1),
		strings.Replace(active, `"page":1`, `"page":1,"page":2`, 1),
		strings.Replace(active, `"session"`, `"  "`, 1),
		strings.Replace(active, `"seq":2`, `"seq":null`, 1),
		strings.Replace(active, `"generation":1,`, "", 1),
		strings.Replace(active, "{", `{"unknown":false,`, 1),
	} {
		request("PUT", body, 400)
	}
	for _, body := range []string{"null", "{}", active, `{"sessionId":"s","seq":3}`, `{"sessionId":null,"seq":3,"generation":1}`} {
		request("DELETE", body, 400)
	}
	if s.processing.focus.load().DocumentID != "doc" {
		t.Fatal("invalid request cleared focus")
	}
	request("DELETE", `{"sessionId":"session","generation":1,"seq":3}`, 204)
	if s.processing.focus.load().DocumentID != "" {
		t.Fatal("release ignored")
	}
}
