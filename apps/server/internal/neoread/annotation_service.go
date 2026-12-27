package neoread

import (
	"net/http"
	"sync"
)

type annotationService struct {
	*documentAccess
	feed                  *translationFeed
	annotationMu          sync.Mutex
	annotationRevisions   map[string]string
	annotationSubscribers map[string]map[chan struct{}]struct{}
	annotationHistory     []annotationChange
	annotationCheckLocks  sync.Map
}

func (s *annotationService) registerRoutes(mux *http.ServeMux) {
	mux.HandleFunc("POST /api/documents/{id}/annotations/undo", s.undoAnnotation)
	mux.HandleFunc("GET /api/documents/{id}/annotations", s.annotations)
	mux.HandleFunc("GET /api/documents/{id}/annotations/stream", s.streamAnnotationChanges)
	mux.HandleFunc("POST /api/documents/{id}/annotations/recover", s.recoverAnnotations)
	mux.HandleFunc("POST /api/annotations/migrate-legacy", s.migrateLegacyAnnotations)
	mux.HandleFunc("POST /api/documents/{id}/annotations", s.recordAnnotation(s.saveAnnotation))
	mux.HandleFunc("PATCH /api/documents/{id}/annotations/{annotation}", s.recordAnnotation(s.updateAnnotationNote))
	mux.HandleFunc("DELETE /api/documents/{id}/annotations/{annotation}", s.recordAnnotation(func(w http.ResponseWriter, r *http.Request) {
		_, err := s.Store.DB.Exec("DELETE FROM annotations WHERE id=? AND document_id=?", r.PathValue("annotation"), r.PathValue("id"))
		if err != nil {
			fail(w, 500, "删除失败")
			return
		}
		w.WriteHeader(204)
	}))
}

// A completed translation may rewrite annotation anchors. Serialize those
// writes with undo and recovery, taking the annotation lock before the feed.
func (s *annotationService) withReconciliation(save func() error) error {
	s.annotationMu.Lock()
	defer s.annotationMu.Unlock()
	return save()
}
