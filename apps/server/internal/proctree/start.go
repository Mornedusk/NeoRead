// Package proctree owns child process isolation for the CLI and local inference.
package proctree

import "os/exec"

// Start ensures the child cannot run outside its group, even on startup failure.
func Start(cmd *exec.Cmd) (*Group, error) {
	if err := isolateProcess(cmd); err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	group, err := attachProcessGroup(cmd)
	if err != nil {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		return nil, err
	}
	return group, nil
}
