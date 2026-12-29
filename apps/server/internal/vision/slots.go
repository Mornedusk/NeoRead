package vision

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"neoread.local/server/internal/proctree"
)

const MaxSlots = 12

type DeviceInfo struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Dedicated bool   `json:"dedicated"`
	TotalMiB  int64  `json:"totalMiB"`
	FreeMiB   int64  `json:"freeMiB"`
	selector  string
}

type EnginePreference struct {
	Device string `json:"device"`
	Slots  int    `json:"slots"`
}

var gpuID = regexp.MustCompile("^gpu-[0-9a-f]{16}$")

func (pref EnginePreference) Validate() error {
	if pref.Slots < 0 || pref.Slots > MaxSlots || (pref.Device != "auto" && pref.Device != "cpu" && !gpuID.MatchString(pref.Device)) {
		return errors.New("请选择有效的计算设备和并发槽数")
	}
	return nil
}

type EnginePlan struct {
	Device string `json:"device"`
	Slots  int    `json:"slots"`
}

type slotPlan struct {
	slots      int
	device, id string
}

func (plan slotPlan) public() EnginePlan { return EnginePlan{Device: plan.id, Slots: plan.slots} }
func cpuPlan() slotPlan                  { return slotPlan{slots: 1, device: "none", id: "cpu"} }

type resolution struct {
	plan                slotPlan
	slotSource          string
	missing, invalidEnv bool
}

// Shared system memory is not a VRAM budget.
func (d DeviceInfo) autoSlots() int {
	if d.Dedicated {
		switch {
		case d.FreeMiB >= 6000 || d.TotalMiB >= 7500:
			return 8
		case d.FreeMiB >= 3500 || d.TotalMiB >= 4000:
			return 4
		}
	}
	return 2
}

func resolvePlan(devices []DeviceInfo, pref EnginePreference, envSlots string) resolution {
	r := resolution{plan: cpuPlan(), slotSource: "auto"}
	if pref.Device != "cpu" {
		r.missing = pref.Device != "auto"
		var best *DeviceInfo
		for i := range devices {
			d := &devices[i]
			if d.ID == pref.Device {
				best = d
				r.missing = false
				break
			}
			if best == nil || d.Dedicated && !best.Dedicated || d.Dedicated == best.Dedicated && d.autoSlots() > best.autoSlots() {
				best = d
			}
		}
		if best != nil {
			r.plan = slotPlan{slots: best.autoSlots(), device: best.selector, id: best.ID}
		}
	}
	if pref.Slots != 0 {
		r.plan.slots, r.slotSource = pref.Slots, "manual"
	}
	if envSlots != "" {
		n, err := strconv.Atoi(envSlots)
		if err == nil && n >= 1 && n <= MaxSlots && strconv.Itoa(n) == envSlots {
			r.plan.slots, r.slotSource = n, "environment"
		} else {
			r.invalidEnv = true
		}
	}
	return r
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

var (
	deviceLine   = regexp.MustCompile(`^(Vulkan(?:0|[1-9][0-9]*)):[ \t]*(.+?)[ \t]*\(([0-9]+) MiB, ([0-9]+) MiB free\)$`)
	devicePrefix = regexp.MustCompile(`(?i)^Vulkan(?:[ \t]*[0-9:+-]|[^ ]*:)`)
	dedicated    = regexp.MustCompile(`(?i)NVIDIA|GeForce|Quadro|Radeon(?:\(TM\))?\s+(?:RX|PRO|VII|R[579]\b)|Instinct|Arc(?:\(TM\))?\s+(?:Pro\s+)?[AB][0-9]{3}`)
	safeName     = regexp.MustCompile(`^[\pL\pN ()+.,™®_-]+$`)
	privateText  = regexp.MustCompile(`(?i)token|secret|password|credential|api[ _-]?key|bearer|sk-|[a-z0-9_-]{24,}|[a-z]\.[a-z]`)
)

func normalizeDeviceName(name string) string {
	return strings.Join(strings.Fields(name), " ")
}

func parseDevices(output string) ([]DeviceInfo, bool) {
	var devices []DeviceInfo
	seen := map[string]bool{}
	for line := range strings.SplitSeq(output, "\n") {
		line = strings.TrimSpace(line)
		if !devicePrefix.MatchString(line) {
			continue
		}
		m := deviceLine.FindStringSubmatch(line)
		if m == nil || seen[m[1]] {
			return nil, false
		}
		selector := m[1]
		seen[selector] = true
		_, indexErr := strconv.ParseUint(strings.TrimPrefix(selector, "Vulkan"), 10, 32)
		total, e1 := strconv.ParseUint(m[3], 10, 32)
		free, e2 := strconv.ParseUint(m[4], 10, 32)
		name := normalizeDeviceName(m[2])
		if indexErr != nil || e1 != nil || e2 != nil || name == "" {
			return nil, false
		}
		hash := sha256.Sum256([]byte(selector + "\x00" + strings.ToLower(name)))
		d := DeviceInfo{selector: selector, ID: fmt.Sprintf("gpu-%x", hash[:8]), Name: name, Dedicated: dedicated.MatchString(name), TotalMiB: int64(total), FreeMiB: int64(free)}
		if utf8.RuneCountInString(name) > 96 || !safeName.MatchString(name) || privateText.MatchString(name) {
			d.Name = fmt.Sprintf("GPU %d", len(devices)+1)
		}
		devices = append(devices, d)
	}
	return devices, true
}

type probeResult struct {
	devices    []DeviceInfo
	reasonCode string
	exitCode   int
}

// Drain the child even on overflow so malformed output cannot block Wait.
type listingBuffer struct {
	buf      strings.Builder
	overflow bool
}

func (b *listingBuffer) Write(data []byte) (int, error) {
	if b.buf.Len()+len(data) > 64<<10 {
		b.overflow = true
	}
	if !b.overflow {
		b.buf.Write(data)
	}
	return len(data), nil
}

func probeDevices(ctx context.Context, dir string) probeResult {
	cmd := exec.CommandContext(ctx, filepath.Join(dir, "llama-server.exe"), "--list-devices")
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "NEOREAD_TOKEN=")
	var out listingBuffer
	cmd.Stdout, cmd.Stderr = &out, &out
	cmd.WaitDelay = time.Second
	group, err := proctree.Start(cmd)
	if err == nil {
		defer group.Kill()
		err = cmd.Wait()
	}
	result := probeResult{exitCode: -1}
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
	devices, ok := parseDevices(out.buf.String())
	if !ok || out.overflow {
		result.reasonCode = "invalid_output"
	} else {
		result.devices = devices
	}
	return result
}
