package vision

import "syscall"

func readCPUName() string {
	name, _ := syscall.Sysctl("machdep.cpu.brand_string")
	return name
}
