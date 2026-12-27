package neoread

import (
	"context"
	"errors"
	"log/slog"
	"strings"
	"sync"
	"time"
)

type ErrorKind string

const (
	ErrorPermission     ErrorKind = "permission"
	ErrorModel          ErrorKind = "model"
	ErrorBilling        ErrorKind = "billing"
	ErrorContext        ErrorKind = "context_limit"
	ErrorContent        ErrorKind = "content_policy"
	ErrorConfiguration  ErrorKind = "configuration"
	ErrorAuthentication ErrorKind = "authentication"
	ErrorCapability     ErrorKind = "capability"
	ErrorBusy           ErrorKind = "busy"
	ErrorProtocol       ErrorKind = "protocol"
	ErrorUpstream       ErrorKind = "upstream"
	ErrorLimit          ErrorKind = "limit"
	ErrorNetwork        ErrorKind = "network"
	ErrorTimeout        ErrorKind = "timeout"
	ErrorCanceled       ErrorKind = "canceled"
	ErrorSave           ErrorKind = "save"
	// The local PDF parser failed; no provider was involved.
	ErrorLocalParse ErrorKind = "local_parse"
)

type GenerationError struct {
	Kind    ErrorKind
	Message string
}

func (e *GenerationError) Error() string                   { return e.Message }
func generationError(kind ErrorKind, message string) error { return &GenerationError{kind, message} }
func errorKind(err error) ErrorKind {
	if errors.Is(err, context.Canceled) {
		return ErrorCanceled
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return ErrorTimeout
	}
	var e *GenerationError
	if errors.As(err, &e) {
		return e.Kind
	}
	return ErrorUpstream
}

type ProviderEvent struct {
	Reasoning  string
	Draft      string
	ResetDraft bool
	KeepDraft  bool
	Text       string
	Metrics    []ModelTokens
}
type GenerateResult struct {
	Reasoning    string
	Text         string
	FinishReason string
}

type modelTask string

const (
	taskChat        modelTask = "chat"
	taskTranslation modelTask = "translation"
)

type GenerationService struct {
	primary, model, effort  string
	harness                 Harness
	translationInstructions string
	timeout                 time.Duration
	usageSink               func(UsageCall) error
}

func (s *Server) generationService(c AIConfig) *GenerationService {
	return s.taskGenerationService(c, taskChat)
}
func (s *Server) taskGenerationService(c AIConfig, task modelTask) *GenerationService {
	p, models, efforts := c.Primary, c.Models, c.Efforts
	g := &GenerationService{}
	if task == taskTranslation {
		p, models, efforts = c.translationProvider(), c.TranslationModels, c.TranslationEfforts
		if c.TranslationPrompt != nil {
			g.translationInstructions = *c.TranslationPrompt
		}
	}
	g.primary = p
	g.harness = GetHarness(p)
	g.model = models[p]
	g.effort = efforts[p][g.model]
	return g
}
func (g *GenerationService) ValidateInput(_ AIInput, _ bool) error {
	if g.harness == nil {
		return generationError(ErrorConfiguration, "请在设置中选择助手")
	}
	return nil
}
func (g *GenerationService) Generate(ctx context.Context, in AIInput, interactive bool, emit func(ProviderEvent) error) (out AIResult, err error) {
	if err = g.ValidateInput(in, interactive); err != nil {
		return
	}
	timeout := g.timeout
	if timeout <= 0 {
		timeout = 15 * time.Minute
	}
	if in.Chat != nil {
		timeout = time.Hour
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	req := HarnessRequest{Input: in, Model: g.model, Effort: g.effort}
	if in.Chat != nil {
		req.WorkDirectory = in.Chat.WorkDirectory
	}
	if in.Effort != "" {
		req.Effort = in.Effort
	}
	started := time.Now()
	attemptID := id()
	slog.Info("generation.start", "attemptId", attemptID, "requestId", requestID(ctx), "provider", g.primary)
	defer func() {
		level, kind := slog.LevelInfo, ErrorKind("")
		if err != nil {
			level, kind = slog.LevelError, errorKind(err)
		}
		slog.Log(ctx, level, "generation.finish", "attemptId", attemptID, "requestId", requestID(ctx), "provider", g.primary, "durationMs", time.Since(started).Milliseconds(), "errorCode", kind)
	}()
	result, err := trackModelUsage(UsageCall{ID: attemptID, Provider: g.primary}, g.usageSink, emit, func(send func(ProviderEvent) error) (GenerateResult, error) {
		return runAttempt(ctx, g.harness, req, send)
	})
	if err == nil && in.Chat != nil && in.Chat.Agent != nil {
		result, err = in.Chat.Agent.finishDocumentAnswer(ctx, result, emit)
	}
	return AIResult{Provider: g.primary, Text: result.Text, Reasoning: result.Reasoning}, err
}

// Each attempt owns its accumulator. An emit error closes the gate immediately;
// late callbacks cannot escape even if a faulty adapter ignores cancellation.
func runAttempt(ctx context.Context, h Harness, req HarnessRequest, emit func(ProviderEvent) error) (GenerateResult, error) {
	child, cancel := context.WithCancel(ctx)
	defer cancel()
	var mu sync.Mutex
	var text strings.Builder
	var reasoning strings.Builder
	var emitErr error
	closed := false
	result, err := h.Stream(child, req, func(e ProviderEvent) error {
		mu.Lock()
		defer mu.Unlock()
		if closed {
			return generationError(ErrorProtocol, "生成已结束")
		}
		if emitErr != nil {
			return emitErr
		}
		if child.Err() != nil {
			return child.Err()
		}
		if text.Len()+len(e.Text) > 1<<20 {
			emitErr = generationError(ErrorLimit, "回答超过 1 MiB 限制")
		} else if reasoning.Len()+len(e.Reasoning) > 1<<20 {
			emitErr = generationError(ErrorLimit, "思考内容超过 1 MiB 限制")
		} else if e.Text != "" || e.Draft != "" || e.Reasoning != "" || e.ResetDraft || len(e.Metrics) > 0 {
			text.WriteString(e.Text)
			reasoning.WriteString(e.Reasoning)
			if emit != nil {
				emitErr = emit(e)
			}
		}
		if emitErr != nil {
			cancel()
		}
		return emitErr
	})
	mu.Lock()
	defer mu.Unlock()
	closed = true
	if emitErr != nil {
		return GenerateResult{}, emitErr
	}
	if ctx.Err() != nil {
		return GenerateResult{}, ctx.Err()
	}
	if err != nil {
		return GenerateResult{}, err
	}
	if result.FinishReason != "stop" || text.Len() == 0 || result.Text != text.String() {
		return GenerateResult{}, generationError(ErrorProtocol, "完整回答与流式片段或成功终态不一致")
	}
	result.Reasoning = reasoning.String()
	return result, nil
}
