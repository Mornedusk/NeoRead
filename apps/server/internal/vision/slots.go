package vision

import (
	"bytes"
	"context"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"time"

	"neoread.local/server/internal/proctree"
)

type slotPlan struct {
	slots  int
	device string
}

func (plan slotPlan) withSlotOverride() slotPlan {
	if value := os.Getenv("NEOREAD_PADDLE_VL_SLOTS"); value != "" {
		if n, err := strconv.Atoi(value); err == nil && n >= 1 && n <= 12 && strconv.Itoa(n) == value {
			plan.slots = n
		}
	}
	return plan
}

type probeResult struct {
	plan       slotPlan
	reasonCode string // Empty only after a normal exit, including an empty device list.
	exitCode   int
}

func probeDevices(ctx context.Context, dir string) probeResult {
	cmd := exec.CommandContext(ctx, filepath.Join(dir, "llama-server.exe"), "--list-devices")
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "NEOREAD_TOKEN=")
	var out bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &out
	cmd.WaitDelay = time.Second
	group, err := proctree.Start(cmd)
	if err == nil {
		defer group.Kill()
		err = cmd.Wait()
	}
	result := probeResult{plan: cpuPlan(), exitCode: -1}
	if cmd.ProcessState != nil {
		result.exitCode = cmd.ProcessState.ExitCode()
	}
	if err != nil {
		switch ctx.Err() {
		case context.DeadlineExceeded:
			result.reasonCode = "timeout"
		case context.Canceled:
			result.reasonCode = "canceled"
		default:
			result.reasonCode = "start_failed"
			if group != nil {
				result.reasonCode = "exit_error"
			}
		}
		return result
	}
	result.plan = selectDevice(out.String())
	return result
}

// Serialize discovery independently of the process lifecycle lock. Only a
// completed device listing (or an actual launch downgrade) fixes capacity.
func (p *paddleVL) currentPlan() slotPlan {
	p.probeMu.Lock()
	defer p.probeMu.Unlock()
	if plan := p.effective.Load(); plan != nil {
		return *plan
	}
	dir := os.Getenv("NEOREAD_PADDLE_VL")
	if dir == "" || p.lifetime.Err() != nil || time.Now().Before(p.retryAt) {
		return cpuPlan().withSlotOverride()
	}
	started := time.Now()
	ctx, cancel := context.WithTimeout(p.lifetime, p.probeTimeout)
	result := probeDevices(ctx, dir)
	cancel()
	plan := result.plan.withSlotOverride()
	level, outcome := slog.LevelInfo, "cpu"
	if result.reasonCode != "" {
		level, outcome = slog.LevelWarn, "failed"
		p.retryAt = time.Now().Add(30 * time.Second)
	} else {
		p.effective.Store(&plan)
		if plan.device != "none" {
			outcome = "gpu"
		}
	}
	p.log(level, "paddle_vl.probe", "outcome", outcome, "device", plan.device, "slots", plan.slots,
		"durationMs", time.Since(started).Milliseconds(), "reasonCode", result.reasonCode, "exitCode", result.exitCode)
	return plan
}

var deviceLine = regexp.MustCompile("(?mi)^\\s*(Vulkan[0-9]+):\\s*(.+?)\\s*\\(([0-9]+) MiB, ([0-9]+) MiB free\\)")

// Shared system memory is not a VRAM budget. Prefer positive identification
// of dedicated boards; an unrecognized Vulkan adapter gets the small plan.
var dedicated = regexp.MustCompile("(?i)NVIDIA|GeForce|Quadro|Radeon(?:\\(TM\\))?\\s+(?:RX|PRO|VII|R[579]\\b)|Instinct|Arc(?:\\(TM\\))?\\s+(?:Pro\\s+)?[AB][0-9]{3}")

func cpuPlan() slotPlan { return slotPlan{slots: 1, device: "none"} }

func selectDevice(output string) slotPlan {
	best := cpuPlan()
	discrete := false
	for _, m := range deviceLine.FindAllStringSubmatch(output, -1) {
		candidate := slotPlan{slots: 2, device: m[1]}
		if !dedicated.MatchString(m[2]) {
			if best.slots == 1 {
				best = candidate
			}
			continue
		}
		total, _ := strconv.Atoi(m[3])
		free, _ := strconv.Atoi(m[4])
		switch {
		case free >= 6000 || total >= 7500:
			candidate.slots = 8
		case free >= 3500 || total >= 4000:
			candidate.slots = 4
		}
		if !discrete || candidate.slots > best.slots {
			best = candidate
			discrete = true
		}
	}
	return best
}

func (plan slotPlan) lower() slotPlan {
	for _, n := range []int{8, 4, 2} {
		if n < plan.slots {
			plan.slots = n
			return plan
		}
	}
	return cpuPlan()
}
