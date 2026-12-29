//go:build !windows && !linux && !darwin

package vision

func readCPUName() string { return "" }
