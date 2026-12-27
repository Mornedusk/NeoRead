package harness

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"

	"neoread.local/server/internal/fault"
)

type codexHarness struct{}

func init()                       { register(codexHarness{}) }
func (codexHarness) ID() string   { return "codex" }
func (codexHarness) Name() string { return "Codex" }
func (codexHarness) Detect(ctx context.Context) Status {
	return detectCLI(ctx, "codex", filepath.Join(os.Getenv("APPDATA"), "npm", "codex.cmd"))
}
func (codexHarness) Models(context.Context) ([]Model, error) {
	home, _ := os.UserHomeDir()
	dir := filepath.Join(home, ".codex")
	var cache struct {
		Models []struct {
			Slug, Visibility string
			Name             string                    `json:"display_name"`
			Levels           []struct{ Effort string } `json:"supported_reasoning_levels"`
			Window           int                       `json:"context_window"`
		}
	}
	data, _ := os.ReadFile(filepath.Join(dir, "models_cache.json"))
	_ = json.Unmarshal(data, &cache)
	configured := ""
	config, _ := os.ReadFile(filepath.Join(dir, "config.toml"))
	for _, line := range strings.Split(string(config), "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "[") {
			break
		}
		key, value, _ := strings.Cut(line, "=")
		if strings.TrimSpace(key) == "model" {
			configured = strings.Trim(strings.TrimSpace(value), "\"'")
			break
		}
	}
	models := []Model{{Name: "CLI 默认", SupportedEfforts: []string{"low", "medium", "high"}}}
	found := false
	for _, m := range cache.Models {
		if m.Visibility == "hide" || !cliOption.MatchString(m.Slug) {
			continue
		}
		model := Model{ID: m.Slug, Name: m.Name, ContextWindow: m.Window}
		if model.Name == "" {
			model.Name = m.Slug
		}
		for _, l := range m.Levels {
			model.SupportedEfforts = append(model.SupportedEfforts, l.Effort)
		}
		if m.Slug == configured {
			found = true
			models[0] = model
			models[0].ID = ""
			models[0].Name = "CLI 默认 · " + model.Name
		}
		models = append(models, model)
	}
	if !found && cliOption.MatchString(configured) {
		models = append(models, Model{ID: configured, Name: configured, SupportedEfforts: models[0].SupportedEfforts})
	}
	return models, nil
}
func (h codexHarness) Stream(ctx context.Context, r Request, emit func(Event) error) (Result, error) {
	args := []string{"exec", "--json", "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox"}
	if r.Model != "" {
		args = append(args, "-m", r.Model)
	}
	if r.Effort != "" {
		args = append(args, "-c", "model_reasoning_effort="+r.Effort)
	}
	files, err := r.stageImages()
	if err != nil {
		return Result{}, err
	}
	defer files.cleanup()
	for _, path := range files.paths {
		args = append(args, "--image", path)
	}
	return streamCLI(ctx, h, r, append(args, "-"), r.FullPrompt(), parseCodex, emit)
}
func parseCodex(s *cliStream, line []byte) error {
	var e struct {
		Type, Message string
		Error         errorDetail
		Item          struct{ Type, Text, Phase string }
		Usage         struct {
			Input     int64  `json:"input_tokens"`
			Output    int64  `json:"output_tokens"`
			Cached    *int64 `json:"cached_input_tokens"`
			Reasoning *int64 `json:"reasoning_output_tokens"`
		}
	}
	if err := decodeEvent(line, &e); err != nil {
		return err
	}
	switch e.Type {
	case "item.completed":
		switch e.Item.Type {
		case "reasoning":
			return s.send(Event{Reasoning: e.Item.Text})
		case "agent_message":
			if e.Item.Phase == "commentary" {
				return s.send(Event{Reasoning: e.Item.Text})
			}
			return s.send(Event{Text: e.Item.Text})
		}
	case "turn.completed":
		u := e.Usage
		if u.Input+u.Output > 0 {
			tokens := &TokenCounts{InputTokens: u.Input, OutputTokens: u.Output, TotalTokens: u.Input + u.Output, CachedInputTokens: u.Cached, ReasoningOutputTokens: u.Reasoning}
			if err := s.send(Event{Metrics: []ModelTokens{{Tokens: tokens}}}); err != nil {
				return err
			}
		}
		return s.finish("")
	case "error", "turn.failed":
		return cliError(fault.ErrorUpstream, e.Message, e.Error.Message, e.Error.Detail, string(e.Error.Code))
	}
	return nil
}
