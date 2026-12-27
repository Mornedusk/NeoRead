package harness

import (
	"context"
	"os/exec"
	"path/filepath"
	"slices"
	"sync"
)

type Adapter interface {
	ID() string
	Name() string
	Detect(context.Context) Status
	Models(context.Context) ([]Model, error)
	Stream(context.Context, Request, func(Event) error) (Result, error)
}
type Status struct {
	Available bool   `json:"available"`
	Binary    string `json:"binary"`
	Detail    string `json:"detail"`
}
type Request struct {
	SystemPrompt, Prompt         string
	Images                       [][]byte
	SourceOnly, Chat             bool
	Model, Effort, WorkDirectory string
}

type Model struct {
	Provider         string   `json:"provider"`
	ID               string   `json:"id"`
	Name             string   `json:"name"`
	SupportedEfforts []string `json:"supportedEfforts,omitempty"`
	ContextWindow    int      `json:"contextWindow,omitempty"`
}

// Adapters register once from their own files. Lookups take an immutable
// snapshot, so a running request keeps its adapter across registry changes.
type Registry struct {
	mu      sync.RWMutex
	entries []Adapter
}

var Default Registry

func register(h Adapter) {
	if h.ID() == "" || Default.Get(h.ID()) != nil {
		panic("empty or duplicate harness id: " + h.ID())
	}
	Default.Install(h)
}

// Install replaces or adds an adapter. Calling the returned function restores
// the previous registry snapshot. Overrides are scoped in LIFO order.
func (r *Registry) Install(h Adapter) func() {
	r.mu.Lock()
	defer r.mu.Unlock()
	old := r.entries
	r.entries = slices.Clone(old)
	i := slices.IndexFunc(old, func(other Adapter) bool { return other.ID() == h.ID() })
	if i < 0 {
		r.entries = append(r.entries, h)
	} else {
		r.entries[i] = h
	}
	return func() { r.mu.Lock(); r.entries = old; r.mu.Unlock() }
}

func (r *Registry) All() []Adapter {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return slices.Clone(r.entries)
}

func (r *Registry) Get(id string) Adapter {
	r.mu.RLock()
	defer r.mu.RUnlock()
	for _, h := range r.entries {
		if h.ID() == id {
			return h
		}
	}
	return nil
}

func detectCLI(ctx context.Context, name, local string) Status {
	for _, candidate := range []string{name, local} {
		if candidate == "" || candidate != name && !filepath.IsAbs(candidate) || ctx.Err() != nil {
			continue
		}
		if binary, err := exec.LookPath(candidate); err == nil {
			return Status{true, binary, "已安装"}
		}
	}
	return Status{Detail: "未找到 " + name}
}
