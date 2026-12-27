// Package llama is the private image-first transport for the bundled server.
// The caller selects a loopback port. No proxy, redirect or remote URL is accepted.
package llama

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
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

func (p *Client) Complete(ctx context.Context, prompt string, image []byte) (string, error) {
	// Match the official chat_template.jinja for every recognition task.
	content := []map[string]any{
		{"type": "image_url", "image_url": map[string]string{"url": "data:image/png;base64," + base64.StdEncoding.EncodeToString(image)}},
		{"type": "text", "text": prompt},
	}
	body, err := json.Marshal(map[string]any{"model": Model, "temperature": 0, "messages": []map[string]any{{"role": "user", "content": content}}})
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
