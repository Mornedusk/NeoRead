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
	"sync/atomic"
	"time"

	"neoread.local/server/internal/proctree"
	"neoread.local/server/internal/vision/internal/llama"
)

const formulaTask = llama.FormulaPrompt
const tableTask = llama.TablePrompt

// Weights identifies the verified model and projection in the local catalog.
type Weights struct{ Directory, Model, Projection string }

type phase uint8

const (
	starting phase = iota
	ready
	draining
	stopping
	closed
)

// A nil current is stopped. Only the supervisor publishes a ready process
// and clears current, after Wait and group cleanup have both completed.
type paddleVL struct {
	stateMu      sync.Mutex
	current      *instance
	generation   uint64
	backoff      time.Duration
	idleDelay    time.Duration
	probeMu      sync.Mutex
	probeTimeout time.Duration
	retryAt      time.Time
	budget       func(string, bool) (int, time.Duration)
	effective    atomic.Pointer[slotPlan]
	resolve      func() (Weights, error)
	lifetime     context.Context
	cancel       context.CancelFunc
	log          func(slog.Level, string, ...any)
}

type instance struct {
	generation                      uint64
	phase                           phase
	started, retired, drained, done chan struct{}
	startErr                        error
	weights                         string
	failures, inFlight              int
	idleEpoch                       uint64
	idle                            *time.Timer
	slotPlan
	slotCtx  int
	probing  bool
	progress uint64
	sem      chan struct{}
	cmd      *exec.Cmd
	group    *proctree.Group
	client   *llama.Client
	exited   chan struct{}
}

func New(resolve func() (Weights, error), log func(slog.Level, string, ...any)) *Recognizer {
	if log == nil {
		log = func(level slog.Level, event string, attrs ...any) {
			slog.Log(context.Background(), level, event, attrs...)
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	p := &paddleVL{resolve: resolve, lifetime: ctx, cancel: cancel, log: log}
	p.idleDelay = 5 * time.Minute
	p.budget = budget
	p.probeTimeout = 30 * time.Second
	return &Recognizer{runtime: p}
}

// Slots reports the detected capacity, reduced after failed launches.
func (r *Recognizer) Slots() int {
	p := r.runtime
	if p == nil || r.infer != nil {
		return 1
	}
	return p.currentPlan().slots
}

func (r *Recognizer) RefreshWeights(path string) {
	if p := r.runtime; p != nil {
		p.stateMu.Lock()
		defer p.stateMu.Unlock()
		if g := p.current; g != nil && (g.phase == starting || g.phase == ready && g.weights != path) {
			p.drainLocked(g)
		}
	}
}

func (r *Recognizer) Close() {
	p := r.runtime
	if p == nil {
		return
	}
	p.cancel()
	// A capacity query can own a child even before there is a generation.
	p.probeMu.Lock()
	p.probeMu.Unlock()
	p.stateMu.Lock()
	g := p.current
	p.stateMu.Unlock()
	if g != nil {
		select {
		case <-g.done:
		case <-time.After(5 * time.Second):
			p.log(slog.LevelError, "paddle_vl.stop_timeout", "generation", g.generation)
		}
	}
}

func (p *paddleVL) drainLocked(g *instance) {
	if g.phase >= draining {
		return
	}
	g.phase = draining
	close(g.retired)
	if g.idle != nil {
		g.idle.Stop()
	}
	if g.inFlight == 0 {
		close(g.drained)
	}
}

func (p *paddleVL) idleLocked(g *instance) {
	g.idleEpoch++
	epoch := g.idleEpoch
	g.idle = time.AfterFunc(p.idleDelay, func() {
		p.stateMu.Lock()
		defer p.stateMu.Unlock()
		if p.current == g && g.phase == ready && g.idleEpoch == epoch && g.inFlight == 0 {
			p.drainLocked(g)
		}
	})
}

func (p *paddleVL) release(g *instance) {
	p.stateMu.Lock()
	defer p.stateMu.Unlock()
	<-g.sem
	g.inFlight--
	if g.inFlight == 0 {
		switch g.phase {
		case ready:
			p.idleLocked(g)
		case draining:
			close(g.drained)
		}
	}
}

type inference = func(context.Context, string, []byte, func()) (string, error)

// Bind both formula passes to the same lease, even during a weight change.
func (r *Recognizer) lease(ctx context.Context) (inference, func(), error) {
	if r.infer != nil {
		return r.infer, func() {}, nil
	}
	p := r.runtime
	for {
		p.stateMu.Lock()
		if err := p.lifetime.Err(); err != nil {
			p.stateMu.Unlock()
			return nil, nil, err
		}
		if err := ctx.Err(); err != nil {
			p.stateMu.Unlock()
			return nil, nil, err
		}
		g := p.current
		if g == nil {
			p.generation++
			g = &instance{
				generation: p.generation, phase: starting,
				started: make(chan struct{}), retired: make(chan struct{}),
				drained: make(chan struct{}), done: make(chan struct{}),
			}
			p.current = g
			go r.supervise(g, p.backoff)
		}
		// A successful retry can replace a temporary CPU plan during a
		// continuous workload. Finish existing leases before switching.
		if plan := p.effective.Load(); g.phase == ready && plan != nil && g.slotPlan != *plan {
			p.drainLocked(g)
		}
		state := g.phase
		p.stateMu.Unlock()
		switch state {
		case starting:
			select {
			case <-ctx.Done():
				return nil, nil, ctx.Err()
			case <-p.lifetime.Done():
				return nil, nil, p.lifetime.Err()
			case <-g.started:
				if g.startErr != nil {
					return nil, nil, g.startErr
				}
			}
		case ready:
			select {
			case <-ctx.Done():
				return nil, nil, ctx.Err()
			case <-p.lifetime.Done():
				return nil, nil, p.lifetime.Err()
			case <-g.retired:
				continue
			case g.sem <- struct{}{}:
			}
			p.stateMu.Lock()
			select {
			case <-g.exited:
				p.crashLocked(g)
			default:
			}
			if p.current != g || g.phase != ready || ctx.Err() != nil || p.lifetime.Err() != nil {
				<-g.sem
				p.stateMu.Unlock()
				continue
			}
			g.inFlight++
			g.idleEpoch++
			if g.idle != nil {
				g.idle.Stop()
				g.idle = nil
			}
			p.stateMu.Unlock()
			return func(ctx context.Context, prompt string, image []byte, notify func()) (string, error) {
				return p.complete(g, ctx, prompt, image, notify)
			}, func() { p.release(g) }, nil
		default:
			select {
			case <-ctx.Done():
				return nil, nil, ctx.Err()
			case <-p.lifetime.Done():
				return nil, nil, p.lifetime.Err()
			case <-g.done:
			}
		}
	}
}

func (r *Recognizer) supervise(g *instance, delay time.Duration) {
	p := r.runtime
	if delay > 0 {
		select {
		case <-time.After(delay):
		case <-p.lifetime.Done():
		}
	}
	started := time.Now()
	ctx, cancel := context.WithTimeout(p.lifetime, 90*time.Second)
	err := p.start(ctx, g, p.currentPlan())
	cancel()
	p.stateMu.Lock()
	published := err == nil && g.phase == starting && p.lifetime.Err() == nil
	if published {
		g.phase = ready
		p.idleLocked(g)
		close(g.started)
		p.stateMu.Unlock()
		p.log(slog.LevelInfo, "paddle_vl.ready", "generation", g.generation, "slots", g.slots, "durationMs", time.Since(started).Milliseconds())
		p.awaitDrain(g)
		p.stateMu.Lock()
	}
	stale := g.phase == draining
	p.drainLocked(g)
	g.phase = stopping
	p.stateMu.Unlock()
	p.reap(g)
	if err != nil && !stale && p.lifetime.Err() == nil {
		if errors.Is(err, context.DeadlineExceeded) {
			err = &Failure{Code: "timeout", Message: "本地识别引擎启动超时"}
		}
		p.log(slog.LevelError, "paddle_vl.start_failed", "generation", g.generation, "slots", g.slots, "durationMs", time.Since(started).Milliseconds())
		if g.cmd != nil && g.slots > 1 {
			next := g.lower()
			p.effective.Store(&next)
			p.log(slog.LevelWarn, "paddle_vl.downgrade", "generation", g.generation, "slots", g.slots, "nextSlots", next.slots, "device", next.device)
		} else {
			g.startErr = err
		}
	}
	p.stateMu.Lock()
	defer p.stateMu.Unlock()
	if !published {
		if g.cmd != nil && !stale {
			p.penalizeLocked()
		}
		close(g.started)
	}
	g.phase = closed
	p.current = nil
	close(g.done)
}

func (p *paddleVL) crashLocked(g *instance) {
	if g.phase == ready {
		p.penalizeLocked()
		p.drainLocked(g)
	}
}

func (p *paddleVL) awaitDrain(g *instance) {
	select {
	case <-g.exited:
		p.stateMu.Lock()
		p.crashLocked(g)
		p.stateMu.Unlock()
		select {
		case <-g.drained:
		case <-p.lifetime.Done():
		}
	case <-g.drained:
	case <-p.lifetime.Done():
	}
}

func (p *paddleVL) reap(g *instance) {
	if g.cmd != nil {
		g.group.Kill()
		if killErr := g.cmd.Process.Kill(); killErr != nil && !errors.Is(killErr, os.ErrProcessDone) {
			p.log(slog.LevelError, "paddle_vl.kill_failed", "pid", g.cmd.Process.Pid)
		}
		<-g.exited
		g.client.Close()
		p.log(slog.LevelInfo, "paddle_vl.stopped", "generation", g.generation, "slots", g.slots, "exitCode", g.cmd.ProcessState.ExitCode())
	}
}

func (p *paddleVL) penalizeLocked() {
	p.backoff = min(2*time.Second, max(100*time.Millisecond, 2*p.backoff))
}

func slotContext(slots int) int {
	if slots == 1 {
		return 8192
	}
	return 4096
}

func paddleCommand(dir string, weights Weights, port, token string, plan slotPlan) *exec.Cmd {
	slots := plan.slots
	layers := "99"
	if plan.device == "none" {
		layers = "0"
	}
	cmd := exec.Command(filepath.Join(dir, "llama-server.exe"),
		"--model", filepath.Join(weights.Directory, weights.Model),
		"--mmproj", filepath.Join(weights.Directory, weights.Projection),
		"--alias", llama.Model, "--device", plan.device, "--n-gpu-layers", layers, "--host", "127.0.0.1", "--port", port,
		"--ctx-size", strconv.Itoa(slots*slotContext(slots)), "--no-context-shift", "--temp", "0", "--parallel", strconv.Itoa(slots), "--api-key", token, "--no-webui")
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "NEOREAD_TOKEN=")
	return cmd
}

func (p *paddleVL) start(ctx context.Context, g *instance, plan slotPlan) error {
	g.slotPlan = plan
	slots := plan.slots
	g.slotCtx = slotContext(slots)
	g.sem = make(chan struct{}, slots)
	if ctx.Err() != nil {
		return ctx.Err()
	}
	p.log(slog.LevelInfo, "paddle_vl.start", "model", llama.Model, "device", plan.device, "slots", slots, "generation", g.generation)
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
	cmd := paddleCommand(dir, model, strconv.Itoa(port), token, plan)
	if err = listener.Close(); err != nil {
		return err
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	select {
	case <-g.retired:
		return context.Canceled
	default:
	}
	group, err := proctree.Start(cmd)
	if err != nil {
		return errors.New("无法启动本地识别引擎，请检查 PaddleOCR-VL 文件")
	}

	g.cmd, g.group, g.weights = cmd, group, model.Directory
	g.client = llama.New(port, slots, token, p.log)
	g.exited = make(chan struct{})
	go func() { _ = cmd.Wait(); close(g.exited) }()
	tick := time.NewTicker(100 * time.Millisecond)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-g.retired:
			return context.Canceled
		case <-g.exited:
			return errors.New("本地识别引擎启动失败，请检查模型与显卡驱动")
		case <-tick.C:
			if g.healthy(ctx) {
				return nil
			}
		}
	}
}

func (p *paddleVL) complete(g *instance, ctx context.Context, prompt string, image []byte, notify func()) (string, error) {
	if err := p.lifetime.Err(); err != nil {
		return "", err
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	detach := context.AfterFunc(p.lifetime, cancel)
	defer detach()
	if notify != nil {
		notify()
	}
	metrics, _ := ctx.Value(metricsKey{}).(*Metrics)
	if metrics == nil {
		metrics = &Metrics{}
	}
	limit, timeout := p.budget(prompt, metrics.Number)
	metrics.Stats = llama.Stats{MaxTokens: min(limit, g.slotCtx-1024)}
	infer, stop := context.WithTimeout(ctx, timeout)
	defer stop()
	result, err := g.client.Complete(infer, prompt, image, &metrics.Stats)

	if p.lifetime.Err() != nil {
		return "", p.lifetime.Err()
	}
	if ctx.Err() != nil {
		return "", ctx.Err()
	}

	p.observe(g, err, metrics.HTTPStatus)
	return result, err
}

// The probing caller keeps its lease, so health traffic always has a
// connection available even when every other slot is running inference.
func (p *paddleVL) observe(g *instance, err error, status int) {

	code := ErrorCode(err)
	serverFailure := code == "transport" && (status == 0 || status >= 500)
	if err != nil && code != "timeout" && !serverFailure {
		return
	}
	p.stateMu.Lock()
	if g.phase != ready {
		p.stateMu.Unlock()
		return
	}
	if err == nil {
		g.progress++
		g.failures = 0
		p.backoff = 0
	} else {
		g.failures++
	}
	for g.phase == ready && !g.probing && g.failures >= 3 && p.lifetime.Err() == nil {
		epoch := g.progress
		g.probing = true
		p.stateMu.Unlock()
		healthy := g.healthy(p.lifetime)
		p.stateMu.Lock()
		g.probing = false
		// A successful inference supersedes the health reply. Only failures
		// since that success can justify a fresh probe.
		if epoch != g.progress || g.phase != ready || p.lifetime.Err() != nil {
			continue
		}
		g.failures = 0
		level := slog.LevelInfo
		if !healthy {
			level = slog.LevelWarn
			p.penalizeLocked()
			p.drainLocked(g)
		}
		p.stateMu.Unlock()
		p.log(level, "paddle_vl.health", "generation", g.generation, "slots", g.slots, "healthy", healthy)
		return
	}
	p.stateMu.Unlock()
}

func (g *instance) healthy(ctx context.Context) bool {
	probe, stop := context.WithTimeout(ctx, time.Second)
	defer stop()
	return g.client.Ready(probe)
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

// The caller reserves additional space for the multimodal prompt. The server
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
