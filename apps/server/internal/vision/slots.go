package vision

import (
	"bytes"
	"context"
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

func detectSlotPlan(dir string) slotPlan {
	plan := probeDevices(dir)
	if value := os.Getenv("NEOREAD_PADDLE_VL_SLOTS"); value != "" {
		if n, err := strconv.Atoi(value); err == nil && n >= 1 && n <= 12 && strconv.Itoa(n) == value {
			plan.slots = n
		}
	}
	return plan
}

func probeDevices(dir string) slotPlan {
	if dir == "" {
		return cpuPlan()
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, filepath.Join(dir, "llama-server.exe"), "--list-devices")
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "NEOREAD_TOKEN=")
	var out bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &out
	cmd.WaitDelay = time.Second
	group, err := proctree.Start(cmd)
	if err != nil {
		return cpuPlan()
	}
	defer group.Kill()
	if cmd.Wait() != nil {
		return cpuPlan()
	}
	return selectDevice(out.String())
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
