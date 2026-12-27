//go:build !windows

package neoread

import (
	"os/exec"
	"syscall"
	"time"
)

type processGroup struct{ id int }

func isolateProcess(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
}

func attachProcessGroup(cmd *exec.Cmd) (*processGroup, error) {
	return &processGroup{id: cmd.Process.Pid}, nil
}

// kill runs after the worker exited. Children get a moment to exit on SIGTERM.
func (g *processGroup) kill() {
	if g == nil || syscall.Kill(-g.id, syscall.SIGTERM) != nil {
		return
	}
	for range 10 {
		time.Sleep(100 * time.Millisecond)
		if syscall.Kill(-g.id, 0) != nil {
			return
		}
	}
	_ = syscall.Kill(-g.id, syscall.SIGKILL)
}
