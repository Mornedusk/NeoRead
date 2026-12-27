package neoread

import (
	"net/http"
)

type modelService struct {
	*modelResolver
	weightsChanged func(key, path string)
	downloads      modelDownloads
}

func (s *modelService) registerRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/local-models", s.getLocalModels)
	mux.HandleFunc("PUT /api/local-models", s.updateLocalModels)
	mux.HandleFunc("POST /api/local-models/{id}/download", s.downloadLocalModel)
	mux.HandleFunc("DELETE /api/local-models/{id}/download", s.downloadLocalModel)
}
