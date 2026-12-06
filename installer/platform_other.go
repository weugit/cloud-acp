//go:build !windows

package main

import "os/exec"

func hideWindow(cmd *exec.Cmd) {}

func openBrowser(u string) error { return exec.Command("xdg-open", u).Start() }
