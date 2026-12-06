//go:build windows

package main

import (
	"os/exec"
	"path/filepath"
	"syscall"

	"golang.org/x/sys/windows"
)

func hideWindow(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: windows.CREATE_NO_WINDOW}
}

func openBrowser(u string) error {
	sysRoot := windows.GetSystemDirectory
	dir, err := sysRoot()
	if err != nil {
		dir = `C:\Windows\System32`
	}
	cmd := exec.Command(filepath.Join(dir, "rundll32.exe"), "url.dll,FileProtocolHandler", u)
	return cmd.Start()
}
