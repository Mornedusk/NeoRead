package neoread

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"

	"neoread.local/server/internal/diagnostics"
	"neoread.local/server/internal/runtimeenv"
	"neoread.local/server/internal/vision"
)

// Server assembles the domain services and owns the HTTP boundary. Services
// depend only on their collaborators and never retain a reference to Server.
type Server struct {
	*documentAccess
	Web         string
	engine      *localEngineService
	model       *modelService
	processing  *processingService
	translation *translationService
	chat        *chatService
	annotation  *annotationService
	library     *libraryService
}

func NewServer(store *Store, token, web string) *Server {
	base := &serviceContext{Store: store, Token: token, HarnessService: newHarnessService(store, os.Getenv("NEOREAD_HARNESS_DIR"))}
	docs := &documentAccess{serviceContext: base}
	queue := &processingQueue{serviceContext: base, active: make(map[string]*documentTask)}
	feed := &translationFeed{}
	library := &libraryService{documentAccess: docs, queue: queue}
	marks := &annotationService{documentAccess: docs}
	translation := &translationService{documentAccess: docs, queue: queue, feed: feed, annotation: marks, library: library}
	processing := &processingService{conversionWake: make(chan struct{}, 1), layoutWake: make(chan struct{}, 1), documentAccess: docs, queue: queue, translation: translation}
	resolver := &modelResolver{serviceContext: base}
	processing.resolveLocalModel = resolver.resolveLocalModel
	recognizer := vision.New(resolver.visionWeights, base.diagnosticEvent)
	preferences, pref := loadEnginePreferences(store)
	recognizer.Configure(pref)
	processing.vision = recognizer
	engine := &localEngineService{
		serviceContext: base, control: recognizer, preferences: preferences,
		wake: func() { signalWork(processing.conversionWake) },
	}
	model := &modelService{modelResolver: resolver, weightsChanged: processing.refreshWeights}
	chat := &chatService{documentAccess: docs, library: library, queue: queue, documentCorpus: processing.documentCorpus}
	return &Server{
		documentAccess: docs, Web: web,
		engine: engine, model: model, processing: processing, translation: translation,
		chat: chat, annotation: marks, library: library,
	}
}

// Preferences are loaded before the startup diagnostic store is attached.
func (s *Server) SetDiagnostics(store *diagnostics.Store) {
	s.serviceContext.SetDiagnostics(store)
	if store != nil && s.engine.preferences.loadFailure != "" {
		s.diagnosticEvent(slog.LevelWarn, "local_engine.preference_load_failed", "reasonCode", s.engine.preferences.loadFailure)
		s.engine.preferences.loadFailure = ""
	}
}

func id() string { b := make([]byte, 16); _, _ = rand.Read(b); return hex.EncodeToString(b) }
func respond(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
func fail(w http.ResponseWriter, status int, message string) {
	if out, ok := w.(*diagnosticResponse); ok {
		// UI explanations can contain private titles or bare hostnames.
		out.server.diagnosticEvent(slog.LevelError, "http.failure", "requestId", out.requestID, "status", status, "errorCode", fmt.Sprintf("http_%d", status))
	}
	respond(w, status, map[string]string{"error": message})
}
func decode(w http.ResponseWriter, r *http.Request, v any) bool {
	r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
	d := json.NewDecoder(r.Body)
	d.DisallowUnknownFields()
	if err := d.Decode(v); err != nil {
		fail(w, 400, "无效的请求内容")
		return false
	}
	return true
}
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	if runtimeenv.Default.Enabled() {
		mux.HandleFunc("POST /api/desktop-runtime/{stage}", func(w http.ResponseWriter, r *http.Request) {
			var values map[string]*string
			if !decode(w, r, &values) {
				return
			}
			stage := r.PathValue("stage")
			if err := runtimeenv.Default.Apply(stage, values); err != nil {
				fail(w, 400, "无效或重复的启动环境配置")
				return
			}
			s.diagnosticEvent(slog.LevelInfo, "startup.runtime_ready", "phase", stage)
			respond(w, 200, map[string]bool{"ready": true})
		})
	}
	mux.HandleFunc("POST /api/diagnostics/events", s.recordDiagnostic)
	mux.HandleFunc("GET /api/diagnostics/export", s.exportDiagnostics)
	mux.HandleFunc("GET /api/health", func(w http.ResponseWriter, r *http.Request) { respond(w, 200, map[string]string{"status": "ok"}) })
	s.registerSettings(mux)
	s.model.registerRoutes(mux)
	s.engine.registerRoutes(mux)
	s.processing.registerRoutes(mux)
	s.translation.registerRoutes(mux)
	s.chat.registerRoutes(mux)
	s.annotation.registerRoutes(mux)
	s.library.registerRoutes(mux)
	if s.Web != "" {
		mux.Handle("/", webAssets(s.Web))
	}
	return s.diagnosticHTTP(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host, _, err := net.SplitHostPort(r.Host)
		if err != nil {
			host = r.Host
		}
		if host != "127.0.0.1" && host != "localhost" {
			fail(w, 403, "invalid host")
			return
		}
		if origin := r.Header.Get("Origin"); origin != "" {
			u, e := url.Parse(origin)
			if e != nil || u.Scheme != "http" || (u.Host != r.Host && u.Host != "127.0.0.1:5173") {
				fail(w, 403, "invalid origin")
				return
			}
		}
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Content-Security-Policy", "default-src 'self'; script-src 'self' blob: 'unsafe-inline'; style-src 'self' blob: 'unsafe-inline'; img-src 'self' blob: data:; font-src 'self' data: blob:; frame-src 'self' blob:; worker-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'self'")
		if strings.HasPrefix(r.URL.Path, "/api/") && r.URL.Path != "/api/health" {
			provided := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
			if subtle.ConstantTimeCompare([]byte(provided), []byte(s.Token)) != 1 {
				fail(w, 401, "请使用启动时提供的 NeoRead 地址")
				return
			}
		}
		// Recovery may update queued jobs. Keep mutations from racing recovery;
		// local reads and independent environment delivery remain available.
		if s.processing.processingReady != nil && r.Method != http.MethodGet && r.Method != http.MethodHead && strings.HasPrefix(r.URL.Path, "/api/") &&
			r.URL.Path != "/api/reading-focus" && r.URL.Path != "/api/settings" && r.URL.Path != "/api/health" &&
			r.URL.Path != "/api/diagnostics/events" && !strings.HasPrefix(r.URL.Path, "/api/desktop-runtime/") {
			select {
			case <-s.processing.processingReady:
			case <-r.Context().Done():
				return
			}
		}
		mux.ServeHTTP(w, r)
	}))
}

func (s *Server) StartProcessing(ctx context.Context) func() {
	return s.processing.start(ctx, s.chat.warmModels, s.library.classificationWorker, s.library.metadataWorker, s.library.paperRefreshWorker)
}

func (s *Server) Close() {
	s.processing.close()
	s.model.downloads.close()
}
