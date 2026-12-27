package neoread

import (
	"os/exec"
	"syscall"

	"golang.org/x/sys/windows"
)

func preparePaddleProcess(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: windows.CREATE_NO_WINDOW}
}
