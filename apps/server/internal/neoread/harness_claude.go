package neoread

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"sort"
)

type claudeHarness struct{}

func init()                        { RegisterHarness(claudeHarness{}) }
func (claudeHarness) ID() string   { return "claude" }
func (claudeHarness) Name() string { return "Claude Code" }
func (claudeHarness) Detect(ctx context.Context) HarnessStatus {
	return detectCLI(ctx, "claude", filepath.Join(os.Getenv("USERPROFILE"), ".local", "bin", "claude.exe"))
}
func (claudeHarness) Models(context.Context) ([]AgentModel, error) {
	efforts := []string{"low", "medium", "high", "max"}
	return []AgentModel{{Name: "CLI 默认", SupportedEfforts: efforts}, {ID: "sonnet", Name: "Sonnet", SupportedEfforts: efforts}, {ID: "opus", Name: "Opus", SupportedEfforts: efforts}, {ID: "haiku", Name: "Haiku"}}, nil
}
func (h claudeHarness) Stream(ctx context.Context, r HarnessRequest, emit func(ProviderEvent) error) (GenerateResult, error) {
	args := r.flags("-p", "--output-format", "stream-json", "--verbose")
	if r.permission() == workReadOnly {
		tools := ""
		if r.WorkDirectory != "" {
			tools = "Read,Glob,Grep"
		}
		if r.Input.Chat != nil && r.Input.Chat.WebSearch {
			if tools != "" {
				tools += ","
			}
			tools += "WebSearch,WebFetch"
		}
		args = append(args, "--tools", tools)
	}
	input := r.prompt()
	if images := r.Input.images(); len(images) > 0 {
		args = append(args, "--input-format", "stream-json")
		content := []any{}
		for _, data := range images {
			content = append(content, map[string]any{"type": "image", "source": map[string]string{"type": "base64", "media_type": http.DetectContentType(data), "data": base64.StdEncoding.EncodeToString(data)}})
		}
		content = append(content, map[string]string{"type": "text", "text": input})
		input = jsonText(map[string]any{"type": "user", "message": map[string]any{"role": "user", "content": content}}) + "\n"
	}
	return streamCLI(ctx, h, r, args, input, parseClaude, emit)
}
func parseClaude(s *cliStream, line []byte) error {
	var e struct {
		Type, Subtype, Result, Error string
		Failed                       bool `json:"is_error"`
		Message                      struct {
			Content []struct{ Type, Text, Thinking string }
		}
	}
	if err := decodeEvent(line, &e); err != nil {
		return err
	}
	switch e.Type {
	case "assistant":
		if e.Error == "authentication_failed" {
			return generationError(ErrorAuthentication, "请先在 Claude Code 中登录")
		}
		if e.Error != "" {
			return generationError(ErrorUpstream, "Claude Code 请求失败")
		}
		for _, b := range e.Message.Content {
			var part ProviderEvent
			switch b.Type {
			case "text":
				part.Text = b.Text
			case "thinking":
				part.Reasoning = b.Thinking
			}
			if err := s.send(part); err != nil {
				return err
			}
		}
	case "result":
		if e.Failed || e.Subtype != "success" {
			return generationError(ErrorUpstream, "Claude Code 未完成请求")
		}
		if err := s.send(ProviderEvent{Metrics: claudeMetrics(line)}); err != nil {
			return err
		}
		return s.finish(e.Result)
	}
	return nil
}
func claudeMetrics(raw []byte) []ModelTokens {
	var event struct {
		ModelUsage map[string]struct {
			Input      *int64 `json:"inputTokens"`
			Output     *int64 `json:"outputTokens"`
			CacheRead  *int64 `json:"cacheReadInputTokens"`
			CacheWrite *int64 `json:"cacheCreationInputTokens"`
		} `json:"modelUsage"`
	}
	if json.Unmarshal(raw, &event) != nil {
		return nil
	}
	names := []string{}
	for name := range event.ModelUsage {
		names = append(names, name)
	}
	sort.Strings(names)
	metrics := []ModelTokens{}
	for _, name := range names {
		u := event.ModelUsage[name]
		if u.Input == nil || u.Output == nil || !validOptional(u.CacheRead) || !validOptional(u.CacheWrite) {
			metrics = append(metrics, ModelTokens{Model: name})
			continue
		}
		input := *u.Input
		if u.CacheRead != nil {
			input += *u.CacheRead
		}
		if u.CacheWrite != nil {
			input += *u.CacheWrite
		}
		t := &TokenCounts{InputTokens: input, OutputTokens: *u.Output, TotalTokens: input + *u.Output, CachedInputTokens: u.CacheRead, CacheWriteInputTokens: u.CacheWrite}
		if validTokens(t) {
			metrics = append(metrics, ModelTokens{Model: name, Tokens: t})
		}
	}
	return metrics
}
