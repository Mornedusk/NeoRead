package harness

type Event struct {
	Reasoning  string
	Draft      string
	ResetDraft bool
	KeepDraft  bool
	Text       string
	Metrics    []ModelTokens
}
type Result struct {
	Reasoning    string
	Text         string
	FinishReason string
}

type TokenCounts struct {
	InputTokens           int64  `json:"inputTokens"`
	OutputTokens          int64  `json:"outputTokens"`
	TotalTokens           int64  `json:"totalTokens"`
	CachedInputTokens     *int64 `json:"cachedInputTokens"`
	CacheWriteInputTokens *int64 `json:"cacheWriteInputTokens"`
	ReasoningOutputTokens *int64 `json:"reasoningOutputTokens"`
}
type ModelTokens struct {
	Model  string       `json:"model"`
	Tokens *TokenCounts `json:"tokens"`
}

func validOptional(n *int64) bool { return n == nil || *n >= 0 }
func ValidTokens(t *TokenCounts) bool {
	return t != nil && t.InputTokens >= 0 && t.OutputTokens >= 0 && t.TotalTokens >= 0 && validOptional(t.CachedInputTokens) && validOptional(t.CacheWriteInputTokens) && validOptional(t.ReasoningOutputTokens)
}
