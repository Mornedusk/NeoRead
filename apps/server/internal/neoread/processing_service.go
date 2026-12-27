package neoread

import (
	"net/http"
	"sync"
	"sync/atomic"

	"neoread.local/server/internal/vision"
)

type processingService struct {
	*documentAccess
	queue             *processingQueue
	feed              *translationFeed
	translation       *translationService
	resolveLocalModel func(string) modelStatus
	processingReady   <-chan struct{}
	vision            *vision.Recognizer
	bookLayout        bookLayoutState
	layoutCPUOnly     atomic.Bool
	layoutWorkers     layoutWorkers
	corpusMu          sync.Mutex
}

func (s *processingService) registerRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/processing", s.processingList)
	mux.HandleFunc("POST /api/documents/{id}/processing", s.retryProcessing)
	mux.HandleFunc("GET /api/documents/{id}/assistance", s.getAssistance)
	mux.HandleFunc("POST /api/documents/{id}/assistance", s.setAssistance)
	mux.HandleFunc("GET /api/documents/{id}/blocks", s.documentBlocks)
	mux.HandleFunc("POST /api/documents/{id}/conversions", s.requestConversions)
	mux.HandleFunc("GET /api/documents/{id}/processing-usage", s.processingUsage)
}
