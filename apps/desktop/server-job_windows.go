//go:build windows

// The desktop owns this process through the original ChildProcess handle.
// Join the job before spawning anything, so even early descendants are covered.
package main

import (
	"fmt"
	"io"
	"os"
	"os/exec"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

func ownTree() error {
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return err
	}
	// The sole, non-inheritable handle lives until this process exits. Closing
	// it earlier would terminate this supervisor along with its descendants.
	info := windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION{}
	info.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	if _, err = windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&info)), uint32(unsafe.Sizeof(info))); err != nil {
		return err
	}
	return windows.AssignProcessToJobObject(job, windows.CurrentProcess())
}

func main() {
	if len(os.Args) < 2 {
		os.Exit(2)
	}
	if err := ownTree(); err != nil {
		fmt.Fprintln(os.Stderr, "server job:", err)
		os.Exit(1)
	}
	server := exec.Command(os.Args[1], os.Args[2:]...)
	server.Stdout, server.Stderr = os.Stdout, os.Stderr
	input, err := server.StdinPipe()
	if err != nil {
		fmt.Fprintln(os.Stderr, "server stdin:", err)
		os.Exit(1)
	}
	// EOF is the only desktop control signal. Forward it immediately and
	// bound orphan lifetime if Electron crashes or cannot kill this process.
	// Allow the full library migration shutdown budget.
	go func() {
		_, _ = io.Copy(io.Discard, os.Stdin)
		_ = input.Close()
		time.Sleep(30 * time.Second)
		os.Exit(1)
	}()
	if err := server.Run(); err != nil {
		if exit, ok := err.(*exec.ExitError); ok {
			os.Exit(exit.ExitCode())
		}
		fmt.Fprintln(os.Stderr, "server start:", err)
		os.Exit(1)
	}
}
