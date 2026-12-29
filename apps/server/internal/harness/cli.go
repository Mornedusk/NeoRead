package harness

import (
	"bufio"
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode"

	"neoread.local/server/internal/diagnostics"
	"neoread.local/server/internal/fault"
	"neoread.local/server/internal/proctree"
	"neoread.local/server/internal/runtimeenv"
)

const stderrLimit = 8 << 10

type stderrTail []byte

func (b *stderrTail) Write(p []byte) (int, error) {
	n := len(p)
	if n >= stderrLimit {
		*b = append((*b)[:0], p[n-stderrLimit:]...)
	} else {
		if excess := len(*b) + n - stderrLimit; excess > 0 {
			copy(*b, (*b)[excess:])
			*b = (*b)[:stderrLimit-n]
		}
		*b = append(*b, p...)
	}
	return n, nil
}

var ansiEscape = regexp.MustCompile(`(?:\x1b\[|\x{9b})[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)`)

func cleanCLIText(raw string) string {
	raw = strings.Map(func(r rune) rune {
		switch {
		case r == '\r':
			return '\n'
		case r == '\t':
			return ' '
		case r != '\n' && unicode.IsControl(r):
			return -1
		}
		return r
	}, ansiEscape.ReplaceAllString(raw, ""))
	const limit = 400
	out := make([]rune, 0, limit)
	for line := range strings.SplitSeq(raw, "\n") {
		if line = strings.TrimSpace(line); line == "" {
			continue
		}
		if len(out) > 0 {
			out = append(out, '\n')
		}
		for _, r := range line {
			if len(out) >= limit {
				return string(out[:limit-1]) + "…"
			}
			out = append(out, r)
		}
	}
	return string(out)
}

func formatCLIError(harnessName, raw string, exitCode int) string {
	if detail := cleanCLIText(raw); detail != "" {
		return harnessName + ": " + detail
	}
	return fmt.Sprintf("%s 异常退出（exit %d）", harnessName, exitCode)
}

// A CLI failure may have no detail until stderr has drained. Keep it distinct
// from a local error returned by the stream consumer.
type cliFailure struct{ error }

func (e cliFailure) Unwrap() error { return e.error }

func cliError(kind fault.Kind, fields ...string) error {
	for _, field := range fields {
		if detail := cleanCLIText(field); detail != "" {
			return cliFailure{fault.New(kind, detail)}
		}
	}
	return cliFailure{fault.New(kind, "")}
}

// CLI error fields may be a literal string or a structured error.
type errorDetail struct {
	Code            errorCode
	Message, Detail string
}

func (d *errorDetail) UnmarshalJSON(raw []byte) error {
	type object errorDetail
	return decodeMessage(raw, &d.Message, (*object)(d))
}

// Preserve symbolic and numeric codes without interpreting provider wording.
type errorCode string

func (c *errorCode) UnmarshalJSON(raw []byte) error {
	if raw[0] == '"' {
		return json.Unmarshal(raw, (*string)(c))
	}
	if raw[0] == '-' || raw[0] >= '0' && raw[0] <= '9' {
		*c = errorCode(raw)
	}
	return nil
}

func decodeMessage(raw []byte, message *string, object any) error {
	if raw[0] == '"' {
		return json.Unmarshal(raw, message)
	}
	return json.Unmarshal(raw, object)
}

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
	if err := runtimeenv.WaitNetwork(ctx); err != nil {
		return err
	}
	if dir == "" {
		temp, err := os.MkdirTemp("", "neoread-cli-*")
		if err != nil {
			return err
		}
		defer os.RemoveAll(temp)
		dir = temp
	}
	binary := status.Binary
	if status.file != nil {
		current, err := Inspect(binary)
		if err != nil || current != *status.file {
			return fault.New(fault.ErrorConfiguration, "助手程序已变化，请重新确认路径")
		}
		binary = current.Real
	}
	cmd := exec.Command(binary, args...)
	cmd.Dir = dir
	for _, kv := range cmd.Environ() {
		key, _, _ := strings.Cut(kv, "=")
		switch strings.ToUpper(key) {
		case "NEOREAD_ENGINE_DIR", "NEOREAD_HARNESS_DIR", "NEOREAD_TOKEN", "ELECTRON_RUN_AS_NODE", "NEOREAD_PROCESSOR", "NEOREAD_NODE":
			continue
		}
		cmd.Env = append(cmd.Env, kv)
	}
	cmd.Stdin = strings.NewReader(input)
	var stderr stderrTail
	cmd.Stderr = &stderr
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
	var badStdout string
	for scanner.Scan() {
		if len(scanner.Bytes()) == 0 {
			continue
		}
		if err = consume(scanner.Bytes()); err != nil {
			if err == errNonJSON {
				badStdout = string(scanner.Bytes())
			}
			break
		}
	}
	if err == nil && scanner.Err() != nil {
		err = fault.New(fault.ErrorProtocol, "读取助手输出失败")
	}
	_, native := err.(cliFailure)
	kind := fault.ErrorUpstream
	if err != nil {
		kind = fault.KindOf(err)
	}
	if native || kind == fault.ErrorProtocol {
		// Allow the CLI to flush diagnostics and exit, even after a terminal
		// event. Never deliver subsequent output to the consumer.
		defer time.AfterFunc(cmd.WaitDelay, kill).Stop()
		_, _ = io.Copy(io.Discard, stdout)
	} else if err != nil {
		kill()
	}
	exit := cmd.Wait()
	code := cmd.ProcessState.ExitCode()
	binary = filepath.Base(status.Binary)
	slog.Info("harness.exit", "exitCode", code, "requestId", diagnostics.RequestID(ctx))
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if err == nil && exit == nil {
		return nil
	}
	raw := string(stderr)
	if native {
		if err.Error() != "" {
			raw = err.Error()
		}
	} else if err == errNonJSON {
		// A startup failure can be plain text on either pipe. A decoded
		// event or consumer failure already has an authoritative cause.
		if cleanCLIText(raw) == "" {
			if cleanCLIText(badStdout) == "" {
				return err
			}
			raw = badStdout
		}
	} else if err != nil {
		return err
	}
	name := strings.TrimSuffix(binary, filepath.Ext(binary))
	return fault.New(kind, formatCLIError(name, raw, code))
}

const cliTextLimit = 1 << 20

type cliStream struct {
	emit            func(Event) error
	text, reasoning strings.Builder
	done            bool
}

func (s *cliStream) send(e Event) error {
	if s.done || s.text.Len()+len(e.Text) > cliTextLimit || s.reasoning.Len()+len(e.Reasoning) > cliTextLimit {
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
	// Some CLIs only signal completion. Others repeat the whole answer,
	// including any prefix already delivered as bounded previews or deltas.
	sent := s.text.String()
	final = cmp.Or(final, sent)
	if s.done || final == "" {
		return fault.New(fault.ErrorProtocol, "助手回答为空或已结束")
	}
	var suffix string
	if s.text.Len() == 0 {
		suffix = final
	} else if delta, ok := strings.CutPrefix(final, sent); ok {
		suffix = delta
	} else if strings.TrimSpace(final) != strings.TrimSpace(sent) {
		return fault.New(fault.ErrorProtocol, "助手最终回答与流式内容不一致")
	}
	if suffix != "" {
		if err := s.send(Event{Text: suffix}); err != nil {
			return err
		}
	}
	s.done = true
	return nil
}

var errNonJSON = fault.New(fault.ErrorProtocol, "助手输出不是有效的 JSON 事件")

func decodeEvent(line []byte, v any) error {
	if err := json.Unmarshal(line, v); err != nil {
		if _, syntax := err.(*json.SyntaxError); syntax {
			return errNonJSON
		}
		return fault.New(fault.ErrorProtocol, "助手 JSON 事件字段格式无效")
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
