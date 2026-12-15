// Package detect implements the installer's startup checks: T3, Node and network.
// All OS access goes through Env so the logic is testable on Linux.
package detect

import (
	"context"
	"errors"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// Env abstracts the environment (variables, home dir, filesystem).
type Env interface {
	Getenv(string) string
	HomeDir() (string, error)
	Stat(string) (fs.FileInfo, error)
	Glob(string) ([]string, error)
	// Join builds OS paths. Tests on Linux use a Windows-style joiner via OSEnv's default.
	Join(...string) string
}

// OSEnv is the real environment.
type OSEnv struct{}

func (OSEnv) Getenv(k string) string             { return os.Getenv(k) }
func (OSEnv) HomeDir() (string, error)           { return os.UserHomeDir() }
func (OSEnv) Stat(p string) (fs.FileInfo, error) { return os.Stat(p) }
func (OSEnv) Glob(p string) ([]string, error)    { return filepath.Glob(p) }
func (OSEnv) Join(parts ...string) string        { return filepath.Join(parts...) }

// T3Result is the outcome of T3 detection.
type T3Result struct {
	OK           bool   `json:"ok"`
	Home         string `json:"home"`
	Source       string `json:"source"` // T3CODE_HOME | home
	SettingsPath string `json:"settingsPath"`
	Message      string `json:"message"`
}

// DetectT3 finds T3's home: T3CODE_HOME if set, otherwise <user home>/.t3.
// settings.json must exist at <home>/userdata/settings.json.
func DetectT3(env Env) T3Result {
	r := T3Result{}
	if h := strings.TrimSpace(env.Getenv("T3CODE_HOME")); h != "" {
		r.Home, r.Source = h, "T3CODE_HOME"
	} else {
		home, err := env.HomeDir()
		if err != nil || home == "" {
			r.Message = "无法确定用户目录，找不到 T3。"
			return r
		}
		r.Home, r.Source = env.Join(home, ".t3"), "home"
	}
	r.SettingsPath = env.Join(r.Home, "userdata", "settings.json")
	st, err := env.Stat(r.SettingsPath)
	switch {
	case err == nil && st.Mode().IsRegular():
		r.OK = true
		r.Message = "已找到 T3 设置文件。"
	case err == nil:
		r.Message = "T3 设置路径不是普通文件：" + r.SettingsPath
	case errors.Is(err, fs.ErrNotExist):
		if r.Source == "T3CODE_HOME" {
			r.Message = "T3CODE_HOME 指向的目录里没有 userdata\\settings.json。请检查该环境变量，或先启动一次 T3。"
		} else {
			r.Message = "没有找到 T3（缺少 " + r.SettingsPath + "）。请先安装并启动一次 T3 Code，再重新检测。"
		}
	default:
		r.Message = "无法读取 T3 设置文件：" + err.Error()
	}
	return r
}

// NodeKind says where the command used by T3 comes from.
type NodeKind string

const (
	NodeT3Bundled  NodeKind = "t3-node"     // a standalone node.exe inside T3's install dir
	NodePortable   NodeKind = "portable"    // node.exe from the cloud-acp portable package
	NodeT3Electron NodeKind = "t3-electron" // T3's own exe with ELECTRON_RUN_AS_NODE=1
	NodeSystem     NodeKind = "system"      // node.exe on PATH
)

// NodeResult is the chosen runtime for cloud-acp under T3.
type NodeResult struct {
	OK          bool              `json:"ok"`
	Kind        NodeKind          `json:"kind"`
	CommandPath string            `json:"commandPath"`
	Env         map[string]string `json:"env,omitempty"`
	Reason      string            `json:"reason"`
	Candidates  []string          `json:"candidates"`
	Message     string            `json:"message"`
}

// NodeInputs are the places to look.
type NodeInputs struct {
	T3InstallDir string // e.g. %LOCALAPPDATA%\Programs\t3code
	InstallDir   string // cloud-acp install dir, e.g. %LOCALAPPDATA%\cloud-acp
	Windows      bool
}

// DefaultT3InstallDir returns T3 desktop's per-user install dir on Windows.
func DefaultT3InstallDir(env Env) string {
	if v := env.Getenv("CLOUD_ACP_T3_INSTALL_DIR"); v != "" {
		return v
	}
	if la := env.Getenv("LOCALAPPDATA"); la != "" {
		return env.Join(la, "Programs", "t3code")
	}
	return ""
}

// DefaultInstallDir is where the portable package is extracted.
func DefaultInstallDir(env Env) string {
	if v := env.Getenv("CLOUD_ACP_INSTALL_DIR"); v != "" {
		return v
	}
	if la := env.Getenv("LOCALAPPDATA"); la != "" {
		return env.Join(la, "cloud-acp")
	}
	home, _ := env.HomeDir()
	return env.Join(home, ".local", "share", "cloud-acp")
}

func isFile(env Env, p string) bool {
	st, err := env.Stat(p)
	return err == nil && st.Mode().IsRegular()
}

// DetectNode picks the runtime T3 should launch cloud-acp with. Order (explicit):
//  1. a standalone node.exe shipped inside T3's install dir (the user's first choice; T3 0.1.14
//     does not ship one, observed read-only on whq),
//  2. node.exe from the cloud-acp portable package (Node 22, proven to work in T3's self-check),
//  3. T3's own Electron exe with ELECTRON_RUN_AS_NODE=1 (same pattern T3 uses for DeepSeek Harness
//     and WorkBuddy; Node version follows T3 updates),
//  4. node on PATH.
func DetectNode(env Env, in NodeInputs) NodeResult {
	exe := func(n string) string {
		if in.Windows {
			return n + ".exe"
		}
		return n
	}
	r := NodeResult{}
	if in.T3InstallDir != "" {
		for _, pat := range []string{
			env.Join(in.T3InstallDir, exe("node")),
			env.Join(in.T3InstallDir, "resources", exe("node")),
			env.Join(in.T3InstallDir, "resources", "*", exe("node")),
			env.Join(in.T3InstallDir, "resources", "*", "*", exe("node")),
		} {
			r.Candidates = append(r.Candidates, pat)
			matches, _ := env.Glob(pat)
			for _, m := range matches {
				if isFile(env, m) {
					r.OK, r.Kind, r.CommandPath = true, NodeT3Bundled, m
					r.Reason = "T3 安装目录自带独立的 node 可执行文件。"
					return r
				}
			}
		}
	}
	if in.InstallDir != "" {
		p := env.Join(in.InstallDir, exe("node"))
		r.Candidates = append(r.Candidates, p)
		if isFile(env, p) {
			r.OK, r.Kind, r.CommandPath = true, NodePortable, p
			r.Reason = "T3 没有自带独立的 node.exe，改用 cloud-acp 便携包内的 Node 22（已在 T3 自检中跑通）。"
			return r
		}
	}
	if in.T3InstallDir != "" {
		matches, _ := env.Glob(env.Join(in.T3InstallDir, exe("T3*")))
		sort.Slice(matches, func(i, j int) bool {
			return t3ExePriority(matches[i]) < t3ExePriority(matches[j])
		})
		for _, m := range matches {
			base := strings.ToLower(filepath.Base(strings.ReplaceAll(m, "\\", "/")))
			if strings.HasPrefix(base, "uninstall") || strings.HasPrefix(base, "update") || strings.HasPrefix(base, "squirrel") || !isFile(env, m) {
				continue
			}
			r.Candidates = append(r.Candidates, m)
			r.OK, r.Kind, r.CommandPath = true, NodeT3Electron, m
			r.Env = map[string]string{"ELECTRON_RUN_AS_NODE": "1"}
			r.Reason = "未找到独立 node.exe 和便携包，回退到 T3 自身的 Electron 程序（ELECTRON_RUN_AS_NODE=1）。"
			return r
		}
	}
	sep := ":"
	if in.Windows {
		sep = ";"
	}
	for _, dir := range strings.Split(env.Getenv("PATH"), sep) {
		dir = strings.Trim(dir, `"`)
		if dir == "" {
			continue
		}
		p := env.Join(dir, exe("node"))
		if isFile(env, p) {
			r.Candidates = append(r.Candidates, p)
			r.OK, r.Kind, r.CommandPath = true, NodeSystem, p
			r.Reason = "使用系统 PATH 上的 Node。"
			return r
		}
	}
	r.Message = "没有找到可用的 Node：T3 未自带 node.exe，也还没有安装 cloud-acp 便携包。请先完成“安装文件”这一步。"
	return r
}

// NetTarget is one URL probed by the network check.
type NetTarget struct {
	Name string `json:"name"`
	URL  string `json:"url"`
}

// DefaultNetTargets are GitHub's API and site.
var DefaultNetTargets = []NetTarget{
	{Name: "api.github.com", URL: "https://api.github.com/"},
	{Name: "github.com", URL: "https://github.com/"},
}

// NetProbe is one probe result.
type NetProbe struct {
	NetTarget
	OK     bool   `json:"ok"`
	Status int    `json:"status"`
	Error  string `json:"error,omitempty"`
	Millis int64  `json:"millis"`
}

// NetResult aggregates probes.
type NetResult struct {
	OK      bool       `json:"ok"`
	Probes  []NetProbe `json:"probes"`
	Message string     `json:"message"`
}

// CheckNetwork issues a HEAD (falling back to GET on 405/501) concurrently to each target.
// Any HTTP response below 500 counts as reachable.
func CheckNetwork(ctx context.Context, client *http.Client, targets []NetTarget) NetResult {
	if client == nil {
		client = &http.Client{Timeout: 8 * time.Second}
	}
	res := NetResult{OK: true, Probes: make([]NetProbe, len(targets))}
	var wg sync.WaitGroup
	for i, t := range targets {
		wg.Add(1)
		go func(idx int, target NetTarget) {
			defer wg.Done()
			res.Probes[idx] = probeTarget(ctx, client, target)
		}(i, t)
	}
	wg.Wait()
	for _, p := range res.Probes {
		if !p.OK {
			res.OK = false
		}
	}
	if res.OK {
		res.Message = "可以访问 GitHub。"
	} else {
		res.Message = "无法访问 GitHub（api.github.com / github.com）。请检查网络或代理设置后重试；离线时可把 cloud-acp-windows-x86_64.zip 放在本程序旁边。"
	}
	return res
}

func probeTarget(ctx context.Context, client *http.Client, t NetTarget) NetProbe {
	start := time.Now()
	p := NetProbe{NetTarget: t}
	for _, method := range []string{http.MethodHead, http.MethodGet} {
		req, err := http.NewRequestWithContext(ctx, method, t.URL, nil)
		if err != nil {
			p.Error = err.Error()
			break
		}
		req.Header.Set("User-Agent", "cloud-acp-setup")
		resp, err := client.Do(req)
		if err != nil {
			p.Error = err.Error()
			break
		}
		p.Status = resp.StatusCode
		resp.Body.Close()
		if method == http.MethodHead && (resp.StatusCode == http.StatusMethodNotAllowed || resp.StatusCode == http.StatusNotImplemented) {
			continue
		}
		p.OK = resp.StatusCode < 500
		break
	}
	p.Millis = time.Since(start).Milliseconds()
	return p
}

func t3ExePriority(p string) string {
	base := strings.ToLower(filepath.Base(strings.ReplaceAll(p, "\\", "/")))
	switch base {
	case "t3 code.exe":
		return "0-" + base
	case "t3 code (beta).exe":
		return "1-" + base
	default:
		return "2-" + base
	}
}
