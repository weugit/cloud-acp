// Package pkg installs, inspects and removes the cloud-acp Windows portable package
// (cloud-acp-windows-x86_64.zip from scripts/package-portable.mjs: node.exe, dist/, node_modules/, ...).
package pkg

import (
	"archive/zip"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// AssetName is the release asset for Windows x64.
const AssetName = "cloud-acp-windows-x86_64.zip"

// Marker is written into the install dir so uninstall only ever deletes a dir we created.
const Marker = ".cloud-acp-install.json"

// Info describes an installed package.
type Info struct {
	Installed  bool   `json:"installed"`
	Dir        string `json:"dir"`
	Version    string `json:"version"`
	NodePath   string `json:"nodePath"`
	ScriptPath string `json:"scriptPath"`
	Ours       bool   `json:"ours"`
}

// Layout returns the expected node and script paths for dir.
func Layout(dir string, windows bool) (node, script string) {
	n := "node"
	if windows {
		n = "node.exe"
	}
	return filepath.Join(dir, n), filepath.Join(dir, "dist", "src", "cli.js")
}

// Inspect reports whether dir holds a usable package.
func Inspect(dir string, windows bool) Info {
	node, script := Layout(dir, windows)
	i := Info{Dir: dir, NodePath: node, ScriptPath: script}
	if fileExists(node) && fileExists(script) {
		i.Installed = true
	}
	if b, err := os.ReadFile(filepath.Join(dir, "package.json")); err == nil {
		var p struct {
			Version string `json:"version"`
		}
		if json.Unmarshal(b, &p) == nil {
			i.Version = p.Version
		}
	}
	i.Ours = fileExists(filepath.Join(dir, Marker))
	return i
}

func fileExists(p string) bool {
	st, err := os.Stat(p)
	return err == nil && st.Mode().IsRegular()
}

// SHA256File hashes a file.
func SHA256File(p string) (string, error) {
	f, err := os.Open(p)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// VerifySum checks a file against "<hex>  <name>" text (the release's .sha256 file).
func VerifySum(file, sumText string) error {
	fields := strings.Fields(sumText)
	if len(fields) == 0 || len(fields[0]) != 64 {
		return errors.New("校验文件格式不正确")
	}
	got, err := SHA256File(file)
	if err != nil {
		return err
	}
	if !strings.EqualFold(got, fields[0]) {
		return fmt.Errorf("SHA-256 不匹配：期望 %s，实际 %s", fields[0], got)
	}
	return nil
}

// Install extracts zipPath into dir. An existing install is replaced via staging + rename;
// the previous one is kept as <dir>.old-<timestamp> until the swap succeeds.
func Install(zipPath, dir string, windows bool) (Info, error) {
	parent := filepath.Dir(dir)
	if err := os.MkdirAll(parent, 0o755); err != nil {
		return Info{}, err
	}
	var rb [4]byte
	_, _ = rand.Read(rb[:])
	staging := dir + ".staging-" + hex.EncodeToString(rb[:])
	if err := extract(zipPath, staging); err != nil {
		os.RemoveAll(staging)
		return Info{}, err
	}
	if !Inspect(staging, windows).Installed {
		os.RemoveAll(staging)
		return Info{}, errors.New("压缩包里缺少 node 可执行文件或 dist/src/cli.js")
	}
	sum, _ := SHA256File(zipPath)
	marker, _ := json.MarshalIndent(map[string]string{
		"installedBy": "cloud-acp-setup", "installedAt": time.Now().Format(time.RFC3339),
		"source": filepath.Base(zipPath), "sha256": sum,
	}, "", "  ")
	if err := os.WriteFile(filepath.Join(staging, Marker), marker, 0o644); err != nil {
		os.RemoveAll(staging)
		return Info{}, err
	}
	var old string
	if _, err := os.Stat(dir); err == nil {
		cur := Inspect(dir, windows)
		if !cur.Ours {
			entries, _ := os.ReadDir(dir)
			if len(entries) > 0 {
				os.RemoveAll(staging)
				return Info{}, fmt.Errorf("目标目录已存在且不是本程序创建的，已停止：%s", dir)
			}
		}
		var ob [4]byte
		_, _ = rand.Read(ob[:])
		old = dir + ".old-" + time.Now().Format("20060102-150405") + "-" + hex.EncodeToString(ob[:])
		if err := os.Rename(dir, old); err != nil {
			os.RemoveAll(staging)
			return Info{}, fmt.Errorf("无法替换旧版本（可能有 cloud-acp 进程正在运行，请先在 T3 里停止相关会话）：%w", err)
		}
	}
	if err := os.Rename(staging, dir); err != nil {
		if old != "" {
			_ = os.Rename(old, dir)
		}
		os.RemoveAll(staging)
		return Info{}, err
	}
	if old != "" {
		_ = os.RemoveAll(old)
	}
	return Inspect(dir, windows), nil
}

func extract(zipPath, dest string) error {
	r, err := zip.OpenReader(zipPath)
	if err != nil {
		return fmt.Errorf("无法打开压缩包：%w", err)
	}
	defer r.Close()
	destAbs, err := filepath.Abs(dest)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(destAbs, 0o755); err != nil {
		return err
	}
	for _, f := range r.File {
		name := strings.ReplaceAll(f.Name, "\\", "/")
		if strings.HasPrefix(name, "/") || strings.Contains(name, ":") {
			return fmt.Errorf("压缩包含非法路径：%s", f.Name)
		}
		target := filepath.Join(destAbs, filepath.FromSlash(name))
		if target != destAbs && !strings.HasPrefix(target, destAbs+string(os.PathSeparator)) {
			return fmt.Errorf("压缩包含越界路径：%s", f.Name)
		}
		if f.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("压缩包含符号链接：%s", f.Name)
		}
		if f.FileInfo().IsDir() || strings.HasSuffix(name, "/") {
			if err := os.MkdirAll(target, 0o755); err != nil {
				return err
			}
			continue
		}
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return err
		}
		if err := writeEntry(f, target); err != nil {
			return err
		}
	}
	return nil
}

func writeEntry(f *zip.File, target string) error {
	rc, err := f.Open()
	if err != nil {
		return err
	}
	defer rc.Close()
	mode := os.FileMode(0o644)
	if f.Mode()&0o111 != 0 {
		mode = 0o755
	}
	out, err := os.OpenFile(target, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, mode)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, io.LimitReader(rc, 1<<31)); err != nil {
		out.Close()
		return err
	}
	return out.Close()
}

// Remove deletes the install dir only if it carries our marker.
func Remove(dir string) error {
	if !fileExists(filepath.Join(dir, Marker)) {
		return fmt.Errorf("目录不是本程序安装的（缺少 %s），不会删除：%s", Marker, dir)
	}
	return os.RemoveAll(dir)
}

// LocalZip looks for the portable zip next to the running exe (offline / green install).
func LocalZip(exeDir string) string {
	p := filepath.Join(exeDir, AssetName)
	if fileExists(p) {
		return p
	}
	return ""
}
