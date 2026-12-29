package neoread

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"neoread.local/server/internal/vision"
)

const enginePath = "/api/local-engine"

func engineServer(t *testing.T, dir string) *Server {
	t.Helper()
	t.Setenv("NEOREAD_ENGINE_DIR", dir)
	t.Setenv("NEOREAD_PADDLE_VL", "")
	t.Setenv("NEOREAD_PADDLE_VL_SLOTS", "")
	return testServer(t)
}

func engineRequest(t *testing.T, s *Server, method, body string, want int) localEngineResponse {
	t.Helper()
	path := enginePath
	if method == "POST" {
		path += "/reprobe"
	}
	w := request(t, s, method, path, strings.NewReader(body))
	if w.Code != want || w.Header().Get("Cache-Control") != "no-store" || strings.Contains(w.Body.String(), "PRIVATE") {
		t.Fatal(w.Code, w.Body.String())
	}
	var snap localEngineResponse
	if want == 200 {
		if err := json.Unmarshal(w.Body.Bytes(), &snap); err != nil || snap.Devices == nil || snap.Warnings == nil || snap.Phase != "stopped" || snap.Active != nil {
			t.Fatal(err, w.Body.String())
		}
	} else if !strings.Contains(w.Body.String(), `"error"`) {
		t.Fatal(w.Body.String())
	}
	return snap
}

func TestLocalEngine(t *testing.T) {
	dir := t.TempDir()
	s := engineServer(t, dir)
	if s.engine.control != s.processing.vision.(*vision.Recognizer) {
		t.Fatal("different engine instances")
	}
	if snap := engineRequest(t, s, "GET", "", 200); snap.PreferenceState != "ok" || snap.Probe != "unconfigured" || snap.DetectedAt != nil || snap.Preference.Device != "auto" {
		t.Fatal(snap)
	}
	engineRequest(t, s, "PUT", defaultEngineJSON+"null", 400)
	engineRequest(t, s, "PUT", `{"device":"PRIVATE","slots":3}`, 400)
	engineRequest(t, s, "POST", " ", 400)
	engineRequest(t, s, "POST", "", 200)
	select {
	case <-s.processing.conversionWake:
	default:
		t.Fatal("no reprobe wake")
	}
	const body = `{"device":"cpu","slots":12}`
	snap := engineRequest(t, s, "PUT", body, 200)
	if snap.SlotSource != "manual" || snap.Effective != (vision.EnginePlan{Device: "cpu", Slots: 12}) || s.processing.conversionSlots() != 12 {
		t.Fatal(snap)
	}
	select {
	case <-s.processing.conversionWake:
	default:
		t.Fatal("no save wake")
	}
	if data, err := os.ReadFile(filepath.Join(dir, "preferences.json")); err != nil || string(data) != body {
		t.Fatal(string(data), err)
	}
	if got := engineRequest(t, engineServer(t, dir), "GET", "", 200); got.Preference != snap.Preference {
		t.Fatal(got)
	}
	if got := engineRequest(t, engineServer(t, t.TempDir()), "GET", "", 200); got.Preference.Device != "auto" {
		t.Fatal(got)
	}
	t.Setenv("NEOREAD_PADDLE_VL", filepath.Join(t.TempDir(), "PRIVATE"))
	if got := engineRequest(t, s, "POST", "", 200); got.Probe != "start_failed" || got.DetectedAt != nil {
		t.Fatal(got)
	}
	s.Close()
	engineRequest(t, s, "GET", "", 503)
	engineRequest(t, s, "PUT", defaultEngineJSON, 503)
	engineRequest(t, s, "POST", "", 503)
}

type engineWithCPUName struct {
	engineControl
	name string
}

func (e engineWithCPUName) Status() vision.EngineStatus {
	status := e.engineControl.Status()
	status.CPUName = e.name
	return status
}

func TestLocalEngineCPUName(t *testing.T) {
	s := engineServer(t, t.TempDir())
	control := s.engine.control
	for _, name := range []string{"Intel(R) Core(TM) i7-12700K", ""} {
		s.engine.control = engineWithCPUName{control, name}
		w := request(t, s, "GET", enginePath, nil)
		var snapshot map[string]any
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &snapshot) != nil || snapshot["cpuName"] != name {
			t.Fatal(w.Code, w.Body.String())
		}
	}
}

func TestLocalEngineBoundaries(t *testing.T) {
	s := engineServer(t, t.TempDir())
	h := s.Handler()
	for _, tc := range []struct {
		host, origin, token string
		want                int
	}{
		{"127.0.0.1", "", "", 401}, {"bad.invalid", "", s.Token, 403}, {"127.0.0.1", "http://bad.invalid", s.Token, 403},
	} {
		r := httptest.NewRequest("GET", "http://"+tc.host+enginePath, nil)
		r.Header.Set("Authorization", "Bearer "+tc.token)
		r.Header.Set("Origin", tc.origin)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != tc.want {
			t.Fatal(w.Code)
		}
	}
	ready := make(chan struct{})
	s.processing.processingReady = ready
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	r := httptest.NewRequestWithContext(ctx, "PUT", "http://127.0.0.1"+enginePath, strings.NewReader(defaultEngineJSON))
	r.Header.Set("Authorization", "Bearer "+s.Token)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Body.Len() != 0 || w.Header().Get("Cache-Control") != "" {
		t.Fatal("crossed recovery barrier")
	}
	engineRequest(t, s, "GET", "", 200)
	close(ready)
	engineRequest(t, s, "PUT", defaultEngineJSON, 200)
}

func TestLocalEngineStorageFailures(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "PRIVATE-DIRECTORY")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "preferences.json")
	if err := os.WriteFile(path, []byte("PRIVATE-CREDENTIAL"), 0600); err != nil {
		t.Fatal(err)
	}
	s := engineServer(t, dir)
	logs, _ := libraryToolTestLogs(t, s)
	s.SetDiagnostics(logs)
	if snap := engineRequest(t, s, "GET", "", 200); snap.PreferenceState != "invalid" || snap.Preference.Device != "auto" {
		t.Fatal(snap)
	}
	if data, _ := os.ReadFile(path); string(data) != "PRIVATE-CREDENTIAL" {
		t.Fatal("automatic overwrite")
	}
	if snap := engineRequest(t, s, "PUT", defaultEngineJSON, 200); snap.PreferenceState != "ok" {
		t.Fatal(snap)
	}
	const device = "gpu-1234567890abcdef"
	snap := engineRequest(t, s, "PUT", `{"device":"`+device+`","slots":3}`, 200)
	if snap.Preference.Device != device || len(snap.Warnings) != 0 {
		t.Fatal(snap)
	}
	var leaked int
	if err := s.Store.DB.QueryRow("SELECT count(*) FROM settings WHERE instr(value, ?) > 0", device).Scan(&leaked); err != nil || leaked != 0 {
		t.Fatal("device preference written to library", err)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(path, 0700); err != nil {
		t.Fatal(err)
	}
	engineRequest(t, s, "PUT", defaultEngineJSON, 500)
	if got := s.engine.control.Status(); got.Preference != snap.Preference || got.Effective != snap.Effective {
		t.Fatal(got)
	}
	unavailable := engineServer(t, dir)
	if got := engineRequest(t, unavailable, "GET", "", 200); got.PreferenceState != "unavailable" {
		t.Fatal(got)
	}
	engineRequest(t, unavailable, "PUT", defaultEngineJSON, 503)
	engineRequest(t, unavailable, "POST", "", 200)
	counts := map[any]int{}
	for _, event := range libraryToolExportedEvents(t, logs, s.Store.Root, "PRIVATE-CREDENTIAL", device, filepath.Base(dir), "preferences.json") {
		counts[event["event"]]++
	}
	if counts["local_engine.preference_load_failed"] != 1 || counts["local_engine.preference_saved"] != 2 || counts["local_engine.preference_save_failed"] != 1 {
		t.Fatal(counts)
	}
}

func TestLocalEngineConcurrentSaves(t *testing.T) {
	dir := t.TempDir()
	s := engineServer(t, dir)
	results := make(chan *httptest.ResponseRecorder, vision.MaxSlots)
	for i := range cap(results) {
		go func() {
			body := fmt.Sprintf(`{"device":"gpu-%016x","slots":%d}`, i, i+1)
			results <- request(t, s, "PUT", enginePath, strings.NewReader(body))
		}()
	}
	for range cap(results) {
		w := <-results
		var snap localEngineResponse
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &snap) != nil || snap.Preference.Device != fmt.Sprintf("gpu-%016x", snap.Preference.Slots-1) {
			t.Fatal(w.Body.String())
		}
	}
	_, pref := loadEnginePreferences(s.Store)
	if pref != s.engine.control.Status().Preference {
		t.Fatal("disk and runtime diverged")
	}
}
