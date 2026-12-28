//go:build !windows

package harness

import (
	"errors"
	"fmt"
	"golang.org/x/sys/unix"
	"os"
	"syscall"
)

func checkPath(string) error { return nil }
func fileID(path string, info os.FileInfo) (string, error) {
	if unix.Access(path, unix.X_OK) != nil {
		return "", errors.New("程序没有执行权限")
	}
	stat := info.Sys().(*syscall.Stat_t)
	return fmt.Sprintf("%x:%x", stat.Dev, stat.Ino), nil
}
