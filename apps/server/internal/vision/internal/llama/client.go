// Package llama is the private image-first transport for the bundled server.
// The caller selects a loopback port. No proxy, redirect or remote URL is accepted.
package llama

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
)

const Model = "PaddleOCR-VL-1.8-0.9B"

type Client struct {
	url, token string
	client     http.Client
	log        func(slog.Level, string, ...any)
}

func New(port int, token string, log func(slog.Level, string, ...any)) *Client {
	return &Client{
		url:   fmt.Sprintf("http://127.0.0.1:%d", port),
		token: token,
		log:   log,
		client: http.Client{
			Transport:     &http.Transport{},
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
	}
}

func (p *Client) Close() { p.client.CloseIdleConnections() }

func (p *Client) Ready(ctx context.Context) bool {
	resp, err := p.request(ctx, http.MethodGet, "/health", nil)
	if err != nil {
		return false
	}
	resp.Body.Close()
	return resp.StatusCode == http.StatusOK
}

func (p *Client) request(ctx context.Context, method, path string, body io.Reader) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, method, p.url+path, body)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+p.token)
	req.Header.Set("Content-Type", "application/json")
	return p.client.Do(req)
}

func (p *Client) Complete(ctx context.Context, prompt string, image []byte, stats *Stats) (string, error) {
	// Match the official chat_template.jinja for every recognition task.
	content := []map[string]any{
		{"type": "image_url", "image_url": map[string]string{"url": "data:image/png;base64," + base64.StdEncoding.EncodeToString(image)}},
		{"type": "text", "text": prompt},
	}
	body, err := json.Marshal(map[string]any{"model": Model, "temperature": 0, "stream": true, "stream_options": map[string]bool{"include_usage": true}, "max_tokens": stats.MaxTokens, "messages": []map[string]any{{"role": "user", "content": content}}})
	if err != nil {
		return "", err
	}
	resp, err := p.request(ctx, http.MethodPost, "/v1/chat/completions", bytes.NewReader(body))
	if err != nil {
		return "", transport(ctx)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		status := resp.StatusCode
		p.log(slog.LevelError, "paddle_vl.request_failed", "status", status)
		return "", &Failure{Code: "transport", Message: fmt.Sprintf("本地识别失败（HTTP %d）", status), Retry: status == 408 || status == 429 || status >= 500}
	}
	return decode(ctx, resp.Body, stats)
}

type Stats struct {
	MaxTokens        int
	FinishReason     string
	PromptTokens     int
	CompletionTokens int
}

type Failure struct {
	Code, Message string
	Retry         bool
}

func (e *Failure) Error() string { return e.Message }

func transport(ctx context.Context) error {
	if errors.Is(ctx.Err(), context.Canceled) {
		return ctx.Err()
	}
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return &Failure{"timeout", "本地识别推理超时", true}
	}
	return &Failure{"transport", "本地识别引擎连接中断", true}
}

type chunk struct {
	Choices []struct {
		Delta  struct{ Content string }
		Finish string `json:"finish_reason"`
	}
	Usage *struct {
		Prompt     int `json:"prompt_tokens"`
		Completion int `json:"completion_tokens"`
	}
}

func decode(ctx context.Context, body io.Reader, stats *Stats) (string, error) {
	const limit = 2 << 20
	reader := &io.LimitedReader{R: body, N: limit + 1}
	scanner := bufio.NewScanner(reader)
	scanner.Buffer(nil, limit+2)
	var out strings.Builder
	var finishErr error
	invalid := &Failure{"invalid_choices", "本地识别响应选项异常", false}
	for scanner.Scan() {
		if reader.N == 0 {
			return "", &Failure{"response_too_large", "本地识别响应过大", false}
		}
		line := scanner.Text()
		if line == "" || strings.HasPrefix(line, ":") {
			continue
		}
		data, ok := strings.CutPrefix(line, "data:")
		data = strings.TrimSpace(data)
		if data == "[DONE]" && ok {
			if stats.FinishReason == "" {
				stats.FinishReason = "missing"
				return "", &Failure{"unexpected_finish", "本地识别缺少结束原因", false}
			}
			break
		}
		var c chunk
		if !ok || json.Unmarshal([]byte(data), &c) != nil {
			return "", &Failure{"invalid_json", "本地识别响应解析失败", false}
		}
		if c.Usage != nil {
			stats.PromptTokens = c.Usage.Prompt
			stats.CompletionTokens = c.Usage.Completion
			if len(c.Choices) == 0 {
				continue
			}
		}
		if len(c.Choices) != 1 || stats.FinishReason != "" {
			return "", invalid
		}
		choice := c.Choices[0]
		out.WriteString(choice.Delta.Content)
		switch choice.Finish {
		case "":
		case "stop":
			stats.FinishReason = "stop"
		case "length":
			stats.FinishReason = "length"
			finishErr = &Failure{"truncated", "本地识别达到生成上限", false}
		default:
			stats.FinishReason = "other"
			finishErr = &Failure{"unexpected_finish", "本地识别异常结束", false}
		}
		if choice.Finish == "" && repeating(out.String()) {
			return "", &Failure{"repetition", "本地识别输出持续重复", false}
		}
	}
	if reader.N == 0 {
		return "", &Failure{"response_too_large", "本地识别响应过大", false}
	}
	if finishErr != nil {
		return "", finishErr
	}
	if scanner.Err() != nil || stats.FinishReason == "" {
		return "", transport(ctx)
	}
	if strings.TrimSpace(out.String()) == "" {
		return "", &Failure{"empty", "本地识别结果为空", false}
	}
	return out.String(), nil
}

// Require an exact periodic suffix with no new content. Row and cell
// separators are expected to repeat even in valid sparse matrices.
func repeating(s string) bool {
	const window = 512
	if len(s) < window {
		return false
	}
	for period := 1; period <= min(256, len(s)/8); period++ {
		n := max(window, period*8)
		tail := s[len(s)-n:]
		if tail[period:] != tail[:n-period] {
			continue
		}
		// Inspect a full cycle on both sides of the boundary, including
		// delimiters split across two streaming chunks.
		cycle := tail[:2*period]
		if !strings.ContainsAny(cycle, "&|\n") && !strings.Contains(cycle, `\\`) && !strings.Contains(cycle, "<td") && !strings.Contains(cycle, "<tr") && !strings.Contains(cycle, "cel>") && !strings.Contains(cycle, "<nl>") {
			return true
		}
	}
	return false
}
