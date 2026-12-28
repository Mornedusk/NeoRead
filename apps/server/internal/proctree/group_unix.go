//go:build !windows

package proctree

import (
	"os/exec"
	"syscall"
	"time"
)

type Group struct{ id int }

func isolateProcess(cmd *exec.Cmd) error {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	return nil
}

func attachProcessGroup(cmd *exec.Cmd) (*Group, error) {
	return &Group{id: cmd.Process.Pid}, nil
}

// kill runs after the worker exited. Children get a moment to exit on SIGTERM.
func (g *Group) Kill() {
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
