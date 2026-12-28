package neoread

import "net/http"

func (s *translationService) reparseDocument(w http.ResponseWriter, r *http.Request) {
	p, err := s.submitRestart(r.PathValue("id"), false)
	if err != nil {
		respondProcessing(w, p, err)
		return
	}
	respond(w, http.StatusAccepted, p)
}
