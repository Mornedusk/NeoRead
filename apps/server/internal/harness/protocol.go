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

// Input includes cache tokens, output includes reasoning. Subsets are not added twice.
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

// Claude and dsh report uncached input separately from cache reads and writes.
func countsWithCache(input, output, read, write *int64) *TokenCounts {
	if input == nil || output == nil || *input < 0 || !validOptional(read) || !validOptional(write) {
		return nil
	}
	n := *input
	if read != nil {
		n += *read
	}
	if write != nil {
		n += *write
	}
	return &TokenCounts{InputTokens: n, OutputTokens: *output, TotalTokens: n + *output, CachedInputTokens: read, CacheWriteInputTokens: write}
}

// Add leaves earlier usage snapshots unchanged, including their optional counts.
func (t *TokenCounts) Add(step TokenCounts) {
	t.InputTokens += step.InputTokens
	t.OutputTokens += step.OutputTokens
	t.TotalTokens += step.TotalTokens
	t.CachedInputTokens = sumOptional(t.CachedInputTokens, step.CachedInputTokens)
	t.CacheWriteInputTokens = sumOptional(t.CacheWriteInputTokens, step.CacheWriteInputTokens)
	t.ReasoningOutputTokens = sumOptional(t.ReasoningOutputTokens, step.ReasoningOutputTokens)
}

func sumOptional(a, b *int64) *int64 {
	if b == nil {
		return a
	}
	if a == nil {
		return new(*b)
	}
	return new(*a + *b)
}
