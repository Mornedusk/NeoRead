package vision

import (
	"context"
	"errors"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestPaddleVLClose(t *testing.T) {
	s := New(nil, nil)
	if s.runtime.current != nil {
		t.Fatal("started without recognition request")
	}
	s.Close()
	if _, err := s.RecognizeText(t.Context(), nil, nil); err != context.Canceled {
		t.Fatal(err)
	}
}

func TestPaddleCommand(t *testing.T) {
	dir := t.TempDir()
	weights := Weights{t.TempDir(), "model.gguf", "projection.gguf"}
	cmd := paddleCommand(dir, weights, "1234", "key", slotPlan{slots: 4, device: "Vulkan1"})
	if cmd.Dir != dir || cmd.Path != filepath.Join(dir, "llama-server.exe") || cmd.Args[2] != filepath.Join(weights.Directory, weights.Model) || cmd.Args[4] != filepath.Join(weights.Directory, weights.Projection) {
		t.Fatal(cmd)
	}
}

func TestPlans(t *testing.T) {
	igpu := "  Vulkan0: AMD Radeon(TM) 610M (16280 MiB, 15466 MiB free)"
	for input, want := range map[string]int{
		"Available devices:": 1, igpu: 2,
		"Available devices:\r\n  Vulkan0: NVIDIA GeForce RTX 4060 (7956 MiB, 7188 MiB free)\r\n": 8,
		igpu + "\n Vulkan1: NVIDIA GeForce RTX 5070 Laptop GPU (7802 MiB, 7034 MiB free)":        8,
		igpu + "\n Vulkan1: AMD Radeon RX 6500 XT (4096 MiB, 3100 MiB free)":                     4,
		"Vulkan0: Intel(R) Iris Graphics (12000 MiB, 9000 MiB free)":                             2,
		"Vulkan0: Intel(R) Arc(TM) A770 Graphics (16000 MiB, 3000 MiB free)":                     8,
		"Vulkan0: NVIDIA GTX (2048 MiB, 1900 MiB free)":                                          2,
	} {
		devices, ok := parseDevices(input)
		if n := resolvePlan(devices, EnginePreference{Device: "auto"}, "").plan.slots; !ok || n != want {
			t.Errorf("%q: %d", input, n)
		}
	}
	t.Setenv("NEOREAD_PADDLE_VL", "")
	r := New(nil, nil)
	defer r.Close()
	for value, want := range map[string]int{"0": 1, "13": 1, "-1": 1, "+4": 1, "4x": 1, "12": 12, "3": 3} {
		t.Setenv("NEOREAD_PADDLE_VL_SLOTS", value)
		if got := r.Slots(); got != want {
			t.Fatal(value, got)
		}
	}
}

func TestEngine(t *testing.T) {
	exe := filepath.Join(t.TempDir(), "llama-server.exe")
	build := exec.CommandContext(t.Context(), "go", "build", "-o", exe, "./testdata/slot.go")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatal(err, string(out))
	}
	setup := func(t *testing.T, slots string, barrier string) (*Recognizer, context.Context, string) {
		dir := t.TempDir()
		if err := os.Link(exe, filepath.Join(dir, "llama-server.exe")); err != nil {
			t.Fatal(err)
		}
		t.Setenv("NEOREAD_PADDLE_VL", dir)
		t.Setenv("NEOREAD_PADDLE_VL_SLOTS", slots)
		t.Setenv("BARRIER", barrier)
		ctx, cancel := context.WithTimeout(t.Context(), 12*time.Second)
		t.Cleanup(cancel)
		r := New(func() (Weights, error) { return Weights{dir, "fake", "fake"}, nil }, nil)
		t.Cleanup(r.Close)
		return r, ctx, dir
	}
	waitFile := func(t *testing.T, ctx context.Context, dir, name string) {
		for {
			if _, err := os.Stat(filepath.Join(dir, name)); err == nil {
				return
			}
			select {
			case <-ctx.Done():
				t.Fatal("timed out waiting for", name)
			case <-time.After(10 * time.Millisecond):
			}
		}
	}
	resume := func(t *testing.T, dir string) {
		if err := os.WriteFile(filepath.Join(dir, "resume"), nil, 0600); err != nil {
			t.Fatal(err)
		}
	}
	starts := func(t *testing.T, dir, want string) {
		data, err := os.ReadFile(filepath.Join(dir, "starts"))
		if err != nil || strings.Join(strings.Fields(string(data)), ",") != want {
			t.Fatal(string(data), err)
		}
	}
	probeLog := func(t *testing.T, r *Recognizer) func(slog.Level, string, string, slotPlan) {
		events := make(chan map[string]any, 4)
		r.runtime.log = func(level slog.Level, event string, attrs ...any) {
			if event == "paddle_vl.probe" {
				fields := map[string]any{"level": level}
				for i := 0; i < len(attrs); i += 2 {
					fields[attrs[i].(string)] = attrs[i+1]
				}
				select {
				case events <- fields:
				default:
					t.Error("too many probe events")
				}
			}
		}
		t.Cleanup(func() {
			if len(events) != 0 {
				t.Error("unexpected probe event", <-events)
			}
		})
		return func(level slog.Level, outcome, reason string, plan slotPlan) {
			t.Helper()
			select {
			case f := <-events:
				ms, ok := f["durationMs"].(int64)
				if !ok || ms < 0 || f["level"] != level || f["outcome"] != outcome || f["reasonCode"] != reason ||
					f["device"] != plan.device || f["slots"] != plan.slots || reason == "exit_error" && f["exitCode"] != 17 {
					t.Fatal(f)
				}
			default:
				t.Fatal("missing probe event")
			}
		}
	}
	listings := func(t *testing.T, dir, want string) {
		t.Helper()
		if data, err := os.ReadFile(filepath.Join(dir, "listings")); err != nil || string(data) != want {
			t.Fatal("listings", string(data), err)
		}
	}
	currentPlan := func(r *Recognizer) slotPlan {
		r.Slots()
		p := r.runtime
		p.stateMu.Lock()
		defer p.stateMu.Unlock()
		return p.effective
	}
	listed, _ := parseDevices("Vulkan1: NVIDIA RTX (7802 MiB, 7034 MiB free)")
	gpu := slotPlan{slots: 8, device: "Vulkan1", id: listed[0].ID}
	t.Run("settings_and_demand_share_detection", func(t *testing.T) {
		t.Setenv("FIRST_LISTING", "block")
		r, ctx, dir := setup(t, "", "")
		one, cancel := context.WithCancel(ctx)
		defer cancel()
		first := make(chan error, 1)
		go func() { first <- r.EnsureDetected(one) }()
		waitFile(t, ctx, dir, "listings")
		cancel()
		if err := <-first; err != context.Canceled || !r.Status().Probing {
			t.Fatal(err, r.Status())
		}
		joined, results := make(chan struct{}, 16), make(chan error, 16)
		for range cap(results) {
			go func() { results <- r.Reprobe(waitingContext{ctx, joined}) }()
		}
		for range cap(results) {
			select {
			case <-joined:
			case <-ctx.Done():
				t.Fatal(ctx.Err())
			}
		}
		r.Configure(EnginePreference{Device: "cpu", Slots: 3})
		resume(t, dir)
		for range cap(results) {
			if err := <-results; err != nil {
				t.Fatal(err)
			}
		}
		s := r.Status()
		if s.Phase != "stopped" || s.Active != nil || s.Probe != "ok" || s.Effective != (EnginePlan{"cpu", 3}) || len(s.Devices) != 2 || s.DetectedAt == nil {
			t.Fatal(s)
		}
		listings(t, dir, "x")
		s.Devices[0].Name = "mutated"
		*s.DetectedAt = time.Time{}
		t.Setenv("NEOREAD_PADDLE_VL", t.TempDir())
		if err := r.Reprobe(ctx); err != nil {
			t.Fatal(err)
		}
		s = r.Status()
		if s.Probe != "start_failed" || s.DetectedAt.IsZero() || s.Devices[0].Name == "mutated" || r.Slots() != 3 {
			t.Fatal(s)
		}
		t.Setenv("NEOREAD_PADDLE_VL", dir)
		if err := r.EnsureDetected(ctx); err != nil || r.Status().Probe != "start_failed" {
			t.Fatal(err)
		}
		if err := r.Reprobe(ctx); err != nil || r.Status().Probe != "ok" {
			t.Fatal(err)
		}
		listings(t, dir, "xx")
	})
	t.Run("missing_device_recovers", func(t *testing.T) {
		t.Setenv("FIRST_LISTING", "cpu")
		r, ctx, _ := setup(t, "04", "")
		r.Configure(EnginePreference{Device: gpu.id})
		if r.Slots() != 1 || strings.Join(r.Status().Warnings, ",") != "device_missing,invalid_env_slots" {
			t.Fatal(r.Status())
		}
		if err := r.Reprobe(ctx); err != nil || r.Slots() != 8 || strings.Join(r.Status().Warnings, ",") != "invalid_env_slots" {
			t.Fatal(err, r.Status())
		}
	})
	t.Run("stale_failure_during_reap", func(t *testing.T) {
		t.Setenv("FAIL_MULTI", "1")
		r, ctx, dir := setup(t, "", "")
		r.runtime.log = func(_ slog.Level, event string, attrs ...any) {
			if event == "paddle_vl.stopped" {
				r.Configure(EnginePreference{Device: "cpu", Slots: 1})
			}
		}
		if _, err := r.RecognizeText(ctx, nil, nil); err != nil {
			t.Fatal(err)
		}
		if s := r.Status(); s.Effective != cpuPlan().public() || len(s.Warnings) > 0 || s.Active == nil || *s.Active != s.Effective {
			t.Fatal(s)
		}
		starts(t, dir, "8,1")
	})
	t.Run("one_gpu_slot_falls_back", func(t *testing.T) {
		t.Setenv("FAIL_GPU", "1")
		r, ctx, dir := setup(t, "1", "")
		if _, err := r.RecognizeText(ctx, nil, nil); err != nil {
			t.Fatal(err)
		}
		s := r.Status()
		if s.Requested.Device != gpu.id || s.Effective.Device != "cpu" || strings.Join(s.Warnings, ",") != "launch_downgrade" {
			t.Fatal(s)
		}
		r.Configure(EnginePreference{Device: "auto", Slots: 3})
		if r.Status().Phase != "ready" || r.Status().Effective != s.Effective {
			t.Fatal(r.Status())
		}
		if err := r.Reprobe(ctx); err != nil || r.Status().Effective != s.Requested {
			t.Fatal(err, r.Status())
		}
		starts(t, dir, "1,1")
	})
	t.Run("switch_during_lease", func(t *testing.T) {
		r, ctx, dir := setup(t, "", "")
		_, release, err := r.lease(ctx)
		if err != nil {
			t.Fatal(err)
		}
		r.Configure(EnginePreference{Device: gpu.id, Slots: 8})
		if err := r.Reprobe(ctx); err != nil || r.Status().Phase != "ready" {
			t.Fatal(err, r.Status())
		}
		r.Configure(EnginePreference{Device: "cpu"})
		r.RefreshWeights("other")
		r.Configure(EnginePreference{Device: "cpu", Slots: 3})
		if s := r.Status(); s.Phase != "draining" || s.Active == nil || s.Active.Device != gpu.id || s.InFlight != 1 || s.Effective != (EnginePlan{"cpu", 3}) {
			t.Fatal(s)
		}
		starts(t, dir, "8")
		release()
		if _, err := r.RecognizeText(ctx, nil, nil); err != nil {
			t.Fatal(err)
		}
		starts(t, dir, "8,3")
	})
	t.Run("probe_late_configuration", func(t *testing.T) {
		r, _, dir := setup(t, "3", "")
		check := probeLog(t, r)
		t.Setenv("NEOREAD_PADDLE_VL", "")
		if plan := currentPlan(r); plan != (slotPlan{slots: 3, device: "none", id: "cpu"}) {
			t.Fatal(plan)
		}
		t.Setenv("NEOREAD_PADDLE_VL", dir)
		want := slotPlan{slots: 3, device: "Vulkan1", id: gpu.id}
		if plan := currentPlan(r); plan != want {
			t.Fatal(plan)
		}
		check(slog.LevelInfo, "gpu", "", want)
		listings(t, dir, "x")
	})
	t.Run("probe_cpu", func(t *testing.T) {
		t.Setenv("FIRST_LISTING", "cpu")
		r, _, dir := setup(t, "", "")
		check := probeLog(t, r)
		for range 3 {
			if plan := currentPlan(r); plan != cpuPlan() {
				t.Fatal(plan)
			}
		}
		check(slog.LevelInfo, "cpu", "", cpuPlan())
		listings(t, dir, "x")
	})
	t.Run("probe_shared_with_startup", func(t *testing.T) {
		t.Setenv("FIRST_LISTING", "block")
		r, ctx, dir := setup(t, "", "")
		check := probeLog(t, r)
		done := make(chan error, 1)
		go func() { _, err := r.RecognizeText(ctx, nil, nil); done <- err }()
		waitFile(t, ctx, dir, "listings")
		results := make(chan int, 16)
		for range cap(results) {
			go func() { results <- r.Slots() }()
		}
		resume(t, dir)
		for range cap(results) {
			if got := <-results; got != gpu.slots {
				t.Fatal(got)
			}
		}
		if err := <-done; err != nil {
			t.Fatal(err)
		}
		check(slog.LevelInfo, "gpu", "", gpu)
		listings(t, dir, "x")
		starts(t, dir, "8")
	})
	for _, reason := range []string{"timeout", "exit_error", "start_failed", "invalid_output"} {
		t.Run("probe_"+reason, func(t *testing.T) {
			r, ctx, dir := setup(t, "", "")
			p := r.runtime
			check := probeLog(t, r)
			want := "xx"
			switch reason {
			case "timeout":
				t.Setenv("FIRST_LISTING", "block")
				p.probeTimeout = time.Second
			case "exit_error", "invalid_output":
				t.Setenv("FIRST_LISTING", reason)
			case "start_failed":
				t.Setenv("NEOREAD_PADDLE_VL", t.TempDir())
				want = "x"
			}
			if r.Slots() != 1 || !p.retryAt.After(time.Now()) {
				t.Fatal("missing temporary fallback")
			}
			check(slog.LevelWarn, "failed", reason, cpuPlan())
			t.Setenv("NEOREAD_PADDLE_VL", dir)
			if _, err := r.RecognizeText(ctx, nil, nil); err != nil {
				t.Fatal(err)
			}
			starts(t, dir, "1")
			// Expire the cooldown with the CPU process still resident.
			p.retryAt = time.Now().Add(-time.Second)
			if plan := currentPlan(r); plan != gpu {
				t.Fatal(plan)
			}
			check(slog.LevelInfo, "gpu", "", gpu)
			if _, err := r.RecognizeText(ctx, nil, nil); err != nil {
				t.Fatal(err)
			}
			starts(t, dir, "1,8")
			listings(t, dir, want)
		})
	}
	t.Run("probe_close", func(t *testing.T) {
		t.Setenv("FIRST_LISTING", "block")
		r, ctx, dir := setup(t, "", "")
		check := probeLog(t, r)
		done := make(chan int, 1)
		go func() { done <- r.Slots() }()
		waitFile(t, ctx, dir, "listings")
		start := time.Now()
		r.Close()
		if <-done != 1 || time.Since(start) > 2*time.Second {
			t.Fatal("probe did not stop promptly")
		}
		check(slog.LevelWarn, "failed", "canceled", cpuPlan())
		listings(t, dir, "x")
	})
	t.Run("downgrade", func(t *testing.T) {
		t.Setenv("FAIL_MULTI", "1")
		r, ctx, dir := setup(t, "12", "")
		if r.Slots() != 12 {
			t.Fatal(r.Slots())
		}
		if _, err := r.RecognizeText(ctx, nil, nil); err != nil {
			t.Fatal(err)
		}
		starts(t, dir, "12,8,4,2,1")
		for n, want := range map[string]string{"8": "Vulkan1 99", "4": "Vulkan1 99", "2": "Vulkan1 99", "1": "none 0"} {
			got, err := os.ReadFile(filepath.Join(dir, "device-"+n))
			if err != nil || string(got) != want {
				t.Fatal(n, string(got), err)
			}
		}
		if r.Slots() != 1 {
			t.Fatal(r.Slots())
		}
	})
	t.Run("formula", func(t *testing.T) {
		r, ctx, dir := setup(t, "8", "1")
		crop := numberedFormula(t)
		results := make(chan error, 8)
		for range 8 {
			go func() {
				got, err := r.RecognizeFormula(ctx, crop, "", true, nil)
				if err == nil && !strings.Contains(got, "\\tag*{(7.1)}") {
					err = errors.New(got)
				}
				results <- err
			}()
		}
		waitFile(t, ctx, dir, "full")
		r.Configure(EnginePreference{Device: "cpu"})
		if s := r.Status(); s.Phase != "draining" || s.InFlight != 8 {
			t.Fatal(s)
		}
		resume(t, dir)
		for range 8 {
			if err := <-results; err != nil {
				t.Fatal(err)
			}
		}
		starts(t, dir, "8")
	})
	for _, mode := range []string{"cancel", "timeout", "loop", "refresh", "close"} {
		t.Run(mode, func(t *testing.T) {
			r, ctx, dir := setup(t, "4", "1")
			healthy := make(chan error, 3)
			for range 3 {
				go func() { _, err := r.RecognizeText(ctx, nil, nil); healthy <- err }()
			}
			one, cancel := context.WithCancel(ctx)
			defer cancel()
			if mode == "timeout" {
				var stop context.CancelFunc
				one, stop = context.WithTimeout(one, 2*time.Second)
				defer stop()
			}
			special := make(chan error, 1)
			go func() { _, err := r.RecognizeText(one, []byte(mode), nil); special <- err }()
			waitFile(t, ctx, dir, "full")
			queued, stop := context.WithTimeout(ctx, 40*time.Millisecond)
			defer stop()
			if _, err := r.RecognizeText(queued, nil, func() { t.Error("overbooked") }); err != context.DeadlineExceeded {
				t.Fatal(err)
			}
			switch mode {
			case "cancel":
				cancel()
			case "refresh":
				r.RefreshWeights("new")
				waiting, stop := context.WithTimeout(ctx, 50*time.Millisecond)
				defer stop()
				if _, err := r.RecognizeText(waiting, nil, nil); err != context.DeadlineExceeded {
					t.Fatal(err)
				}
				starts(t, dir, "4")
				resume(t, dir)
			case "close":
				r.Close()
			case "loop":
				resume(t, dir)
			}

			err := <-special
			switch mode {
			case "loop":
				if ErrorCode(err) != "repetition" {
					t.Fatal(err)
				}
			case "timeout":
				if err != context.DeadlineExceeded {
					t.Fatal(err)
				}
			case "refresh":
				if err != nil {
					t.Fatal(err)
				}
			default:
				if err != context.Canceled {
					t.Fatal(err)
				}
			}
			if mode == "timeout" || mode == "cancel" {
				resume(t, dir)
			}
			for range 3 {
				err := <-healthy
				if mode == "close" {
					if err != context.Canceled {
						t.Fatal(err)
					}
				} else if err != nil {
					t.Fatal(err)
				}
			}
			if mode == "close" {
				starts(t, dir, "4")
				return
			}
			m := &Metrics{}
			_, _ = r.RecognizeTable(WithMetrics(ctx, m), nil, nil)
			if m.MaxTokens != 3072 {
				t.Fatal(m)
			}
			if mode == "refresh" {
				starts(t, dir, "4,4")
			} else {
				starts(t, dir, "4")
			}
		})
	}
	t.Run("idle", func(t *testing.T) {
		r, ctx, dir := setup(t, "1", "1")
		if r.runtime.idleDelay != 5*time.Minute {
			t.Fatal("idle delay")
		}
		r.runtime.idleDelay = 100 * time.Millisecond
		done := make(chan error, 1)
		go func() { _, err := r.RecognizeText(ctx, nil, nil); done <- err }()
		waitFile(t, ctx, dir, "full")
		p := r.runtime
		p.stateMu.Lock()
		g := p.current
		p.stateMu.Unlock()
		select {
		case <-g.retired:
			t.Fatal("premature eviction")
		case <-time.After(200 * time.Millisecond):
		}
		resume(t, dir)
		if err := <-done; err != nil {
			t.Fatal(err)
		}
		select {
		case <-g.done:
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		}
	})

	for _, mode := range []string{"healthy_500", "stale_probe", "dead_timeout"} {
		t.Run(mode, func(t *testing.T) {
			r, ctx, dir := setup(t, "4", "")
			r.runtime.budget = func(prompt string, number bool) (int, time.Duration) {
				limit, _ := budget(prompt, number)
				return limit, 300 * time.Millisecond
			}
			request := func(input string) error { _, err := r.RecognizeText(ctx, []byte(input), nil); return err }
			if err := request(""); err != nil {
				t.Fatal(err)
			}
			mark := func(name string) {
				if err := os.WriteFile(filepath.Join(dir, name), nil, 0600); err != nil {
					t.Fatal(err)
				}
			}
			clear := func(name string) {
				if err := os.Remove(filepath.Join(dir, name)); err != nil {
					t.Fatal(err)
				}
			}
			mark("check")
			mark("hold")
			if mode != "healthy_500" {
				mark("dead")
			}
			input, code := "fail", "transport"
			if mode == "dead_timeout" {
				input, code = "hang", "timeout"
			}
			for range 2 {
				if err := request("fail"); ErrorCode(err) != "transport" {
					t.Fatal(err)
				}
			}
			if err := request(""); err != nil {
				t.Fatal(err)
			}
			// Three simultaneous failures must produce just one health request.
			results := make(chan error, 3)
			for range 3 {
				go func() { results <- request(input) }()
			}
			for range 2 {
				if err := <-results; ErrorCode(err) != code {
					t.Fatal(err)
				}
			}
			for {
				data, _ := os.ReadFile(filepath.Join(dir, "probes"))
				if len(data) > 0 {
					break
				}
				select {
				case <-ctx.Done():
					t.Fatal(ctx.Err())
				case <-time.After(5 * time.Millisecond):
				}
			}
			// Failures while the probe is blocked must never start a second probe.
			for range 3 {
				if err := request("fail"); ErrorCode(err) != "transport" {
					t.Fatal(err)
				}
			}
			if mode == "stale_probe" {
				if err := request(""); err != nil {
					t.Fatal(err)
				}
			}
			clear("hold")
			if err := <-results; ErrorCode(err) != code {
				t.Fatal(err)
			}
			clear("check")
			if data, err := os.ReadFile(filepath.Join(dir, "probes")); err != nil || string(data) != "x" {
				t.Fatal(string(data), err)
			}
			if err := request(""); err != nil {
				t.Fatal(err)
			}
			if mode == "dead_timeout" {
				starts(t, dir, "4,4")
			} else {
				starts(t, dir, "4")
			}
		})
	}

	t.Run("startup_and_exit", func(t *testing.T) {
		r, ctx, dir := setup(t, "2", "")
		p := r.runtime
		entered, proceed := make(chan struct{}, 1), make(chan struct{})
		p.resolve = func() (Weights, error) {
			select {
			case entered <- struct{}{}:
			case <-ctx.Done():
			}
			select {
			case <-proceed:
			case <-ctx.Done():
			}
			return Weights{dir, "fake", "fake"}, nil
		}
		first, cancel := context.WithCancel(ctx)
		defer cancel()
		result := make(chan error, 1)
		go func() { _, err := r.RecognizeText(first, nil, nil); result <- err }()
		select {
		case <-entered:
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		}
		cancel()
		select {
		case err := <-result:
			if err != context.Canceled {
				t.Fatal(err)
			}
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		}
		close(proceed)
		if _, err := r.RecognizeText(ctx, nil, nil); err != nil {
			t.Fatal(err)
		}
		starts(t, dir, "2")
		p.stateMu.Lock()
		g := p.current
		p.stateMu.Unlock()
		if g.generation != 1 {
			t.Fatal("startup restarted")
		}
		if err := g.cmd.Process.Kill(); err != nil {
			t.Fatal(err)
		}
		select {
		case <-g.done:
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		}
		select {
		case <-g.exited:
		default:
			t.Fatal("ownership released before Wait")
		}
		if _, err := r.RecognizeText(ctx, nil, nil); err != nil {
			t.Fatal(err)
		}
		starts(t, dir, "2,2")
	})
}
