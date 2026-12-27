package harness

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"neoread.local/server/internal/fault"
)

type claudeHarness struct{}

func init()                        { register(claudeHarness{}) }
func (claudeHarness) ID() string   { return "claude" }
func (claudeHarness) Name() string { return "Claude Code" }
func (claudeHarness) Detect(ctx context.Context) Status {
	return detectCLI(ctx, "claude", filepath.Join(os.Getenv("USERPROFILE"), ".local", "bin", "claude.exe"))
}
func (claudeHarness) Models(context.Context) ([]Model, error) {
	efforts := []string{"low", "medium", "high", "max"}
	return []Model{{Name: "CLI 默认", SupportedEfforts: efforts}, {ID: "sonnet", Name: "Sonnet", SupportedEfforts: efforts}, {ID: "opus", Name: "Opus", SupportedEfforts: efforts}, {ID: "haiku", Name: "Haiku"}}, nil
}
func (h claudeHarness) Stream(ctx context.Context, r Request, emit func(Event) error) (Result, error) {
	args := r.flags("--dangerously-skip-permissions", "-p", "--output-format", "stream-json", "--verbose")
	input := r.FullPrompt()
	if images := r.Images; len(images) > 0 {
		args = append(args, "--input-format", "stream-json")
		content := []any{}
		for _, data := range images {
			format := imageFormat(data)
			if format == "" {
				return Result{}, fault.New(fault.ErrorCapability, "无法识别图片格式")
			}
			content = append(content, map[string]any{"type": "image", "source": map[string]string{"type": "base64", "media_type": "image/" + format, "data": base64.StdEncoding.EncodeToString(data)}})
		}
		content = append(content, map[string]string{"type": "text", "text": input})
		input = jsonText(map[string]any{"type": "user", "message": map[string]any{"role": "user", "content": content}}) + "\n"
	}
	return streamCLI(ctx, h, r, args, input, parseClaude, emit)
}

type claudeMessage struct {
	Message string
	Content []struct{ Type, Text, Thinking string }
}

func (m *claudeMessage) UnmarshalJSON(raw []byte) error {
	type object claudeMessage
	return decodeMessage(raw, &m.Message, (*object)(m))
}

func parseClaude(s *cliStream, line []byte) error {
	var e struct {
		Type, Subtype, Result string
		Error                 errorDetail
		Failed                bool `json:"is_error"`
		Message               claudeMessage
	}
	if err := decodeEvent(line, &e); err != nil {
		return err
	}
	if (e.Type == "assistant" && e.Error != (errorDetail{})) ||
		(e.Type == "result" && (e.Failed || e.Subtype != "success")) {
		kind := fault.ErrorUpstream
		if e.Error.Message == "authentication_failed" || e.Error.Code == "authentication_failed" {
			kind = fault.ErrorAuthentication
		}
		var text []string
		for _, b := range e.Message.Content {
			if b.Type == "text" {
				text = append(text, b.Text)
			}
		}
		return cliError(kind, e.Result, e.Message.Message, strings.Join(text, "\n"), e.Error.Message, e.Error.Detail, string(e.Error.Code))
	}
	switch e.Type {
	case "assistant":
		for _, b := range e.Message.Content {
			var part Event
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
		if err := s.send(Event{Metrics: claudeMetrics(line)}); err != nil {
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
		if ValidTokens(t) {
			metrics = append(metrics, ModelTokens{Model: name, Tokens: t})
		}
	}
	return metrics
}
