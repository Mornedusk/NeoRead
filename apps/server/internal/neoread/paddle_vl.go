package neoread

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"time"
)

const formulaTask = "Formula Recognition:"
const tableTask = "Table Recognition:"
const paddleModel = "PaddleOCR-VL-1.8-0.9B"

type recognizeImage func(context.Context, string, []byte, func()) (string, error)

// llama-server has a single inference slot. The lock covers startup and the
// whole request, so idle eviction cannot race a crop still being decoded.
type paddleVL struct {
	mu         sync.Mutex
	weights    string
	resolve    func() modelStatus
	lifetime   context.Context
	cancel     context.CancelFunc
	idle       *time.Timer
	cmd        *exec.Cmd
	exited     chan struct{}
	url, token string
	client     http.Client
	log        func(slog.Level, string, ...any)
}

func newPaddleVL(s *Server) *paddleVL {
	ctx, cancel := context.WithCancel(context.Background())
	return &paddleVL{resolve: func() modelStatus { return s.resolveLocalModel("vision") }, lifetime: ctx, cancel: cancel, log: s.diagnosticEvent,
		client: http.Client{Transport: &http.Transport{}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}
}

func (p *paddleVL) close() {
	p.cancel()
	p.mu.Lock()
	defer p.mu.Unlock()
	p.stop()
}

func (p *paddleVL) stop() {
	if p.idle != nil {
		p.idle.Stop()
		p.idle = nil
	}
	if p.cmd == nil {
		return
	}
	_ = p.cmd.Process.Kill()
	<-p.exited
	p.client.CloseIdleConnections()
	p.log(slog.LevelInfo, "paddle_vl.stopped", "exitCode", p.cmd.ProcessState.ExitCode())
	p.cmd = nil
}

func paddleCommand(dir, weights, port, token string) *exec.Cmd {
	files := catalog.Models["vision"].Files
	cmd := exec.Command(filepath.Join(dir, "llama-server.exe"),
		"--model", filepath.Join(weights, files[0].File),
		"--mmproj", filepath.Join(weights, files[1].File),
		"--alias", paddleModel, "--n-gpu-layers", "99", "--host", "127.0.0.1", "--port", port,
		"--ctx-size", "8192", "--temp", "0", "--parallel", "1", "--api-key", token, "--no-webui")
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "NEOREAD_TOKEN=")
	isolateProcess(cmd)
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
	model := p.resolve()
	if model.Error != "" {
		return errors.New(model.Error)
	}
	if model.Path == "" {
		return errors.New("请先在设置中安装视觉识别模型")
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return err
	}
	addr := listener.Addr().String()
	_, port, _ := net.SplitHostPort(addr)
	p.url, p.token = "http://"+addr, id()
	cmd := paddleCommand(dir, model.Path, port, p.token)
	if err = listener.Close(); err != nil {
		return err
	}
	if err = cmd.Start(); err != nil {
		return errors.New("无法启动本地识别引擎，请检查 PaddleOCR-VL 文件")
	}
	group, err := attachProcessGroup(cmd)
	if err != nil {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		return errors.New("无法管理本地识别进程")
	}
	p.weights = model.Path
	p.cmd = cmd
	exited := make(chan struct{})
	p.exited = exited
	go func() {
		_ = cmd.Wait()
		group.kill()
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
			resp, err := p.request(startup, http.MethodGet, "/health", nil)
			if err == nil {
				resp.Body.Close()
				if resp.StatusCode == http.StatusOK {
					return nil
				}
			}
		}
	}
}

func (p *paddleVL) request(ctx context.Context, method, path string, body io.Reader) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, method, p.url+path, body)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+p.token)
	req.Header.Set("Content-Type", "application/json")
	return p.client.Do(req)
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
	ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	detach := context.AfterFunc(p.lifetime, cancel)
	defer detach()
	if p.cmd != nil {
		select {
		case <-p.exited:
			p.stop()
		default:
		}
	}
	if p.cmd == nil {
		started := time.Now()
		p.log(slog.LevelInfo, "paddle_vl.start", "model", paddleModel)
		if err := p.start(ctx); err != nil {
			p.stop()
			p.log(slog.LevelError, "paddle_vl.start_failed", "durationMs", time.Since(started).Milliseconds())
			return "", err
		}
		p.log(slog.LevelInfo, "paddle_vl.ready", "durationMs", time.Since(started).Milliseconds())
	}
	if p.idle != nil {
		p.idle.Stop()
		p.idle = nil
	}
	ready()
	result, err := p.complete(ctx, prompt, image)
	if ctx.Err() != nil {
		p.stop()
		return "", ctx.Err()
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

func (p *paddleVL) complete(ctx context.Context, prompt string, image []byte) (string, error) {
	// Match the official chat_template.jinja for every recognition task.
	content := []map[string]any{
		{"type": "image_url", "image_url": map[string]string{"url": "data:image/png;base64," + base64.StdEncoding.EncodeToString(image)}},
		{"type": "text", "text": prompt},
	}
	body, err := json.Marshal(map[string]any{"model": paddleModel, "temperature": 0, "messages": []map[string]any{{"role": "user", "content": content}}})
	if err != nil {
		return "", err
	}
	resp, err := p.request(ctx, http.MethodPost, "/v1/chat/completions", bytes.NewReader(body))
	if err != nil {
		return "", errors.New("本地识别引擎连接中断")
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		p.log(slog.LevelError, "paddle_vl.request_failed", "status", resp.StatusCode)
		return "", fmt.Errorf("本地识别失败（HTTP %d）", resp.StatusCode)
	}
	var result struct {
		Choices []struct {
			Message struct{ Content string }
			Finish  string `json:"finish_reason"`
		}
	}
	if err = json.NewDecoder(io.LimitReader(resp.Body, 2<<20)).Decode(&result); err != nil || len(result.Choices) != 1 || result.Choices[0].Finish != "stop" || result.Choices[0].Message.Content == "" {
		return "", errors.New("本地识别未返回完整的结果")
	}
	return result.Choices[0].Message.Content, nil
}
