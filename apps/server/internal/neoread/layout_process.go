package neoread

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"sync"
	"time"

	"neoread.local/server/internal/runtimeenv"
)

const layoutKeepAlive = 5 * time.Minute

// A process accepts one job at a time. Keep the existing concurrent import
// lanes, but retain only one warm session when the batch drains.
type layoutWorkers struct {
	mu     sync.Mutex
	closed bool
	active map[*layoutProcess]bool
	idle   *layoutProcess
	timer  *time.Timer
}

type layoutConfig struct {
	node, worker, provider, engine, modelDir string
}

type layoutProcess struct {
	config   layoutConfig
	cmd      *exec.Cmd
	stdin    io.WriteCloser
	events   chan layoutDiagnostic
	cancel   context.CancelFunc
	done     chan struct{}
	stderrMu sync.Mutex
	stderr   *layoutStderr
}

// exec copies native diagnostics concurrently. Detach each job's bounded
// sink before its caller reads it, including on a successful warm reuse.
func (p *layoutProcess) Write(data []byte) (int, error) {
	p.stderrMu.Lock()
	defer p.stderrMu.Unlock()
	if p.stderr == nil {
		return len(data), nil
	}
	return p.stderr.Write(data)
}

func (p *layoutProcess) setStderr(w *layoutStderr) {
	p.stderrMu.Lock()
	p.stderr = w
	p.stderrMu.Unlock()
}

func (p *layoutProcess) read(ctx context.Context, out io.ReadCloser) {
	defer close(p.done)
	defer close(p.events)
	scan := bufio.NewScanner(out)
	scan.Buffer(make([]byte, 4096), 1<<20)
	for scan.Scan() {
		var event layoutDiagnostic
		if json.Unmarshal(scan.Bytes(), &event) != nil {
			continue
		}
		select {
		case p.events <- event:
		case <-ctx.Done():
		}
	}
	if scan.Err() != nil {
		p.cancel()
	}
	_ = p.cmd.Wait()
	p.cancel()
}

func (p *layoutProcess) stop() {
	// EOF lets the worker release the ONNX session. Bound teardown even if
	// a native call is stuck or the worker is still loading.
	_ = p.stdin.Close()
	timer := time.AfterFunc(3*time.Second, p.cancel)
	<-p.done
	timer.Stop()
}

func (w *layoutWorkers) acquire(config layoutConfig, root string, stderr *layoutStderr) (*layoutProcess, bool, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed {
		return nil, false, context.Canceled
	}
	if p := w.idle; p != nil {
		w.idle = nil
		w.timer.Stop()
		if p.config == config {
			select {
			case <-p.done:
			default:
				w.active[p] = true
				p.setStderr(stderr)
				return p, true, nil
			}
		}
		p.stop()
	}
	ctx, cancel := context.WithCancel(context.Background())
	cmd := runtimeenv.CommandContext(ctx, config.node, config.worker, "--resident")
	cmd.Dir = root
	cmd.Env = append(os.Environ(), "ELECTRON_RUN_AS_NODE=1", "NODE_USE_ENV_PROXY=1", "ORT_DISABLE_TELEMETRY=1",
		"NEOREAD_ORT_EP="+config.provider, "NEOREAD_OCR_ENGINE="+config.engine, "NEOREAD_OCR_MODEL_DIR="+config.modelDir)
	cmd.WaitDelay = 3 * time.Second
	p := &layoutProcess{config: config, cmd: cmd, cancel: cancel, stderr: stderr, events: make(chan layoutDiagnostic, 16), done: make(chan struct{})}
	cmd.Stderr = p
	stdin, err := cmd.StdinPipe()
	if err != nil {
		cancel()
		return nil, false, err
	}
	p.stdin = stdin
	out, err := cmd.StdoutPipe()
	if err != nil {
		cancel()
		_ = stdin.Close()
		return nil, false, err
	}
	if err = cmd.Start(); err != nil {
		cancel()
		return nil, false, err
	}
	go p.read(ctx, out)
	if w.active == nil {
		w.active = make(map[*layoutProcess]bool)
	}
	w.active[p] = true
	return p, false, nil
}

func (w *layoutWorkers) release(p *layoutProcess, healthy bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	delete(w.active, p)
	p.setStderr(nil)
	if !healthy || w.closed || w.idle != nil {
		p.stop()
		return
	}
	w.idle = p
	var timer *time.Timer
	timer = time.AfterFunc(layoutKeepAlive, func() {
		w.mu.Lock()
		defer w.mu.Unlock()
		if w.timer == timer && w.idle == p {
			w.idle = nil
			p.stop()
		}
	})
	w.timer = timer
}

func (w *layoutWorkers) close() {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.closed = true
	for p := range w.active {
		p.cancel()
	}
	if w.idle != nil {
		w.timer.Stop()
		w.idle.stop()
		w.idle = nil
	}
	for p := range w.active {
		<-p.done
	}
}

type layoutRequest struct {
	ID   string   `json:"id"`
	Args []string `json:"args"`
}

var errLayoutProtocol = errors.New("missing or mismatched layout result")

func (s *Server) layoutJob(ctx context.Context, config layoutConfig, runID, documentID string, args []string, stderr *layoutStderr, accept func(layoutDiagnostic) error) (int, string, error) {
	if ctx.Err() != nil {
		return -1, "", ctx.Err()
	}
	p, reused, err := s.layoutWorkers.acquire(config, s.Store.Root, stderr)
	if err != nil {
		return -1, "", err
	}
	healthy := false
	defer func() { s.layoutWorkers.release(p, healthy) }()
	stop := context.AfterFunc(ctx, p.cancel)
	defer stop()
	eventName := "pdf.parse.spawned"
	if reused {
		eventName = "pdf.parse.reused"
	}
	s.diagnosticEvent(slog.LevelInfo, eventName, "runId", runID, "documentId", documentID, "pid", p.cmd.Process.Pid)
	err = json.NewEncoder(p.stdin).Encode(layoutRequest{ID: runID, Args: args})
	if err == nil {
		for event := range p.events {
			if event.Event == "result" {
				if event.ID != runID {
					err = errLayoutProtocol
					break
				}
				healthy = stop() && ctx.Err() == nil
				return 0, "", ctx.Err()
			}
			if err = accept(event); err != nil {
				break
			}
		}
	}
	if err != nil {
		p.cancel()
	} else {
		err = errLayoutProtocol
	}
	<-p.done
	if errors.Is(err, errLayoutProtocol) {
		s.diagnosticEvent(slog.LevelWarn, "pdf.parse.incomplete", "runId", runID, "documentId", documentID, "pid", p.cmd.Process.Pid)
	}
	state := p.cmd.ProcessState
	return state.ExitCode(), layoutSignal(state), err
}
