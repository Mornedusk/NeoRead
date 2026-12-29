package vision

import (
	"bufio"
	"io"
	"strings"
	"sync"
)

var hostCPUName = sync.OnceValue(readCPUName)

// Prefer a CPU brand over the board information exposed by some ARM kernels.
func parseCPUInfo(r io.Reader) string {
	var model, hardware string
	lines := bufio.NewScanner(r)
	for lines.Scan() {
		key, value, ok := strings.Cut(lines.Text(), ":")
		value = strings.TrimSpace(value)
		if !ok || value == "" {
			continue
		}
		switch strings.TrimSpace(key) {
		case "model name":
			return value
		case "Model":
			model = value
		case "Hardware":
			hardware = value
		}
	}
	if model != "" {
		return model
	}
	return hardware
}
