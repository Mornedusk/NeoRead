package vision

import (
	"context"
	"errors"
	"log/slog"
	"os"
	"sync"
	"time"

	"golang.org/x/sync/singleflight"

	"neoread.local/server/internal/diagnostics"
)

type EngineStatus struct {
	Preference EnginePreference `json:"preference"`
	CPUName    string           `json:"cpuName"`
	Devices    []DeviceInfo     `json:"devices"`
	Probe      string           `json:"probe"`
	DetectedAt *time.Time       `json:"detectedAt"`
	Probing    bool             `json:"probing"`
	Requested  EnginePlan       `json:"requested"`
	SlotSource string           `json:"slotSource"`
	Effective  EnginePlan       `json:"effective"`
	Phase      string           `json:"phase"`
	Active     *EnginePlan      `json:"active"`
	InFlight   int              `json:"inFlight"`
	Warnings   []string         `json:"warnings"`
}

// All decisions and snapshots share stateMu with the process lifecycle.
// probeMu only joins physical discovery with Close, never take it under stateMu.
type engineState struct {
	probes              singleflight.Group
	probeMu             sync.Mutex
	probeTimeout        time.Duration
	retryAt, detectedAt time.Time
	probe               string
	probing             bool
	cpuName             string
	devices             []DeviceInfo
	preference          EnginePreference
	requested           resolution
	effective           slotPlan
	planEpoch           uint64
}

// Closed lets a queued preference writer recheck liveness without probing.
func (r *Recognizer) Closed() bool {
	return r.runtime == nil || r.runtime.lifetime.Err() != nil
}

func (r *Recognizer) Status() EngineStatus {
	p := r.runtime
	if p == nil {
		return EngineStatus{}
	}
	p.stateMu.Lock()
	defer p.stateMu.Unlock()
	s := EngineStatus{Preference: p.preference, CPUName: p.cpuName, Devices: append([]DeviceInfo{}, p.devices...), Probe: p.probe, Probing: p.probing,
		Requested: p.requested.plan.public(), SlotSource: p.requested.slotSource, Effective: p.effective.public(), Phase: "stopped", Warnings: []string{}}
	if !p.detectedAt.IsZero() {
		at := p.detectedAt
		s.DetectedAt = &at
		if p.requested.missing {
			s.Warnings = append(s.Warnings, "device_missing")
		}
	}
	if p.requested.invalidEnv {
		s.Warnings = append(s.Warnings, "invalid_env_slots")
	}
	if p.requested.plan != p.effective {
		s.Warnings = append(s.Warnings, "launch_downgrade")
	}
	if g := p.current; g != nil {
		s.Phase = [...]string{"starting", "ready", "draining", "stopping"}[g.phase]
		s.InFlight = g.inFlight
		if g.published && (g.phase == ready || g.phase == draining) {
			active := g.slotPlan.public()
			s.Active = &active
		}
	}
	return s
}

func (r *Recognizer) Configure(pref EnginePreference) {
	p := r.runtime
	if p == nil || pref.Validate() != nil {
		return
	}
	p.stateMu.Lock()
	defer p.stateMu.Unlock()
	p.preference = pref
	p.reconcileLocked(configured)
}

type change uint8

const (
	configured change = iota
	detected
	weightsChanged
	launchFailed
)

// Only a successful listing, a different requested plan or new weights
// clear a downgrade. Never reapply slot overrides to the lowered plan.
func (p *paddleVL) reconcileLocked(c change) {
	next := p.effective
	if c == launchFailed {
		next = next.lower()
	} else {
		requested := resolvePlan(p.devices, p.preference, os.Getenv("NEOREAD_PADDLE_VL_SLOTS"))
		if c == detected || c == weightsChanged || requested.plan != p.requested.plan {
			next = requested.plan
		}
		p.requested = requested
	}
	if next == p.effective && c != weightsChanged {
		return
	}
	p.effective = next
	p.planEpoch++
	if g := p.current; g != nil && g.phase < draining {
		g.retireReason = "plan"
		if c == weightsChanged {
			g.retireReason = "weights"
		}
		p.drainLocked(g)
	}
}

func (r *Recognizer) RefreshWeights(path string) {
	if p := r.runtime; p != nil {
		p.stateMu.Lock()
		defer p.stateMu.Unlock()
		if g := p.current; g != nil && (!g.published || g.weights != path) {
			p.reconcileLocked(weightsChanged)
		}
	}
}

type probeMode string

const (
	demand   probeMode = "demand"
	settings probeMode = "settings"
	manual   probeMode = "manual"
)

func (r *Recognizer) EnsureDetected(ctx context.Context) error { return r.ensureDevices(ctx, settings) }
func (r *Recognizer) Reprobe(ctx context.Context) error        { return r.ensureDevices(ctx, manual) }

func (r *Recognizer) Slots() int {
	p := r.runtime
	if p == nil || r.infer != nil {
		return 1
	}
	if err := r.ensureDevices(p.lifetime, demand); err != nil {
		return 1
	}
	p.stateMu.Lock()
	defer p.stateMu.Unlock()
	return p.effective.slots
}

func (r *Recognizer) ensureDevices(ctx context.Context, mode probeMode) error {
	p := r.runtime
	if p == nil {
		return errors.New("本地识别引擎不可用")
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	dir := os.Getenv("NEOREAD_PADDLE_VL")
	p.stateMu.Lock()
	if err := p.lifetime.Err(); err != nil {
		p.stateMu.Unlock()
		return err
	}
	if dir == "" {
		p.probe = "unconfigured"
		p.reconcileLocked(configured)
		p.stateMu.Unlock()
		return nil
	}
	if mode != manual && p.probe != "unconfigured" && (mode == settings || p.probe == "ok" || time.Now().Before(p.retryAt)) {
		p.stateMu.Unlock()
		return nil
	}
	done := p.probes.DoChan("devices", func() (any, error) { return nil, p.detect(dir, mode, diagnostics.RequestID(ctx)) })
	p.stateMu.Unlock()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-p.lifetime.Done():
		return p.lifetime.Err()
	case result := <-done:
		return result.Err
	}
}

func (p *paddleVL) detect(dir string, mode probeMode, requestID string) error {
	p.probeMu.Lock()
	defer p.probeMu.Unlock()
	if err := p.lifetime.Err(); err != nil {
		return err
	}
	p.stateMu.Lock()
	p.probing = true
	p.stateMu.Unlock()
	started := time.Now()
	ctx, cancel := context.WithTimeout(p.lifetime, p.probeTimeout)
	result := probeDevices(ctx, dir)
	cancel()
	p.stateMu.Lock()
	p.probing = false
	level, outcome := slog.LevelInfo, "cpu"
	switch {
	case p.lifetime.Err() != nil:
		level, outcome, result.reasonCode = slog.LevelWarn, "failed", "canceled"
	case result.reasonCode != "":
		level, outcome = slog.LevelWarn, "failed"
		p.probe = result.reasonCode
		p.retryAt = time.Now().Add(30 * time.Second)
	default:
		p.devices = result.devices
		p.detectedAt = time.Now().UTC()
		p.retryAt = time.Time{}
		p.probe = "ok"
		p.reconcileLocked(detected)
		if p.effective.device != "none" {
			outcome = "gpu"
		}
	}
	plan := p.effective
	p.stateMu.Unlock()
	p.log(level, "paddle_vl.probe", "requestId", requestID, "trigger", string(mode), "outcome", outcome, "device", plan.device, "slots", plan.slots,
		"durationMs", time.Since(started).Milliseconds(), "reasonCode", result.reasonCode, "exitCode", result.exitCode)
	return p.lifetime.Err()
}
