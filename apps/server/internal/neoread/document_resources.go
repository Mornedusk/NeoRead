package neoread

import (
	"crypto/subtle"
	"net/http"
	"strings"
)

func (s *libraryService) resource(w http.ResponseWriter, r *http.Request) {
	if subtle.ConstantTimeCompare([]byte(r.PathValue("cap")), []byte(s.Token)) != 1 {
		fail(w, 403, "invalid capability")
		return
	}
	d, err := s.Store.Document(r.PathValue("id"))
	if err != nil {
		fail(w, 404, "文档不存在")
		return
	}
	name := r.PathValue("resource")
	if name == coverResource {
		s.documentCover(w, r, d)
		return
	}
	if strings.HasPrefix(name, "assets/") && strings.HasSuffix(name, ".png") {
		blockID := strings.TrimSuffix(strings.TrimPrefix(name, "assets/"), ".png")
		s.blockImage(w, r, d.ID, blockID)
		return
	}
	if name != "original.pdf" {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "application/pdf")
	http.ServeFile(w, r, s.Store.File(d))
}
