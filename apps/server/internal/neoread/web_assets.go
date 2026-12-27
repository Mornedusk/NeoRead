package neoread

import (
	"net/http"
	"path/filepath"
	"strings"
)

// webAssets serves the built renderer. Chromium only runs an ES module or a
// module worker when the response carries a JavaScript MIME type, and host MIME
// databases map ".mjs" to "text/plain" often enough that Go special-cases ".js"
// alone (golang/go#32350), so the types the bundle depends on are pinned here
// instead of being looked up.
func webAssets(root string) http.Handler {
	files := http.FileServer(http.Dir(root))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if contentType := webContentType(r.URL.Path); contentType != "" {
			w.Header().Set("Content-Type", contentType)
		}
		files.ServeHTTP(w, r)
	})
}
func webContentType(name string) string {
	switch strings.ToLower(filepath.Ext(name)) {
	case ".css":
		return "text/css; charset=utf-8"
	case ".html":
		return "text/html; charset=utf-8"
	case ".js", ".mjs":
		return "text/javascript; charset=utf-8"
	case ".wasm":
		return "application/wasm"
	}
	return ""
}
