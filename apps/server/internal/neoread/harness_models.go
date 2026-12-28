package neoread

import (
	"context"
	"log/slog"
	"time"

	"neoread.local/server/internal/fault"
	"neoread.local/server/internal/harness"
)

const modelCatalogTTL = 5 * time.Minute
const modelCatalogTimeout = 10 * time.Second

type modelBinding struct {
	provider, version string
}

// A listing is shared while loading, then immutable until expiry. Each
// caller may leave independently. Only the last waiter cancels the CLI.
type modelListing struct {
	done    chan struct{}
	cancel  context.CancelFunc
	waiters int
	expires time.Time
	models  []harness.Model
	err     error
}

func (s *chatService) listModels(ctx context.Context, e harnessEntry, refresh bool) ([]harness.Model, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	key := modelBinding{e.ID, e.BindingVersion}
	s.configMu.Lock()
	if current := s.state.entry(e.ID); current.adapter == nil || current.BindingVersion != e.BindingVersion {
		s.configMu.Unlock()
		return nil, errChanged
	}
	q := s.modelCache[key]
	if q != nil && q.cancel == nil {
		if !refresh && time.Now().Before(q.expires) {
			s.configMu.Unlock()
			s.diagnosticEvent(slog.LevelInfo, "harness.models_cached", "provider", key.provider, "requestId", requestID(ctx))
			return q.models, nil
		}
		q = nil
	}
	if q == nil {
		if s.modelCache == nil {
			s.modelCache = make(map[modelBinding]*modelListing)
		}
		load, cancel := context.WithTimeout(context.WithoutCancel(ctx), modelCatalogTimeout)
		q = &modelListing{done: make(chan struct{}), cancel: cancel}
		s.modelCache[key] = q
		go s.loadModels(load, key, e.adapter, q, refresh)
	}
	q.waiters++
	s.configMu.Unlock()
	select {
	case <-q.done:
		return q.models, q.err
	case <-ctx.Done():
		s.configMu.Lock()
		q.waiters--
		last := q.waiters == 0 && q.cancel != nil
		if last {
			q.cancel()
			if s.modelCache[key] == q {
				delete(s.modelCache, key)
			}
		}
		s.configMu.Unlock()
		if last {
			<-q.done
		}
		return nil, ctx.Err()
	}
}

func (s *chatService) loadModels(ctx context.Context, key modelBinding, adapter harness.Adapter, q *modelListing, refresh bool) {
	started := time.Now()
	models, err := adapter.Models(ctx)
	if err == nil {
		err = ctx.Err()
	}
	level, kind := slog.LevelInfo, fault.Kind("")
	if err != nil {
		level, kind = slog.LevelWarn, fault.KindOf(err)
	}
	s.diagnosticEvent(level, "harness.models_loaded", "provider", key.provider, "requestId", requestID(ctx), "refresh", refresh, "count", len(models), "durationMs", time.Since(started).Milliseconds(), "errorCode", kind)
	s.configMu.Lock()
	defer s.configMu.Unlock()
	q.cancel()
	q.cancel = nil
	q.models, q.err = models, err
	if err == nil && len(models) > 0 {
		q.expires = time.Now().Add(modelCatalogTTL)
	} else if s.modelCache[key] == q {
		delete(s.modelCache, key)
	}
	close(q.done)
}

func (s *chatService) warmModels(ctx context.Context) {
	for _, e := range s.snapshot().Entries {
		if ctx.Err() != nil {
			return
		}
		if e.adapter.Detect(ctx).Available {
			_, _ = s.listModels(ctx, e, false)
		}
	}
}
