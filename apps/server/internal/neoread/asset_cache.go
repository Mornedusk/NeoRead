package neoread

import "net/http"

const immutableAsset = "private, max-age=31536000, immutable"

// ServeContent handles If-None-Match and If-Range against this strong tag.
func cacheAsset(w http.ResponseWriter, digest string, immutable bool) {
	w.Header().Set("ETag", `"`+digest+`"`)
	policy := "private, no-cache"
	if immutable {
		policy = immutableAsset
	}
	w.Header().Set("Cache-Control", policy)
}
