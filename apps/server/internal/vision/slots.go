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

func detectSlotPlan(dir string) int {
	if value := os.Getenv("NEOREAD_PADDLE_VL_SLOTS"); value != "" {
		if n, err := strconv.Atoi(value); err == nil && n >= 1 && n <= 12 && strconv.Itoa(n) == value {
			return n
		}
	}
	if dir == "" {
		return 1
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
		return 1
	}
	defer group.Kill()
	if cmd.Wait() != nil {
		return 1
	}
	return deviceSlots(out.String())
}

var deviceLine = regexp.MustCompile("(?mi)^\\s*Vulkan[0-9]+:\\s*(.+?)\\s*\\(([0-9]+) MiB, ([0-9]+) MiB free\\)")

// Shared system memory is not a VRAM budget. Prefer positive identification
// of dedicated boards; an unrecognized Vulkan adapter gets the small plan.
var dedicated = regexp.MustCompile("(?i)NVIDIA|GeForce|Quadro|Radeon(?:\\(TM\\))?\\s+(?:RX|PRO|VII|R[579]\\b)|Instinct|Arc(?:\\(TM\\))?\\s+(?:Pro\\s+)?[AB][0-9]{3}")

func deviceSlots(output string) int {
	slots := 1
	for _, m := range deviceLine.FindAllStringSubmatch(output, -1) {
		slots = max(slots, 2)
		if !dedicated.MatchString(m[1]) {
			continue
		}
		total, _ := strconv.Atoi(m[2])
		free, _ := strconv.Atoi(m[3])
		if free >= 6000 || total >= 7500 {
			return 8
		}
		if free >= 3500 || total >= 4000 {
			slots = 4
		}
	}
	return slots
}

func lowerPlan(slots int) int {
	for _, n := range []int{8, 4, 2, 1} {
		if n < slots {
			return n
		}
	}
	return 1
}
