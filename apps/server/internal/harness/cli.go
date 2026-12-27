package harness

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"neoread.local/server/internal/fault"

	"neoread.local/server/internal/diagnostics"

	"neoread.local/server/internal/proctree"
)

// Only CLI options reach argv. Document text, questions and history use stdin.
// Restrict values even on Unix: a Windows npm shim forwards arguments via cmd.
var cliOption = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.:/+-]{0,199}$`)

func runCLI(ctx context.Context, status Status, dir, input string, args []string, consume func([]byte) error) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if !status.Available {
		return fault.New(fault.ErrorConfiguration, status.Detail)
	}
	if dir == "" {
		temp, err := os.MkdirTemp("", "neoread-cli-*")
		if err != nil {
			return err
		}
		defer os.RemoveAll(temp)
		dir = temp
	}
	cmd := exec.Command(status.Binary, args...)
	cmd.Dir = dir
	for _, kv := range cmd.Environ() {
		key, _, _ := strings.Cut(kv, "=")
		switch strings.ToUpper(key) {
		case "NEOREAD_TOKEN", "ELECTRON_RUN_AS_NODE", "NEOREAD_PROCESSOR", "NEOREAD_NODE":
			continue
		}
		cmd.Env = append(cmd.Env, kv)
	}
	cmd.Stdin = strings.NewReader(input)
	cmd.WaitDelay = 2 * time.Second
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	group, err := proctree.Start(cmd)
	if err != nil {
		return fault.New(fault.ErrorConfiguration, "无法启动或隔离 "+filepath.Base(status.Binary))
	}
	kill := sync.OnceFunc(group.Kill)
	defer kill()
	stop := context.AfterFunc(ctx, kill)
	defer stop()
	scanner := bufio.NewScanner(stdout)
	scanner.Buffer(make([]byte, 64<<10), 8<<20)
	for scanner.Scan() {
		if len(scanner.Bytes()) == 0 {
			continue
		}
		if err = consume(scanner.Bytes()); err != nil {
			break
		}
	}
	if err == nil && scanner.Err() != nil {
		err = fault.New(fault.ErrorProtocol, "读取助手输出失败")
	}
	if err != nil {
		kill()
	}
	exit := cmd.Wait()
	slog.Info("harness.exit", "binary", filepath.Base(status.Binary), "exitCode", cmd.ProcessState.ExitCode(), "requestId", diagnostics.RequestID(ctx))
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if err != nil {
		return err
	}
	if exit != nil {
		return fault.New(fault.ErrorUpstream, fmt.Sprintf("%s 运行失败，请在终端检查登录状态和模型配置", filepath.Base(status.Binary)))
	}
	return nil
}

type cliStream struct {
	emit            func(Event) error
	text, reasoning strings.Builder
	done            bool
}

func (s *cliStream) send(e Event) error {
	if s.done || s.text.Len()+len(e.Text) > 1<<20 || s.reasoning.Len()+len(e.Reasoning) > 1<<20 {
		return fault.New(fault.ErrorProtocol, "助手输出超限或已结束")
	}
	s.text.WriteString(e.Text)
	s.reasoning.WriteString(e.Reasoning)
	if s.emit != nil && (e.Text != "" || e.Reasoning != "" || len(e.Metrics) > 0) {
		return s.emit(e)
	}
	return nil
}
func (s *cliStream) finish(final string) error {
	if final != "" && s.text.Len() == 0 {
		if err := s.send(Event{Text: final}); err != nil {
			return err
		}
	}
	if s.done || s.text.Len() == 0 || final != "" && strings.TrimSpace(final) != strings.TrimSpace(s.text.String()) {
		return fault.New(fault.ErrorProtocol, "助手最终回答与流式内容不一致")
	}
	s.done = true
	return nil
}
func decodeEvent(line []byte, v any) error {
	if json.Unmarshal(line, v) != nil {
		return fault.New(fault.ErrorProtocol, "助手输出不是有效的 JSON 事件")
	}
	return nil
}

func streamCLI(ctx context.Context, h Adapter, req Request, args []string, input string, parse func(*cliStream, []byte) error, emit func(Event) error) (Result, error) {
	for _, option := range []string{req.Model, req.Effort} {
		if option != "" && !cliOption.MatchString(option) {
			return Result{}, fault.New(fault.ErrorConfiguration, "模型或推理强度无效")
		}
	}
	s := &cliStream{emit: emit}
	err := runCLI(ctx, h.Detect(ctx), req.WorkDirectory, input, args, func(line []byte) error { return parse(s, line) })
	if err != nil {
		return Result{}, err
	}
	if !s.done {
		return Result{}, fault.New(fault.ErrorProtocol, "助手未返回完成事件")
	}
	return Result{Text: s.text.String(), Reasoning: s.reasoning.String(), FinishReason: "stop"}, nil
}

func (r Request) FullPrompt() string {
	return r.SystemPrompt + "\n\n" + r.Prompt
}
func (r Request) flags(args ...string) []string {
	if r.Model != "" {
		args = append(args, "--model", r.Model)
	}
	if r.Effort != "" {
		args = append(args, "--effort", r.Effort)
	}
	return args
}

func ValidOption(s string) bool { return cliOption.MatchString(s) }

func jsonText(value any) string {
	data, _ := json.Marshal(value)
	return string(data)
}
