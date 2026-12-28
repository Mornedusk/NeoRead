package vision

import (
	"context"
	"crypto/rand"
	"errors"
	"log/slog"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"sync"
	"time"

	"neoread.local/server/internal/proctree"
	"neoread.local/server/internal/vision/internal/llama"
)

const formulaTask = llama.FormulaPrompt
const tableTask = llama.TablePrompt

// Weights identifies the verified model and projection in the local catalog.
type Weights struct{ Directory, Model, Projection string }

// llama-server has a single inference slot. The lock covers startup and the
// whole request, so idle eviction cannot race a crop still being decoded.
type paddleVL struct {
	mu        sync.Mutex
	weights   string
	resolve   func() (Weights, error)
	lifetime  context.Context
	cancel    context.CancelFunc
	idle      *time.Timer
	cmd       *exec.Cmd
	exited    chan struct{}
	killGroup func()
	stopping  bool
	client    *llama.Client
	log       func(slog.Level, string, ...any)
}

func New(resolve func() (Weights, error), log func(slog.Level, string, ...any)) *Recognizer {
	if log == nil {
		log = func(level slog.Level, event string, attrs ...any) {
			slog.Log(context.Background(), level, event, attrs...)
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	p := &paddleVL{resolve: resolve, lifetime: ctx, cancel: cancel, log: log}
	return &Recognizer{runtime: p, infer: p.recognize}
}

func (r *Recognizer) RefreshWeights(path string) {
	p := r.runtime
	if p == nil {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.weights != path {
		p.stop()
	}
}

func (r *Recognizer) Close() {
	p := r.runtime
	if p == nil {
		return
	}
	p.cancel()
	p.mu.Lock()
	defer p.mu.Unlock()
	p.stop()
}

func (p *paddleVL) stop() { p.stopWithin(5 * time.Second) }

// Keep ownership until Wait confirms exit. The process group is shared
// with the waiter and must be released exactly once, including on crashes.
func (p *paddleVL) stopWithin(timeout time.Duration) {
	if p.idle != nil {
		p.idle.Stop()
		p.idle = nil
	}
	if p.cmd == nil {
		return
	}
	p.stopping = true
	p.killGroup()
	if err := p.cmd.Process.Kill(); err != nil && !errors.Is(err, os.ErrProcessDone) {
		p.log(slog.LevelError, "paddle_vl.kill_failed", "pid", p.cmd.Process.Pid)
	}
	select {
	case <-p.exited:
		p.client.Close()
		p.log(slog.LevelInfo, "paddle_vl.stopped", "exitCode", p.cmd.ProcessState.ExitCode())
		p.client, p.cmd, p.exited, p.killGroup = nil, nil, nil, nil
		p.stopping = false
	case <-time.After(timeout):
		p.log(slog.LevelError, "paddle_vl.stop_timeout", "pid", p.cmd.Process.Pid)
	}
}

func paddleCommand(dir string, weights Weights, port, token string) *exec.Cmd {
	cmd := exec.Command(filepath.Join(dir, "llama-server.exe"),
		"--model", filepath.Join(weights.Directory, weights.Model),
		"--mmproj", filepath.Join(weights.Directory, weights.Projection),
		"--alias", llama.Model, "--n-gpu-layers", "99", "--host", "127.0.0.1", "--port", port,
		"--ctx-size", "8192", "--no-context-shift", "--temp", "0", "--parallel", "1", "--api-key", token, "--no-webui")
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "NEOREAD_TOKEN=")
	return cmd
}

func (p *paddleVL) start(ctx context.Context) error {
	dir := os.Getenv("NEOREAD_PADDLE_VL")
	if dir == "" {
		return errors.New("未配置本地识别引擎")
	}
	dir, err := filepath.Abs(dir)
	if err != nil {
		return err
	}
	model, err := p.resolve()
	if err != nil {
		return err
	}
	if model.Directory == "" {
		return errors.New("请先在设置中安装视觉识别模型")
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return err
	}
	port := listener.Addr().(*net.TCPAddr).Port
	token := rand.Text()
	cmd := paddleCommand(dir, model, strconv.Itoa(port), token)
	if err = listener.Close(); err != nil {
		return err
	}
	group, err := proctree.Start(cmd)
	if err != nil {
		return errors.New("无法启动本地识别引擎，请检查 PaddleOCR-VL 文件")
	}
	p.client = llama.New(port, token, p.log)
	p.weights = model.Directory
	p.cmd = cmd
	exited := make(chan struct{})
	p.exited = exited
	killGroup := sync.OnceFunc(group.Kill)
	p.killGroup = killGroup
	go func() {
		_ = cmd.Wait()
		killGroup()
		close(exited)
	}()
	startup, cancel := context.WithTimeout(ctx, 90*time.Second)
	defer cancel()
	tick := time.NewTicker(100 * time.Millisecond)
	defer tick.Stop()
	for {
		select {
		case <-startup.Done():
			return startup.Err()
		case <-exited:
			return errors.New("本地识别引擎启动失败，请检查模型与显卡驱动")
		case <-tick.C:
			if p.client.Ready(startup) {
				return nil
			}
		}
	}
}

func (p *paddleVL) recognize(ctx context.Context, prompt string, image []byte, ready func()) (string, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if err := p.lifetime.Err(); err != nil {
		return "", err
	}
	if err := ctx.Err(); err != nil {
		return "", err
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	detach := context.AfterFunc(p.lifetime, cancel)
	defer detach()
	if p.cmd != nil {
		select {
		case <-p.exited:
			p.stop()
		default:
			if p.stopping {
				return "", &Failure{Code: "engine_stopping", Message: "上一次本地识别进程尚未退出"}
			}
		}
	}
	if p.cmd == nil {
		started := time.Now()
		p.log(slog.LevelInfo, "paddle_vl.start", "model", llama.Model)
		if err := p.start(ctx); err != nil {
			p.stop()
			if errors.Is(err, context.DeadlineExceeded) {
				err = &Failure{Code: "timeout", Message: "本地识别引擎启动超时"}
			}
			p.log(slog.LevelError, "paddle_vl.start_failed", "durationMs", time.Since(started).Milliseconds())
			return "", err
		}
		p.log(slog.LevelInfo, "paddle_vl.ready", "durationMs", time.Since(started).Milliseconds())
	}
	if p.idle != nil {
		p.idle.Stop()
		p.idle = nil
	}
	if ready != nil {
		ready()
	}
	metrics, _ := ctx.Value(metricsKey{}).(*Metrics)
	if metrics == nil {
		metrics = &Metrics{}
	}
	limit, timeout := budget(prompt, metrics.Number)
	metrics.MaxTokens = limit
	infer, stop := context.WithTimeout(ctx, timeout)
	defer stop()
	result, err := p.client.Complete(infer, prompt, image, &metrics.Stats)
	if ctx.Err() != nil {
		p.stop()
		return "", ctx.Err()
	}
	// Without acknowledgement the server may still own the only slot.
	// Retire it under the slot lock before accepting more work.
	if err != nil && metrics.FinishReason == "" {
		p.stop()
		return "", err
	}
	var timer *time.Timer
	timer = time.AfterFunc(5*time.Minute, func() {
		p.mu.Lock()
		defer p.mu.Unlock()
		if p.idle == timer {
			p.stop()
		}
	})
	p.idle = timer
	return result, err
}

type Failure = llama.Failure
type Metrics struct {
	llama.Stats
	Number              bool
	DocumentID, BlockID string
	Attempt             int
}

// Diagnostic keys containing "token" are reserved for secrets. Keep the
// unit explicit and publish only numeric counts from the engine.
func (m Metrics) Usage() map[string]any {
	return map[string]any{"unit": "tokens", "limit": m.MaxTokens, "input": m.PromptTokens, "output": m.CompletionTokens}
}

type metricsKey struct{}

func WithMetrics(ctx context.Context, m *Metrics) context.Context {
	return context.WithValue(ctx, metricsKey{}, m)
}
func ErrorCode(err error) string {
	if err == nil {
		return ""
	}
	if f, ok := errors.AsType[*Failure](err); ok {
		return f.Code
	}
	return "local_inference"
}
func Retryable(err error) bool {
	f, ok := errors.AsType[*Failure](err)
	return ok && f.Retry
}

// Reserve at least half the slot for the multimodal prompt. The server
// enforces the actual remaining capacity after image tokenization without shifting.
func budget(prompt string, number bool) (int, time.Duration) {
	switch {
	case number:
		return 64, 10 * time.Second
	case prompt == formulaTask:
		return 1024, 30 * time.Second
	case prompt == tableTask:
		return 4096, 90 * time.Second
	default:
		return 2048, 60 * time.Second
	}
}
