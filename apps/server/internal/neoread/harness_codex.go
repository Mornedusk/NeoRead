package neoread

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
)

type codexHarness struct{}

func init()                       { RegisterHarness(codexHarness{}) }
func (codexHarness) ID() string   { return "codex" }
func (codexHarness) Name() string { return "Codex" }
func (codexHarness) Detect(ctx context.Context) HarnessStatus {
	return detectCLI(ctx, "codex", filepath.Join(os.Getenv("APPDATA"), "npm", "codex.cmd"))
}
func (codexHarness) Models(context.Context) ([]AgentModel, error) {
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
	models := []AgentModel{{Name: "CLI 默认", SupportedEfforts: []string{"low", "medium", "high"}}}
	found := false
	for _, m := range cache.Models {
		if m.Visibility == "hide" || !cliOption.MatchString(m.Slug) {
			continue
		}
		model := AgentModel{ID: m.Slug, Name: m.Name, ContextWindow: m.Window}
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
		models = append(models, AgentModel{ID: configured, Name: configured, SupportedEfforts: models[0].SupportedEfforts})
	}
	return models, nil
}
func (h codexHarness) Stream(ctx context.Context, r HarnessRequest, emit func(ProviderEvent) error) (GenerateResult, error) {
	args := []string{"exec", "--json", "--skip-git-repo-check"}
	if r.Model != "" {
		args = append(args, "-m", r.Model)
	}
	if r.Effort != "" {
		args = append(args, "-c", "model_reasoning_effort="+r.Effort)
	}
	if r.permission() != workFullAccess {
		args = append(args, "--sandbox", r.permission())
	}
	files, err := r.stageImages()
	if err != nil {
		return GenerateResult{}, err
	}
	defer files.cleanup()
	for _, path := range files.paths {
		args = append(args, "--image", path)
	}
	return streamCLI(ctx, h, r, append(args, "-"), r.prompt(), parseCodex, emit)
}
func parseCodex(s *cliStream, line []byte) error {
	var e struct {
		Type  string
		Item  struct{ Type, Text, Phase string }
		Usage struct {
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
			return s.send(ProviderEvent{Reasoning: e.Item.Text})
		case "agent_message":
			if e.Item.Phase == "commentary" {
				return s.send(ProviderEvent{Reasoning: e.Item.Text})
			}
			return s.send(ProviderEvent{Text: e.Item.Text})
		}
	case "turn.completed":
		u := e.Usage
		if u.Input+u.Output > 0 {
			tokens := &TokenCounts{InputTokens: u.Input, OutputTokens: u.Output, TotalTokens: u.Input + u.Output, CachedInputTokens: u.Cached, ReasoningOutputTokens: u.Reasoning}
			if err := s.send(ProviderEvent{Metrics: []ModelTokens{{Tokens: tokens}}}); err != nil {
				return err
			}
		}
		return s.finish("")
	case "turn.failed":
		return generationError(ErrorUpstream, "Codex 请求失败，请检查终端配置")
	}
	return nil
}
