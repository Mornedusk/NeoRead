//go:build windows

package neoread

import (
	"os/exec"
	"strings"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

type processGroup struct{ job windows.Handle }

// Start suspended so even a fast .cmd shim cannot spawn outside the job.
func isolateProcess(cmd *exec.Cmd) {
	attr := &syscall.SysProcAttr{CreationFlags: windows.CREATE_NO_WINDOW | windows.CREATE_SUSPENDED, HideWindow: true}
	if strings.HasSuffix(strings.ToLower(cmd.Path), ".cmd") || strings.HasSuffix(strings.ToLower(cmd.Path), ".bat") {
		args := append([]string(nil), cmd.Args[1:]...)
		for i, arg := range args {
			if strings.ContainsAny(arg, " &()^") {
				args[i] = `"` + arg + `"`
			}
		}
		attr.CmdLine = `cmd.exe /d /v:off /s /c ""` + cmd.Path + `" ` + strings.Join(args, " ") + `"`
		system, _ := windows.GetSystemDirectory()
		cmd.Path = system + `\cmd.exe`
	}
	cmd.SysProcAttr = attr
}
func resumeProcess(pid uint32) error {
	snapshot, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPTHREAD, 0)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(snapshot)
	var entry windows.ThreadEntry32
	entry.Size = uint32(unsafe.Sizeof(entry))
	for err = windows.Thread32First(snapshot, &entry); err == nil; err = windows.Thread32Next(snapshot, &entry) {
		if entry.OwnerProcessID != pid {
			continue
		}
		thread, e := windows.OpenThread(windows.THREAD_SUSPEND_RESUME, false, entry.ThreadID)
		if e != nil {
			return e
		}
		defer windows.CloseHandle(thread)
		_, e = windows.ResumeThread(thread)
		return e
	}
	return err
}

func attachProcessGroup(cmd *exec.Cmd) (*processGroup, error) {
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return nil, err
	}
	info := windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION{
		BasicLimitInformation: windows.JOBOBJECT_BASIC_LIMIT_INFORMATION{LimitFlags: windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE},
	}
	_, err = windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation, uintptr(unsafe.Pointer(&info)), uint32(unsafe.Sizeof(info)))
	if err == nil {
		var process windows.Handle
		process, err = windows.OpenProcess(windows.PROCESS_SET_QUOTA|windows.PROCESS_TERMINATE, false, uint32(cmd.Process.Pid))
		if err == nil {
			err = windows.AssignProcessToJobObject(job, process)
			if err == nil {
				err = resumeProcess(uint32(cmd.Process.Pid))
			}
			_ = windows.CloseHandle(process)
		}
	}
	if err != nil {
		_ = windows.CloseHandle(job)
		return nil, err
	}
	return &processGroup{job: job}, nil
}

func (g *processGroup) kill() {
	if g != nil {
		_ = windows.CloseHandle(g.job)
	}
}
