package neoread

import (
	"context"
	"errors"
	"log/slog"
	"maps"
	"net/http"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"neoread.local/server/internal/harness"
)

type providerView struct {
	harnessEntry
	harness.Status
	StatusCode string `json:"statusCode"`
}
type providerSnapshot struct {
	Revision  int64          `json:"revision"`
	Providers []providerView `json:"providers"`
	Config    AIConfig       `json:"config"`
	AddedIDs  []string       `json:"addedIds,omitempty"`
	Affected  []string       `json:"affectedTasks,omitempty"`
}

func (st catalogState) view(ctx context.Context) providerSnapshot {
	out := providerSnapshot{Revision: st.Revision, Config: st.Config, Providers: []providerView{}}
	for _, e := range st.Entries {
		status := e.adapter.Detect(ctx)
		code := "available"
		if !status.Available {
			code = "invalid"
			if status.Binary == "" {
				code = "unbound"
			}
		}
		out.Providers = append(out.Providers, providerView{e, status, code})
	}
	return out
}
func (s *chatService) catalogRequest(w http.ResponseWriter, r *http.Request) (catalogState, bool) {
	if s.loadErr != nil {
		fail(w, 500, "助手清单无法读取，请检查原配置文件和绑定目录")
		return catalogState{}, false
	}
	st := s.snapshot()
	w.Header().Set("ETag", st.etag())
	w.Header().Set("Cache-Control", "no-store")
	if r.Method != "GET" {
		tag := r.Header.Get("If-Match")
		if tag == "" {
			fail(w, 428, "缺少助手清单版本")
			return st, false
		}
		if tag != st.etag() {
			fail(w, 412, errChanged.Error())
			return st, false
		}
		st.Entries = slices.Clone(st.Entries)
	}
	return st, true
}
func (s *chatService) providers(w http.ResponseWriter, r *http.Request) {
	st, ok := s.catalogRequest(w, r)
	if !ok {
		return
	}
	result := st.view(r.Context())
	if r.URL.Query().Get("include") == "config" {
		respond(w, 200, result)
		return
	}
	respond(w, 200, result.Providers)
}
func (s *chatService) getAIConfig(w http.ResponseWriter, r *http.Request) {
	st, ok := s.catalogRequest(w, r)
	if ok {
		respond(w, 200, st.Config)
	}
}
func (s *chatService) putAIConfig(w http.ResponseWriter, r *http.Request) {
	st, ok := s.catalogRequest(w, r)
	if !ok {
		return
	}
	var c AIConfig
	if !decode(w, r, &c) || !validConfig(w, st, c) {
		return
	}
	if c.TranslationPrompt == nil {
		c.TranslationPrompt = st.Config.TranslationPrompt
	}
	st.Config = c
	s.finishCatalog(w, r, st, 200, nil, nil)
}

func (s *chatService) finishCatalog(w http.ResponseWriter, r *http.Request, st catalogState, code int, added, affected []string) {
	s.configMu.Lock()
	var err error
	if st.Revision != s.state.Revision {
		err = errChanged
	} else {
		err = s.commit(st)
		if err == nil {
			clear(s.modelCache)
		}
	}
	current := s.state
	s.configMu.Unlock()
	if errors.Is(err, errChanged) {
		fail(w, 412, err.Error())
		return
	}
	if err != nil {
		fail(w, 500, "无法保存助手清单")
		return
	}
	w.Header().Set("ETag", current.etag())
	view := current.view(r.Context())
	view.AddedIDs = added
	view.Affected = affected
	if current.Revision != st.Revision {
		s.diagnosticEvent(slog.LevelInfo, "harness.catalog_updated", "operation", r.Pattern, "count", len(view.Providers))
		s.queue.wakeProcessing()
	}
	respond(w, code, view)
}

type candidate struct {
	Kind    harness.Kind `json:"kind"`
	Path    string       `json:"path"`
	Matched string       `json:"matchedEntryId,omitempty"`
}

func (s *chatService) providerCandidates(w http.ResponseWriter, r *http.Request) {
	st, ok := s.catalogRequest(w, r)
	if !ok {
		return
	}
	k := harness.Kind(r.URL.Query().Get("kind"))
	if _, ok := s.catalog[k]; !ok {
		fail(w, 400, "未知协议")
		return
	}
	out := []candidate{}
	for _, f := range s.discover(k) {
		out = append(out, candidate{k, f.Path, st.match(k, f, "")})
	}
	respond(w, 200, out)
}
func (s *chatService) scanProviders(w http.ResponseWriter, r *http.Request) {
	st, ok := s.catalogRequest(w, r)
	if !ok {
		return
	}
	added := s.mergeDiscovered(&st)
	if len(added) == 0 {
		current := s.snapshot()
		if current.Revision != st.Revision {
			fail(w, 412, errChanged.Error())
			return
		}
		respond(w, 200, current.view(r.Context()))
		return
	}
	s.finishCatalog(w, r, st, 200, added, nil)
}

func (c *AIConfig) forget(key string) {
	c.Models = maps.Clone(c.Models)
	delete(c.Models, key)
	c.Efforts = maps.Clone(c.Efforts)
	delete(c.Efforts, key)
	c.TranslationModels = maps.Clone(c.TranslationModels)
	delete(c.TranslationModels, key)
	c.TranslationEfforts = maps.Clone(c.TranslationEfforts)
	delete(c.TranslationEfforts, key)
}

func (s *chatService) saveProvider(w http.ResponseWriter, r *http.Request) {
	st, ok := s.catalogRequest(w, r)
	if !ok {
		return
	}
	var req struct {
		Kind harness.Kind `json:"kind"`
		Name *string      `json:"name"`
		Path *string      `json:"path"`
	}
	if !decode(w, r, &req) {
		return
	}
	var added []string
	code := 200
	key := r.PathValue("id")
	idx := slices.IndexFunc(st.Entries, func(e harnessEntry) bool { return e.ID == key })
	if r.Method == "POST" {
		if _, ok := s.catalog[req.Kind]; !ok || req.Path == nil {
			fail(w, 400, "请选择协议并填写路径")
			return
		}
		key = id()
		idx = len(st.Entries)
		code = 201
		st.Entries = append(st.Entries, harnessEntry{ID: key, Kind: req.Kind, Name: s.catalog[req.Kind].Name})
		added = []string{key}
	} else {
		if idx < 0 {
			fail(w, 404, "助手已移除")
			return
		}
		if req.Kind != "" || req.Name == nil && req.Path == nil {
			fail(w, 400, "只能修改名称或程序路径")
			return
		}
	}
	e := &st.Entries[idx]
	if req.Name != nil {
		e.Name = strings.TrimSpace(*req.Name)
		if e.Name == "" {
			e.Name = s.catalog[e.Kind].Name
		}
		if utf8.RuneCountInString(e.Name) > 60 || strings.IndexFunc(e.Name, unicode.IsControl) >= 0 {
			fail(w, 400, "名称不能包含控制字符或超过 60 字")
			return
		}
	}
	if req.Path != nil {
		f, err := harness.Inspect(*req.Path)
		if err != nil {
			fail(w, 422, err.Error())
			return
		}
		if st.match(e.Kind, f, key) != "" {
			fail(w, 409, "此协议已添加相同程序")
			return
		}
		if f != e.file {
			if f.Identity != e.file.Identity {
				st.Config.forget(key)
			}
			e.file = f
			e.BindingVersion = id()
			e.Source = "manual"
		}
	}
	e.adapter = nil
	s.finishCatalog(w, r, st, code, added, nil)
}
func (s *chatService) deleteProvider(w http.ResponseWriter, r *http.Request) {
	st, ok := s.catalogRequest(w, r)
	if !ok {
		return
	}
	key := r.PathValue("id")
	idx := slices.IndexFunc(st.Entries, func(e harnessEntry) bool { return e.ID == key })
	if idx < 0 {
		fail(w, 404, "助手已移除")
		return
	}
	st.Entries = slices.Delete(st.Entries, idx, idx+1)
	chat, translation := r.URL.Query().Get("replaceChat"), r.URL.Query().Get("replaceTranslation")
	c := &st.Config
	if chat != "" && c.Primary != key || translation != "" && c.translationProvider() != key {
		fail(w, 409, "替代任务已变化")
		return
	}
	for _, replacement := range []string{chat, translation} {
		if replacement == "" {
			continue
		}
		a := st.entry(replacement).adapter
		if a == nil || !a.Detect(r.Context()).Available {
			fail(w, 409, "替代助手不可用")
			return
		}
	}
	var affected []string
	if c.translationProvider() == key {
		if c.TranslationProvider != "" {
			affected = append(affected, "translation")
			c.TranslationPaused = translation == ""
		} else {
			affected = append(affected, "following")
		}
		c.TranslationProvider = translation
	}
	if c.Primary == key {
		affected = append(affected, "chat")
		c.Primary = chat
	}
	c.forget(key)
	s.finishCatalog(w, r, st, 200, nil, affected)
}
func (s *chatService) agentModels(w http.ResponseWriter, r *http.Request) {
	st := s.snapshot()
	p := r.URL.Query().Get("provider")
	refresh := r.URL.Query().Get("refresh") == "1"
	if version := r.URL.Query().Get("bindingVersion"); version != "" && version != st.entry(p).BindingVersion {
		fail(w, 409, "助手绑定已变化")
		return
	}
	if p != "" && st.entry(p).adapter == nil {
		fail(w, 404, "助手已移除")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), modelCatalogTimeout)
	defer cancel()
	out := []harness.Model{}
	for _, e := range st.Entries {
		if p != "" && p != e.ID {
			continue
		}
		if status := e.adapter.Detect(ctx); !status.Available {
			if p != "" {
				fail(w, 422, status.Detail)
				return
			}
			continue
		}
		models, err := s.listModels(ctx, e, refresh)
		if current := s.snapshot().entry(e.ID); current.adapter == nil || current.BindingVersion != e.BindingVersion {
			fail(w, 409, "助手绑定已变化")
			return
		}
		// Some adapters can still offer a local default when discovery fails.
		if err != nil && len(models) == 0 {
			if p != "" {
				fail(w, 502, e.Name+" 无法获取模型列表")
				return
			}
			continue
		}
		for _, m := range models {
			m.Provider = e.ID
			out = append(out, m)
		}
	}
	respond(w, 200, out)
}
func (s *chatService) testConnection(w http.ResponseWriter, r *http.Request) {
	p := r.PathValue("provider")
	c := s.aiConfig()
	e := c.entry(p)
	if version := r.URL.Query().Get("bindingVersion"); version != "" && version != e.BindingVersion {
		fail(w, 409, "助手绑定已变化")
		return
	}
	if e.adapter == nil {
		fail(w, 404, "助手已移除")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 90*time.Second)
	defer cancel()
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
	if s.snapshot().entry(p).BindingVersion != e.BindingVersion {
		fail(w, 409, "助手绑定已变化")
		return
	}
	s.queue.wakeProcessing()
	respond(w, 200, map[string]string{"text": result.Text})
}
