package neoread

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"unicode/utf8"

	"neoread.local/server/internal/harness"
)

type AIConfig struct {
	Primary             string                       `json:"primary"`
	Models              map[string]string            `json:"models"`
	Efforts             map[string]map[string]string `json:"efforts,omitempty"`
	TranslationProvider string                       `json:"translationProvider,omitempty"`
	TranslationModels   map[string]string            `json:"translationModels,omitempty"`
	TranslationEfforts  map[string]map[string]string `json:"translationEfforts,omitempty"`
	TranslationPrompt   *string                      `json:"translationPrompt,omitempty"`
}

func (c AIConfig) translationProvider() string {
	if c.TranslationProvider != "" {
		return c.TranslationProvider
	}
	return c.Primary
}
func harnessReady(id string) bool {
	h := harness.Default.Get(id)
	return h != nil && h.Detect(context.Background()).Available
}
func (s *serviceContext) aiConfig() AIConfig {
	s.configMu.Lock()
	defer s.configMu.Unlock()
	return s.readAIConfig()
}
func (s *serviceContext) readAIConfig() AIConfig {
	var c AIConfig
	data, err := os.ReadFile(filepath.Join(s.Store.Root, "harnesses.json"))
	if err != nil || json.Unmarshal(data, &c) != nil {
		c = AIConfig{}
	}
	if c.Models == nil {
		c.Models = map[string]string{}
	}
	return c
}
func (s *serviceContext) writeAIConfig(c AIConfig) error {
	b, e := json.MarshalIndent(c, "", "  ")
	if e != nil {
		return e
	}
	return atomicFile(filepath.Join(s.Store.Root, "harnesses.json"), b)
}
func (s *chatService) getAIConfig(w http.ResponseWriter, r *http.Request) {
	respond(w, 200, s.aiConfig())
}
func (s *chatService) putAIConfig(w http.ResponseWriter, r *http.Request) {
	var c AIConfig
	if !decode(w, r, &c) {
		return
	}
	for _, p := range []string{c.Primary, c.TranslationProvider} {
		if p != "" && !validAgent(p) {
			fail(w, 400, "未知助手")
			return
		}
	}
	for _, choices := range []map[string]string{c.Models, c.TranslationModels} {
		for p, m := range choices {
			if !validAgent(p) || m != "" && !harness.ValidOption(m) {
				fail(w, 400, "无效模型")
				return
			}
		}
	}
	for _, efforts := range []map[string]map[string]string{c.Efforts, c.TranslationEfforts} {
		for p, models := range efforts {
			for m, e := range models {
				if !validAgent(p) || m != "" && !harness.ValidOption(m) || e != "" && !harness.ValidOption(e) {
					fail(w, 400, "无效推理强度")
					return
				}
			}
		}
	}
	if c.TranslationPrompt != nil && utf8.RuneCountInString(*c.TranslationPrompt) > 6000 {
		fail(w, 400, "翻译要求不能超过 6000 字")
		return
	}
	s.configMu.Lock()
	if c.TranslationPrompt == nil {
		c.TranslationPrompt = s.readAIConfig().TranslationPrompt
	}
	if c.Models == nil {
		c.Models = map[string]string{}
	}
	err := s.writeAIConfig(c)
	s.configMu.Unlock()
	if err != nil {
		fail(w, 500, "无法保存助手配置")
		return
	}
	respond(w, 200, c)
	s.queue.wakeProcessing()
}
func atomicFile(path string, b []byte) error {
	if e := os.MkdirAll(filepath.Dir(path), 0700); e != nil {
		return e
	}
	f, e := os.CreateTemp(filepath.Dir(path), ".write-*")
	if e != nil {
		return e
	}
	name := f.Name()
	defer os.Remove(name)
	if _, e = f.Write(b); e != nil {
		f.Close()
		return e
	}
	if e = f.Sync(); e != nil {
		f.Close()
		return e
	}
	if e = f.Close(); e != nil {
		return e
	}
	return os.Rename(name, path)
}

type AIInput struct {
	SourceOnly bool
	Chat       *chatInput
	Effort     string
	Prompt     string
	// Set only by internal tasks; HTTP callers cannot supply system instructions.
	SystemPrompt string
	Image        []byte
	Images       [][]byte
}

func (in AIInput) images() [][]byte {
	if len(in.Images) > 0 {
		return in.Images
	}
	if len(in.Image) > 0 {
		return [][]byte{in.Image}
	}
	return nil
}

type AIResult struct {
	Reasoning string
	Text      string
	Provider  string
}
