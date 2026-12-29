package neoread

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"sync"
	"time"

	"neoread.local/server/internal/vision"
)

type engineControl interface {
	EnsureDetected(context.Context) error
	Reprobe(context.Context) error
	Configure(vision.EnginePreference)
	Status() vision.EngineStatus
	Closed() bool
}

type localEngineService struct {
	*serviceContext
	control     engineControl
	preferences *enginePreferences
	wake        func()
	mu          sync.Mutex // Serialize disk commit, plan publication and snapshot reads.
}

type localEngineResponse struct {
	vision.EngineStatus
	PreferenceState string `json:"preferenceState"`
}

func (s *localEngineService) registerRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/local-engine", s.handle)
	mux.HandleFunc("PUT /api/local-engine", s.handle)
	mux.HandleFunc("POST /api/local-engine/reprobe", s.handle)
}

func (s *localEngineService) handle(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	ctx := r.Context()
	reject := func(code int, message string) {
		if ctx.Err() == nil {
			fail(w, code, message)
		}
	}
	var pref vision.EnginePreference
	var err error
	switch r.Method {
	case http.MethodPut:
		pref, err = decodeEnginePreference(r.Body)
		if err != nil {
			reject(400, errInvalidPreference.Error())
			return
		}
	case http.MethodPost:
		if _, err := io.ReadFull(r.Body, make([]byte, 1)); err != io.EOF {
			reject(400, "无效的请求内容")
			return
		}
	}

	// Never hold the commit lock while joining a hardware probe.
	if r.Method == http.MethodPost {
		err = s.control.Reprobe(ctx)
	} else {
		err = s.control.EnsureDetected(ctx)
	}
	if err != nil {
		reject(503, "服务正在关闭")
		return
	}

	s.mu.Lock()
	if ctx.Err() != nil || s.control.Closed() {
		s.mu.Unlock()
		reject(503, "服务正在关闭")
		return
	}
	if r.Method == http.MethodPut {
		if s.preferences.state == "unavailable" {
			s.mu.Unlock()
			reject(503, "本机引擎设置不可用")
			return
		}
		started := time.Now()
		changed := s.preferences.state != "ok" || s.control.Status().Preference != pref
		if err := s.preferences.save(pref); err != nil {
			s.mu.Unlock()
			s.diagnosticEvent(slog.LevelError, "local_engine.preference_save_failed", "requestId", requestID(ctx), "reasonCode", "write_failed", "durationMs", time.Since(started).Milliseconds(), "changed", false)
			reject(500, "无法保存本机引擎设置")
			return
		}
		// A successful rename must always be published, even after disconnect.
		s.control.Configure(pref)
		s.preferences.state = "ok"
		s.wake()
		s.diagnosticEvent(slog.LevelInfo, "local_engine.preference_saved", "requestId", requestID(ctx), "durationMs", time.Since(started).Milliseconds(), "changed", changed)
	} else if r.Method == http.MethodPost {
		s.wake()
	}
	snapshot := localEngineResponse{EngineStatus: s.control.Status(), PreferenceState: s.preferences.state}
	s.mu.Unlock()
	if ctx.Err() == nil {
		respond(w, 200, snapshot)
	}
}
