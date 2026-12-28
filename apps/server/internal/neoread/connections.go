package neoread

import (
	"net/http"
	"os"
	"path/filepath"
	"unicode/utf8"

	"neoread.local/server/internal/harness"
)

type AIConfig struct {
	entries             []harnessEntry
	TranslationPaused   bool                         `json:"translationPaused,omitempty"`
	Primary             string                       `json:"primary"`
	Models              map[string]string            `json:"models"`
	Efforts             map[string]map[string]string `json:"efforts,omitempty"`
	TranslationProvider string                       `json:"translationProvider,omitempty"`
	TranslationModels   map[string]string            `json:"translationModels,omitempty"`
	TranslationEfforts  map[string]map[string]string `json:"translationEfforts,omitempty"`
	TranslationPrompt   *string                      `json:"translationPrompt,omitempty"`
}

func (c AIConfig) translationProvider() string {
	if c.TranslationPaused {
		return ""
	}
	if c.TranslationProvider != "" {
		return c.TranslationProvider
	}
	return c.Primary
}
func validConfig(w http.ResponseWriter, state catalogState, c AIConfig) bool {
	if c.TranslationPaused && c.TranslationProvider != "" {
		fail(w, 400, "翻译设置冲突")
		return false
	}
	validAgent := func(key string) bool { return state.entry(key).adapter != nil }
	for _, p := range []string{c.Primary, c.TranslationProvider} {
		if p != "" && !validAgent(p) {
			fail(w, 400, "未知助手")
			return false
		}
	}
	for _, choices := range []map[string]string{c.Models, c.TranslationModels} {
		for p, m := range choices {
			if !validAgent(p) || m != "" && !harness.ValidOption(m) {
				fail(w, 400, "无效模型")
				return false
			}
		}
	}
	for _, efforts := range []map[string]map[string]string{c.Efforts, c.TranslationEfforts} {
		for p, models := range efforts {
			for m, e := range models {
				if !validAgent(p) || m != "" && !harness.ValidOption(m) || e != "" && !harness.ValidOption(e) {
					fail(w, 400, "无效推理强度")
					return false
				}
			}
		}
	}
	if c.TranslationPrompt != nil && utf8.RuneCountInString(*c.TranslationPrompt) > 6000 {
		fail(w, 400, "翻译要求不能超过 6000 字")
		return false
	}
	return true
}
func atomicFile(path string, b []byte) error { return commitFile(path, b, os.Rename) }
func commitFile(path string, b []byte, commit func(string, string) error) error {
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
	return commit(name, path)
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
