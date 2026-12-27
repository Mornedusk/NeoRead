package neoread

import (
	"encoding/json"
	"sync"

	"neoread.local/server/internal/diagnostics"
)

type serviceContext struct {
	Store           *Store
	Token           string
	Diagnostics     *diagnostics.Store
	configMu        sync.Mutex
	startupSettings json.RawMessage
}
