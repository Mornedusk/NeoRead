package neoread

import (
	"context"
	"net/http"
	"time"

	"neoread.local/server/internal/harness"
)

func validAgent(id string) bool { return harness.Default.Get(id) != nil }

func (s *chatService) providers(w http.ResponseWriter, r *http.Request) {
	type provider struct {
		ID   string `json:"id"`
		Name string `json:"name"`
		harness.Status
	}
	var out []provider
	for _, h := range harness.Default.All() {
		out = append(out, provider{h.ID(), h.Name(), h.Detect(r.Context())})
	}
	respond(w, 200, out)
}
func (s *chatService) agentModels(w http.ResponseWriter, r *http.Request) {
	list := harness.Default.All()
	if p := r.URL.Query().Get("provider"); p != "" {
		h := harness.Default.Get(p)
		if h == nil {
			fail(w, 400, "未知助手")
			return
		}
		list = []harness.Adapter{h}
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	out := []harness.Model{}
	for _, h := range list {
		models, err := h.Models(ctx)
		if err != nil {
			fail(w, 502, h.Name()+" 无法获取模型列表")
			return
		}
		for _, m := range models {
			m.Provider = h.ID()
			out = append(out, m)
		}
	}
	respond(w, 200, out)
}
func (s *chatService) testConnection(w http.ResponseWriter, r *http.Request) {
	p := r.PathValue("provider")
	if !validAgent(p) {
		fail(w, 400, "未知助手")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 90*time.Second)
	defer cancel()
	c := s.aiConfig()
	task := taskChat
	if p == c.TranslationProvider && p != c.Primary {
		task = taskTranslation
	} else {
		c.Primary = p
	}
	result, err := s.taskGenerationService(c, task).Generate(ctx, AIInput{Prompt: "Reply with OK only"}, false, nil)
	if err != nil {
		fail(w, 502, err.Error())
		return
	}
	s.queue.wakeProcessing()
	respond(w, 200, map[string]string{"text": result.Text})
}
