package neoread

import (
	"encoding/json"

	"neoread.local/server/internal/diagnostics"
)

type serviceContext struct {
	Store       *Store
	Token       string
	Diagnostics *diagnostics.Store
	*HarnessService
	startupSettings json.RawMessage
}
