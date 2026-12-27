//go:build !windows

package neoread

import "os/exec"

func preparePaddleProcess(cmd *exec.Cmd) { isolatePiProcess(cmd) }
