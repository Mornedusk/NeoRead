package neoread

import (
	"context"
	"net/http"
	"sync"
)

type chatService struct {
	*documentAccess
	library          *libraryService
	queue            *processingQueue
	documentCorpus   func(context.Context, string, func() error) (*documentCorpus, error)
	chatReservations map[string]bool
	chatMu           sync.Mutex
	chatRuns         map[string]*chatRun
	aiMu             sync.Mutex
	modelCache       map[modelBinding]*modelListing // protected by configMu
}

func (s *chatService) registerRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/skills", s.listSkills)
	mux.HandleFunc("POST /api/skills", s.saveSkill)
	mux.HandleFunc("POST /api/skills/draft", s.draftSkill)
	mux.HandleFunc("GET /api/documents/{id}/messages", s.messages)
	mux.HandleFunc("GET /api/documents/{id}/messages/{message}/sources/{source}", s.validateChatEvidence)
	mux.HandleFunc("POST /api/documents/{id}/chat", s.chat)
	mux.HandleFunc("GET /api/chat-workspaces", s.listChatWorkspaces)
	mux.HandleFunc("POST /api/chat-workspaces/choose-directory", s.chooseChatWorkspaceDirectory)
	mux.HandleFunc("GET /api/documents/{id}/chat-sessions", s.listChatSessions)
	mux.HandleFunc("POST /api/documents/{id}/chat-sessions", s.createChatSession)
	mux.HandleFunc("PATCH /api/documents/{id}/chat-sessions/{session}", s.updateChatSession)
	mux.HandleFunc("DELETE /api/documents/{id}/chat-sessions/{session}", s.deleteChatSession)
	mux.HandleFunc("GET /api/documents/{id}/chat-sessions/{session}/messages", s.sessionMessages)
	mux.HandleFunc("POST /api/documents/{id}/chat-sessions/{session}/chat", s.chat)
	mux.HandleFunc("GET /api/documents/{id}/chat-sessions/{session}/runs/{run}/events", s.sessionRunEvents)
	mux.HandleFunc("GET /api/documents/{id}/chat-sessions/{session}/runs/{run}/read-sources/{attempt}/{source}", s.sessionRunReadSource)
	mux.HandleFunc("POST /api/documents/{id}/chat-sessions/{session}/runs/{run}/cancel", s.cancelSessionRun)
	mux.HandleFunc("GET /api/providers", s.providers)
	mux.HandleFunc("GET /api/providers/candidates", s.providerCandidates)
	mux.HandleFunc("POST /api/providers/scan", s.scanProviders)
	mux.HandleFunc("POST /api/providers", s.saveProvider)
	mux.HandleFunc("PATCH /api/providers/{id}", s.saveProvider)
	mux.HandleFunc("DELETE /api/providers/{id}", s.deleteProvider)
	mux.HandleFunc("GET /api/documents/{id}/chat-usage", s.chatUsage)
	mux.HandleFunc("GET /api/ai/config", s.getAIConfig)
	mux.HandleFunc("GET /api/ai/models", s.agentModels)
	mux.HandleFunc("PUT /api/ai/config", s.putAIConfig)
	mux.HandleFunc("POST /api/ai/test/{provider}", s.testConnection)
}
