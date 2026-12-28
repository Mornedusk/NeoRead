package harness

import (
	"errors"
	"fmt"
	"golang.org/x/sys/windows"
	"os"
	"path/filepath"
	"strings"
)

func checkPath(path string) error {
	if strings.HasPrefix(path, `\\`) || strings.ContainsAny(path[2:], `:"`) {
		return errors.New("请选择本机程序文件")
	}
	switch strings.ToLower(filepath.Ext(path)) {
	case ".exe", ".cmd", ".bat":
		return nil
	}
	return errors.New("请选择 .exe、.cmd 或 .bat 文件")
}
func fileID(path string, _ os.FileInfo) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", errors.New("无法读取程序")
	}
	defer f.Close()
	var info windows.ByHandleFileInformation
	if windows.GetFileInformationByHandle(windows.Handle(f.Fd()), &info) != nil {
		return "", errors.New("无法确认文件身份")
	}
	if strings.EqualFold(filepath.Ext(path), ".exe") {
		var header [2]byte
		if _, err := f.Read(header[:]); err != nil || string(header[:]) != "MZ" {
			return "", errors.New("无效的可执行文件")
		}
	}
	return fmt.Sprintf("%x:%x:%x", info.VolumeSerialNumber, info.FileIndexHigh, info.FileIndexLow), nil
}
