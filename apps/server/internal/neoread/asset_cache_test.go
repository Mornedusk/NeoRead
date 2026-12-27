package neoread

import (
	"crypto/sha256"
	"fmt"
	"net/http/httptest"
	"testing"
)

func TestAssetCacheValidators(t *testing.T) {
	s, data := imageFixture(t)
	asset := "/pub/test-secret/doc/assets/p1-b1.png"
	note := noteImageURL(addTestNoteImage(t, s, "doc", data, "png"))
	for _, tc := range []struct{ path, policy string }{
		{asset + "?v=assets%2Fp1-b1.png", "private, max-age=31536000, immutable"},
		{note, "private, max-age=31536000, immutable"},
		{asset, "private, no-cache"},
		{asset + "?v=old", "private, no-cache"},
	} {
		w := request(t, s, "GET", tc.path, nil)
		want := fmt.Sprintf(`"%x"`, sha256.Sum256(data))
		if w.Code != 200 || w.Header().Get("ETag") != want || w.Header().Get("Cache-Control") != tc.policy {
			t.Fatalf("%s %d %v", tc.path, w.Code, w.Header())
		}
		r := httptest.NewRequest("GET", "http://127.0.0.1:17840"+tc.path, nil)
		r.Header.Set("Authorization", "Bearer test-secret")
		r.Header.Set("If-None-Match", want)
		w = httptest.NewRecorder()
		s.Handler().ServeHTTP(w, r)
		if w.Code != 304 || w.Body.Len() != 0 || w.Header().Get("ETag") != want || w.Header().Get("Cache-Control") != tc.policy {
			t.Fatalf("%s %d %v", tc.path, w.Code, w.Header())
		}
	}
}
