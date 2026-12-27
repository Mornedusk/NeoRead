package neoread

import (
	"log/slog"
	"net/http"
	"sync"
	"sync/atomic"
	"time"

	"golang.org/x/sync/singleflight"

	"neoread.local/server/internal/scholar"
)

type libraryService struct {
	*documentAccess
	queue               *processingQueue
	paperRefresh        paperRefreshState
	paperTitleBackfill  atomic.Bool
	scholarMu           sync.Mutex
	scholar             *scholar.Client
	journalRankMu       sync.Mutex
	journalRankLast     time.Time
	journalRankRequests singleflight.Group
	importMu            sync.Mutex
}

func (s *libraryService) registerRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/diagnostics/paper-refresh", s.paperRefreshStatus)
	mux.HandleFunc("POST /api/diagnostics/paper-refresh", s.startPaperRefresh)
	mux.HandleFunc("GET /api/documents", func(w http.ResponseWriter, r *http.Request) {
		v, e := s.Store.Documents()
		if e != nil {
			s.diagnosticEvent(slog.LevelError, "database.read_failed", "requestId", requestID(r.Context()), "cause", e.Error())
			fail(w, 500, "无法读取文献库")
			return
		}
		respond(w, 200, v)
	})
	mux.HandleFunc("GET /api/journal-ranks/config", s.getJournalRankConfig)
	mux.HandleFunc("PUT /api/journal-ranks/config", s.putJournalRankConfig)
	mux.HandleFunc("GET /api/documents/{id}/journal-rank", s.documentJournalRank)
	mux.HandleFunc("POST /api/documents", s.importDocument)
	mux.HandleFunc("POST /api/documents/resolve", s.resolveDocument)
	mux.HandleFunc("GET /api/documents/{id}/navigation", s.documentNavigation)
	mux.HandleFunc("PUT /api/documents/{id}/navigation", s.saveDocumentNavigation)
	mux.HandleFunc("GET /api/documents/{id}/note", s.documentNote)
	mux.HandleFunc("GET /api/documents/{id}/attachments", s.listPaperAttachments)
	mux.HandleFunc("POST /api/documents/{id}/attachments", s.addPaperAttachment)
	mux.HandleFunc("PATCH /api/documents/{id}/attachments/{attachment}", s.updatePaperAttachment)
	mux.HandleFunc("DELETE /api/documents/{id}/attachments/{attachment}", s.deletePaperAttachment)
	mux.HandleFunc("GET /api/documents/{id}/attachments/{attachment}/file", s.downloadPaperAttachment)
	mux.HandleFunc("PUT /api/documents/{id}/note", s.saveDocumentNote)
	mux.HandleFunc("POST /api/documents/{id}/note-images", s.uploadNoteImage)
	mux.HandleFunc("GET /api/note-images/{name}", s.downloadNoteImage)
	mux.HandleFunc("POST /api/documents/{id}/metadata/lookup", s.lookupMetadata)
	mux.HandleFunc("POST /api/library/title-translations", s.backfillPaperTitles)
	mux.HandleFunc("GET /api/documents/{id}/language", s.documentLanguage)
	mux.HandleFunc("PATCH /api/documents/{id}", s.updateDocument)
	mux.HandleFunc("PUT /api/documents/{id}/cover", s.saveDocumentCover)
	mux.HandleFunc("DELETE /api/documents/{id}", s.deleteDocument)
	mux.HandleFunc("POST /api/documents/{id}/trash", s.trashDocument)
	mux.HandleFunc("POST /api/documents/{id}/merge", s.mergeDocuments)
	mux.HandleFunc("PUT /api/documents/{id}/related/{other}", s.relateDocuments)
	mux.HandleFunc("DELETE /api/documents/{id}/related/{other}", s.unrelateDocuments)
	mux.HandleFunc("POST /api/documents/{id}/restore", s.restoreDocument)
	mux.HandleFunc("GET /api/trash", s.trashList)
	mux.HandleFunc("DELETE /api/trash", s.emptyTrash)
	mux.HandleFunc("POST /api/documents/{id}/classification", s.retryClassification)
	mux.HandleFunc("GET /api/documents/{id}/text", s.documentText)
	mux.HandleFunc("POST /api/documents/{id}/library-passage", s.resolveLibraryPassage)
	mux.HandleFunc("GET /api/search", s.librarySearch)
	mux.HandleFunc("POST /api/library/tags", s.changeLibraryLabels("tags"))
	mux.HandleFunc("POST /api/library/folders", s.changeLibraryLabels("folders"))
	mux.HandleFunc("GET /api/preferences/{key}", s.preferences)
	mux.HandleFunc("PUT /api/preferences/{key}", s.savePreferences)

	mux.HandleFunc("GET /pub/{cap}/{id}/{resource...}", s.resource)
}
