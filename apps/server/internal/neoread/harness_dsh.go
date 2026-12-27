package neoread

import (
	"context"
	"os"
	"path/filepath"
)

type dshHarness struct{}

func init()                     { RegisterHarness(dshHarness{}) }
func (dshHarness) ID() string   { return "dsh" }
func (dshHarness) Name() string { return "DeepSeek Harness (dsh)" }
func (dshHarness) Detect(ctx context.Context) HarnessStatus {
	return detectCLI(ctx, "dsh", filepath.Join(os.Getenv("LOCALAPPDATA"), "Programs", "DeepSeek Harness", "resources", "runtime", "cli", "bin", "dsh.cmd"))
}
func (dshHarness) Models(context.Context) ([]AgentModel, error) {
	// headless selects the model and effort from its profile and has no overrides.
	return []AgentModel{{Name: "headless · 默认模型"}}, nil
}
func (h dshHarness) Stream(ctx context.Context, r HarnessRequest, emit func(ProviderEvent) error) (GenerateResult, error) {
	args := []string{"--profile", "headless", "--json", "--approval-policy", "never"}
	args, cleanup, err := r.attachImageDirectory(args)
	if err != nil {
		return GenerateResult{}, err
	}
	defer cleanup()
	if r.permission() != workFullAccess {
		args = append(args, "--permission-mode", r.permission())
	}
	args = append(args, "-")
	return streamCLI(ctx, h, r, args, r.prompt(), parseDSH, emit)
}
func parseDSH(s *cliStream, line []byte) error {
	var e struct {
		Type, Text string
		Reason     struct {
			Kind  string
			Error struct{ Code string }
		}
	}
	if err := decodeEvent(line, &e); err != nil {
		return err
	}
	switch e.Type {
	case "thinking":
		return s.send(ProviderEvent{Reasoning: e.Text})
	case "text":
		return s.send(ProviderEvent{Text: e.Text})
	case "final":
		if e.Reason.Error.Code == "MISSING_CREDENTIAL" {
			return generationError(ErrorAuthentication, "请先在 DeepSeek Harness 中配置凭据")
		}
		if e.Reason.Kind != "completed" || e.Text == "" {
			return generationError(ErrorUpstream, "DeepSeek Harness 未完成请求")
		}
		return s.finish(e.Text)
	}
	return nil
}
