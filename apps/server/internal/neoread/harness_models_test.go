package neoread

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"neoread.local/server/internal/harness"
)

type modelAdapter struct {
	testHarness
	load func(context.Context) ([]harness.Model, error)
}

func (a modelAdapter) Models(ctx context.Context) ([]harness.Model, error) { return a.load(ctx) }

func modelEntry(provider, version string, load func(context.Context) ([]harness.Model, error)) harnessEntry {
	return harnessEntry{ID: provider, BindingVersion: version, adapter: modelAdapter{testHarness{key: provider}, load}}
}

func checkModel(t *testing.T, s *Server, query, want string) {
	t.Helper()
	res := request(t, s, "GET", "/api/ai/models?provider=a"+query, nil)
	var models []harness.Model
	if res.Code != 200 || json.Unmarshal(res.Body.Bytes(), &models) != nil || len(models) != 1 || models[0].Provider != "a" || models[0].Name != want {
		t.Errorf("%s: got %d %s, want %q", query, res.Code, res.Body.String(), want)
	}
}

func TestHarnessModelsCache(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s := NewServer(nil, "test-secret", "")
		var n atomic.Int32
		load := func(context.Context) ([]harness.Model, error) {
			return []harness.Model{{Name: fmt.Sprint(n.Add(1))}}, nil
		}
		s.state.Entries = []harnessEntry{modelEntry("a", "v1", load), modelEntry("b", "v1", load)}
		s.chat.warmModels(t.Context())
		checkModel(t, s, "", "1")
		if n.Load() != 2 {
			t.Fatal("providers shared a cache key or warmup missed")
		}
		checkModel(t, s, "&refresh=1", "3")
		checkModel(t, s, "&bindingVersion=v1", "3")
		time.Sleep(modelCatalogTTL + time.Second)
		checkModel(t, s, "", "4")
		s.state.Entries = []harnessEntry{modelEntry("a", "v2", load)}
		checkModel(t, s, "&bindingVersion=v2", "5")
	})
}

func TestHarnessModelsRetryFailures(t *testing.T) {
	s := NewServer(nil, "test-secret", "")
	var n atomic.Int32
	s.state.Entries = []harnessEntry{modelEntry("a", "v1", func(context.Context) ([]harness.Model, error) {
		switch n.Add(1) {
		case 1:
			return nil, errors.New("unavailable")
		case 2:
			return []harness.Model{{Name: "CLI 默认"}}, errors.New("login required")
		default:
			return []harness.Model{{Name: "recovered"}}, nil
		}
	})}
	if got := request(t, s, "GET", "/api/ai/models?provider=a", nil); got.Code != 502 {
		t.Fatal(got.Code)
	}
	checkModel(t, s, "", "CLI 默认")
	checkModel(t, s, "", "recovered")
	checkModel(t, s, "", "recovered")
	if n.Load() != 3 {
		t.Fatal(n.Load())
	}
}

func TestHarnessModelsInvalidateOnCatalogCommit(t *testing.T) {
	s := freshCatalog(t)
	var n atomic.Int32
	e := modelEntry("a", "v1", func(context.Context) ([]harness.Model, error) {
		return []harness.Model{{Name: fmt.Sprint(n.Add(1))}}, nil
	})
	e.Kind = "agy"
	s.state.Entries = []harnessEntry{e}
	checkModel(t, s, "", "1")
	catalogCall(t, s, "PUT", "/api/ai/config", s.snapshot().etag(), AIConfig{Primary: "a"}, 200)
	checkModel(t, s, "", "2")
}

func TestHarnessModelsLastWaiterStopsLoad(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s := NewServer(nil, "test-secret", "")
		var n atomic.Int32
		s.state.Entries = []harnessEntry{modelEntry("a", "v1", func(ctx context.Context) ([]harness.Model, error) {
			if n.Add(1) == 1 {
				<-ctx.Done()
				return nil, ctx.Err()
			}
			return []harness.Model{{Name: "retry"}}, nil
		})}
		ctx, cancel := context.WithCancel(t.Context())
		go s.chat.warmModels(ctx)
		synctest.Wait()
		cancel()
		synctest.Wait()
		checkModel(t, s, "", "retry")
	})
}

func TestHarnessModelsShareLoadsAndCancelIndependently(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s := NewServer(nil, "test-secret", "")
		release := make(chan struct{})
		var n atomic.Int32
		e := modelEntry("a", "v1", func(ctx context.Context) ([]harness.Model, error) {
			n.Add(1)
			select {
			case <-release:
				return []harness.Model{{Name: "shared"}}, nil
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		})
		s.state.Entries = []harnessEntry{e}
		ctx, cancel := context.WithCancel(t.Context())
		go s.chat.warmModels(ctx)
		synctest.Wait()
		for range 8 {
			go checkModel(t, s, "&refresh=1", "shared")
		}
		synctest.Wait()
		cancel()
		synctest.Wait()
		close(release)
		synctest.Wait()
		checkModel(t, s, "", "shared")
		if n.Load() != 1 {
			t.Fatal(n.Load())
		}
	})
}

func TestHarnessModelsRejectStaleLoad(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s := NewServer(nil, "test-secret", "")
		release := make(chan struct{})
		s.state.Entries = []harnessEntry{modelEntry("a", "v1", func(context.Context) ([]harness.Model, error) {
			<-release
			return []harness.Model{{Name: "stale"}}, nil
		})}
		go func() {
			if res := request(t, s, "GET", "/api/ai/models?provider=a", nil); res.Code != 409 {
				t.Errorf("stale request got %d", res.Code)
			}
		}()
		synctest.Wait()
		s.configMu.Lock()
		s.state.Entries = []harnessEntry{modelEntry("a", "v2", func(context.Context) ([]harness.Model, error) {
			return []harness.Model{{Name: "new"}}, nil
		})}
		s.configMu.Unlock()
		checkModel(t, s, "", "new")
		close(release)
		synctest.Wait()
		checkModel(t, s, "", "new")
	})
}
