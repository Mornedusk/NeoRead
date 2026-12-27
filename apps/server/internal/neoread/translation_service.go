package neoread

import (
	"net/http"
)

type translationService struct {
	*documentAccess
	queue      *processingQueue
	feed       *translationFeed
	annotation *annotationService
	library    *libraryService
}

func (s *translationService) registerRoutes(mux *http.ServeMux) {
	mux.HandleFunc("POST /api/documents/{id}/reparse", s.reparseDocument)
	mux.HandleFunc("POST /api/translate-selection", s.translateSelection)
	mux.HandleFunc("POST /api/documents/{id}/translations/range", s.requestTranslationRange)
	mux.HandleFunc("POST /api/documents/{id}/translations/page-range-status", s.translationChapterState)
	mux.HandleFunc("GET /api/documents/{id}/translations", s.documentTranslations)
	mux.HandleFunc("GET /api/documents/{id}/translations/export", s.exportTranslation)
	mux.HandleFunc("POST /api/documents/{id}/translations/export", s.exportTranslation)
	mux.HandleFunc("GET /api/documents/{id}/translations/stream", s.streamTranslations)
	mux.HandleFunc("POST /api/documents/{id}/translations", s.requestTranslation)
}
