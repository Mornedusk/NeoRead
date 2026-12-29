package neoread

import (
	"context"
	"net/http"
	"sync"
	"sync/atomic"
)

type cropRecognizer interface {
	RecognizeText(context.Context, []byte, func()) (string, error)
	RecognizeTable(context.Context, []byte, func()) (string, error)
	RecognizeFormula(context.Context, []byte, string, bool, func()) (string, error)
	Close()
	RefreshWeights(string)
}

type processingService struct {
	focus                      focusState
	counts                     sync.Map // document ID -> conversionTotals, serialized by processingLocks
	batchCancels               sync.Map // document ID -> map[claim token]context.CancelFunc, serialized by processingLocks
	conversionWake, layoutWake chan struct{}

	*documentAccess
	queue             *processingQueue
	translation       *translationService
	resolveLocalModel func(string) modelStatus
	processingReady   <-chan struct{}
	vision            cropRecognizer
	bookLayout        bookLayoutState
	layoutCPUOnly     atomic.Bool
	layoutWorkers     layoutWorkers
	corpusMu          sync.Mutex
}

func (s *processingService) registerRoutes(mux *http.ServeMux) {
	mux.HandleFunc("PUT /api/reading-focus", s.setReadingFocus)
	mux.HandleFunc("DELETE /api/reading-focus", s.setReadingFocus)
	mux.HandleFunc("GET /api/processing", s.processingList)
	mux.HandleFunc("POST /api/documents/{id}/processing", s.retryProcessing)
	mux.HandleFunc("GET /api/documents/{id}/assistance", s.getAssistance)
	mux.HandleFunc("POST /api/documents/{id}/assistance", s.setAssistance)
	mux.HandleFunc("GET /api/documents/{id}/blocks", s.documentBlocks)
	mux.HandleFunc("POST /api/documents/{id}/conversions", s.requestConversions)
	mux.HandleFunc("GET /api/documents/{id}/processing-usage", s.processingUsage)
}
