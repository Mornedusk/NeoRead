package harness

import (
	"context"
	"os"
	"path/filepath"
	"strings"

	"neoread.local/server/internal/fault"
)

type agyHarness struct{}

func init()                     { register(agyHarness{}) }
func (agyHarness) ID() string   { return "agy" }
func (agyHarness) Name() string { return "Antigravity (agy)" }
func (agyHarness) Detect(ctx context.Context) Status {
	return detectCLI(ctx, "agy", filepath.Join(os.Getenv("LOCALAPPDATA"), "agy", "bin", "agy.exe"))
}
func (h agyHarness) Models(ctx context.Context) ([]Model, error) {
	efforts := []string{"none", "low", "medium", "high", "xhigh", "max"}
	models := []Model{{Name: "CLI 默认", SupportedEfforts: efforts}}
	err := runCLI(ctx, h.Detect(ctx), "", "", []string{"models"}, func(line []byte) error {
		id, name, ok := strings.Cut(string(line), "\t")
		if ok && cliOption.MatchString(id) {
			models = append(models, Model{ID: id, Name: strings.TrimSpace(name), SupportedEfforts: efforts})
		}
		return nil
	})
	if err != nil {
		return models[:1], nil
	}
	return models, nil
}
func (h agyHarness) Stream(ctx context.Context, r Request, emit func(Event) error) (Result, error) {
	// -p requires a value. An empty value selects the NDJSON input stream.
	args := r.flags("--dangerously-skip-permissions", "-p=", "--input-format", "stream-json", "--output-format", "stream-json", "--disable-slash-commands")
	args, cleanup, err := r.attachImageDirectory(args)
	if err != nil {
		return Result{}, err
	}
	defer cleanup()
	input := jsonText(map[string]any{"event": "user", "message": map[string]string{"role": "user", "content": r.FullPrompt()}}) + "\n"
	return streamCLI(ctx, h, r, args, input, parseAgy, emit)
}
func parseAgy(s *cliStream, line []byte) error {
	var event struct {
		Event   string
		Error   errorDetail
		Message errorDetail
		Detail  string
		Step    struct {
			Type  string `json:"step_type"`
			Delta string `json:"text_delta"`
		} `json:"step_update"`
		Result struct {
			Status, Response string
			Error            errorDetail
			Message, Detail  string
			Usage            struct {
				Input     int64  `json:"input_tokens"`
				Output    int64  `json:"output_tokens"`
				Reasoning *int64 `json:"thinking_tokens"`
				Cached    *int64 `json:"cache_read_tokens"`
			}
		}
	}
	if err := decodeEvent(line, &event); err != nil {
		return err
	}
	switch event.Event {
	case "step_update":
		if event.Step.Type == "agent_response" {
			return s.send(Event{Text: event.Step.Delta})
		}
	case "result", "error":
		r := event.Result
		if event.Event == "error" || r.Status != "SUCCESS" {
			return cliError(fault.ErrorUpstream, r.Error.Message, r.Error.Detail, r.Message, r.Detail,
				event.Error.Message, event.Error.Detail, event.Message.Message, event.Detail, r.Response, string(r.Error.Code), string(event.Error.Code))
		}
		u := event.Result.Usage
		if u.Input+u.Output > 0 {
			input := u.Input
			if u.Cached != nil {
				input += *u.Cached
			}
			tokens := &TokenCounts{InputTokens: input, OutputTokens: u.Output, TotalTokens: input + u.Output, CachedInputTokens: u.Cached, ReasoningOutputTokens: u.Reasoning}
			if err := s.send(Event{Metrics: []ModelTokens{{Tokens: tokens}}}); err != nil {
				return err
			}
		}
		return s.finish(event.Result.Response)
	}
	return nil
}
