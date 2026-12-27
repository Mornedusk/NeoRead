package neoread

import "net/http"

func (s *translationService) reparseDocument(w http.ResponseWriter, r *http.Request) {
	s.requestReparseAndTranslation(w, r, false)
}
