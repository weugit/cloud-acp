package main

import (
	"embed"
	"fmt"
	"os"

	"github.com/wailsapp/wails/v2"
	"github.com/wailsapp/wails/v2/pkg/options"
	"github.com/wailsapp/wails/v2/pkg/options/assetserver"
	"github.com/wailsapp/wails/v2/pkg/options/windows"
)

//go:embed all:frontend/src
var assets embed.FS

func main() {
	if len(os.Args) > 1 {
		switch os.Args[1] {
		case "--selftest":
			os.Exit(runSelftest(os.Args[2:]))
		case "--version":
			fmt.Println(Version)
			return
		}
	}
	app := NewApp()
	err := wails.Run(&options.App{
		Title:            "cloud-acp 安装助手",
		Width:            860,
		Height:           700,
		MinWidth:         740,
		MinHeight:        600,
		AssetServer:      &assetserver.Options{Assets: assets},
		BackgroundColour: &options.RGBA{R: 247, G: 248, B: 250, A: 1},
		OnStartup:        app.startup,
		OnShutdown:       app.shutdown,
		Bind:             []interface{}{app},
		Windows:          &windows.Options{},
	})
	if err != nil {
		println("Error:", err.Error())
	}
}
