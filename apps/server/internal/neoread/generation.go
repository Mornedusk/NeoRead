package neoread

import (
	"context"
	"log/slog"
	"strings"
	"sync"
	"time"

	"neoread.local/server/internal/fault"
	"neoread.local/server/internal/harness"
)

type modelTask string

const (
	taskChat        modelTask = "chat"
	taskTranslation modelTask = "translation"
)

type GenerationService struct {
	primary, model, effort  string
	harness                 harness.Adapter
	bindingCurrent          func() bool
	translationInstructions string
	timeout                 time.Duration
	usageSink               func(UsageCall) error
}

func (s *serviceContext) generationService(c AIConfig) *GenerationService {
	return s.taskGenerationService(c, taskChat)
}
func (s *serviceContext) taskGenerationService(c AIConfig, task modelTask) *GenerationService {
	p, models, efforts := c.Primary, c.Models, c.Efforts
	g := &GenerationService{}
	if task == taskTranslation {
		p, models, efforts = c.translationProvider(), c.TranslationModels, c.TranslationEfforts
		if c.TranslationPrompt != nil {
			g.translationInstructions = *c.TranslationPrompt
		}
	}
	g.primary = p
	entry := c.entry(p)
	g.harness = entry.adapter
	if entry.BindingVersion != "" {
		g.bindingCurrent = func() bool { return s.snapshot().entry(p).BindingVersion == entry.BindingVersion }
	}
	g.model = models[p]
	g.effort = efforts[p][g.model]
	return g
}
func (g *GenerationService) validateBinding() error {
	if g.bindingCurrent != nil && !g.bindingCurrent() {
		return fault.New(fault.ErrorConfiguration, "原助手已移除或路径已变化，请重新选择")
	}
	return nil
}
func (g *GenerationService) ValidateInput(_ AIInput, _ bool) error {
	if err := g.validateBinding(); err != nil {
		return err
	}
	if g.harness == nil {
		return fault.New(fault.ErrorConfiguration, "请在设置中选择助手")
	}
	if st := g.harness.Detect(context.Background()); !st.Available {
		return fault.New(fault.ErrorConfiguration, st.Detail)
	}
	return nil
}
func (g *GenerationService) Generate(ctx context.Context, in AIInput, interactive bool, emit func(harness.Event) error) (out AIResult, err error) {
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
	req := harness.Request{Prompt: in.Prompt, SystemPrompt: in.systemPrompt(), Images: in.images(), SourceOnly: in.SourceOnly, Chat: in.Chat != nil, Model: g.model, Effort: g.effort}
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
		level, kind := slog.LevelInfo, fault.Kind("")
		if err != nil {
			level, kind = slog.LevelError, fault.KindOf(err)
		}
		slog.Log(ctx, level, "generation.finish", "attemptId", attemptID, "requestId", requestID(ctx), "provider", g.primary, "durationMs", time.Since(started).Milliseconds(), "errorCode", kind)
	}()
	result, err := trackModelUsage(UsageCall{ID: attemptID, Provider: g.primary}, g.usageSink, emit, func(send func(harness.Event) error) (harness.Result, error) {
		return runAttempt(ctx, g.harness, req, send)
	})
	if err == nil && in.Chat != nil && in.Chat.Agent != nil {
		result, err = in.Chat.Agent.finishDocumentAnswer(ctx, result, emit)
	}
	return AIResult{Provider: g.primary, Text: result.Text, Reasoning: result.Reasoning}, err
}

// Each attempt owns its accumulator. An emit error closes the gate immediately;
// late callbacks cannot escape even if a faulty adapter ignores cancellation.
func runAttempt(ctx context.Context, h harness.Adapter, req harness.Request, emit func(harness.Event) error) (harness.Result, error) {
	child, cancel := context.WithCancel(ctx)
	defer cancel()
	var mu sync.Mutex
	var text strings.Builder
	var reasoning strings.Builder
	var emitErr error
	closed := false
	result, err := h.Stream(child, req, func(e harness.Event) error {
		mu.Lock()
		defer mu.Unlock()
		if closed {
			return fault.New(fault.ErrorProtocol, "生成已结束")
		}
		if emitErr != nil {
			return emitErr
		}
		if child.Err() != nil {
			return child.Err()
		}
		if text.Len()+len(e.Text) > 1<<20 {
			emitErr = fault.New(fault.ErrorLimit, "回答超过 1 MiB 限制")
		} else if reasoning.Len()+len(e.Reasoning) > 1<<20 {
			emitErr = fault.New(fault.ErrorLimit, "思考内容超过 1 MiB 限制")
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
		return harness.Result{}, emitErr
	}
	if ctx.Err() != nil {
		return harness.Result{}, ctx.Err()
	}
	if err != nil {
		return harness.Result{}, err
	}
	if result.FinishReason != "stop" || text.Len() == 0 || result.Text != text.String() {
		return harness.Result{}, fault.New(fault.ErrorProtocol, "完整回答与流式片段或成功终态不一致")
	}
	result.Reasoning = reasoning.String()
	return result, nil
}
