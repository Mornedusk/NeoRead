package neoread

import (
	"encoding/json"
)

const defaultDocumentContextTokens = 65536

// A conservative estimate of consumed text, not billable usage. Window capacity
// is obtained separately from provider metadata.
func estimateDocumentTokens(text string) int {
	ascii, other := 0, 0
	for _, r := range text {
		if r < 128 {
			ascii++
		} else {
			other++
		}
	}
	return (ascii+2)/3 + other
}
func (s *chatService) documentContextOverride() int {
	var body string
	var settings struct {
		DocumentContextTokens int `json:"documentContextTokens"`
	}
	if s.Store.DB.QueryRow("SELECT value FROM settings WHERE key='neoread'").Scan(&body) == nil {
		_ = json.Unmarshal([]byte(body), &settings)
	}
	if settings.DocumentContextTokens < 8192 || settings.DocumentContextTokens > 1048576 {
		return 0
	}
	return settings.DocumentContextTokens
}

// Reserve one quarter for instructions, previous conversation, tool envelopes,
// and output. Callers subtract their actual prompt estimate as well.
func documentSourceBudget(contextTokens int) int { return contextTokens * 3 / 4 }

func validContextWindow(n int) int {
	if n >= 1024 && n <= 32<<20 {
		return n
	}
	return 0
}
func resolveDocumentContext(reported, override int, source string) (int, string) {
	reported = validContextWindow(reported)
	if reported > 0 {
		if override > 0 && override < reported {
			return override, "manual_cap+" + source
		}
		return reported, source
	}
	if override > 0 {
		return override, "manual"
	}
	return defaultDocumentContextTokens, "fallback_estimate"
}
