package neoread

import (
	"context"
	"sync"
)

const (
	stageLayout      = "layout"
	stageVision      = "vision"
	stageTranslation = "translation"
)

type stageKey struct{ doc, stage string }

// Claims register before releasing the document lock. Detach the whole set
// before canceling so cleanup can never remove a subsequent generation.
type stageRegistry struct {
	mu     sync.Mutex
	leases map[stageKey]map[context.Context]context.CancelFunc
}

func (r *stageRegistry) register(doc, stage string, parent context.Context) (context.Context, func()) {
	ctx, cancel := context.WithCancel(parent)
	key := stageKey{doc, stage}
	r.mu.Lock()
	if r.leases == nil {
		r.leases = make(map[stageKey]map[context.Context]context.CancelFunc)
	}
	if r.leases[key] == nil {
		r.leases[key] = make(map[context.Context]context.CancelFunc)
	}
	r.leases[key][ctx] = cancel
	r.mu.Unlock()
	return ctx, func() {
		r.mu.Lock()
		delete(r.leases[key], ctx)
		if len(r.leases[key]) == 0 {
			delete(r.leases, key)
		}
		r.mu.Unlock()
		cancel()
	}
}

func (r *stageRegistry) cancel(doc, stage string) int {
	key := stageKey{doc, stage}
	r.mu.Lock()
	leases := r.leases[key]
	delete(r.leases, key)
	r.mu.Unlock()
	for _, cancel := range leases {
		cancel()
	}
	return len(leases)
}
