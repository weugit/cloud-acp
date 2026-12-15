package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	wruntime "github.com/wailsapp/wails/v2/pkg/runtime"

	"github.com/weugit/cloud-acp/installer/internal/detect"
	"github.com/weugit/cloud-acp/installer/internal/oauth"
	"github.com/weugit/cloud-acp/installer/internal/pkg"
	"github.com/weugit/cloud-acp/installer/internal/secrets"
	"github.com/weugit/cloud-acp/installer/internal/t3settings"
	"github.com/weugit/cloud-acp/installer/internal/update"
)

// Version of the installer itself (set with -ldflags "-X main.Version=...").
var Version = "0.1.0-dev"

// App is bound to the frontend. Every method returns a plain JSON-able struct.
type App struct {
	ctx       context.Context
	env       detect.Env
	windows   bool
	mu        sync.Mutex
	upd       update.Client
	loginMu   sync.Mutex
	loginCmd  *exec.Cmd
	loginDone chan struct{}
}

func NewApp() *App {
	return &App{env: detect.OSEnv{}, windows: runtime.GOOS == "windows"}
}

func (a *App) startup(ctx context.Context)  { a.ctx = ctx }
func (a *App) shutdown(ctx context.Context) { a.stopLoginServer() }

// stopLoginServer terminates any background `cloud-acp setup` process spawned by this
// installer and waits briefly for it to exit so Windows releases locks on node.exe.
func (a *App) stopLoginServer() {
	a.loginMu.Lock()
	cmd := a.loginCmd
	done := a.loginDone
	a.loginCmd = nil
	a.loginDone = nil
	a.loginMu.Unlock()
	if cmd == nil || cmd.Process == nil {
		return
	}
	_ = cmd.Process.Kill()
	if done != nil {
		select {
		case <-done:
		case <-time.After(2 * time.Second):
		}
	}
}

func (a *App) findLocalZip() string {
	if p := strings.TrimSpace(a.env.Getenv("CLOUD_ACP_LOCAL_ZIP")); p != "" {
		if st, err := os.Stat(p); err == nil && st.Mode().IsRegular() {
			return p
		}
	}
	if exe, err := os.Executable(); err == nil {
		return pkg.LocalZip(filepath.Dir(exe))
	}
	return ""
}

func (a *App) context() context.Context {
	if a.ctx != nil {
		return a.ctx
	}
	return context.Background()
}

func (a *App) openURL(u string) error {
	if a.ctx != nil {
		wruntime.BrowserOpenURL(a.ctx, u)
		return nil
	}
	return openBrowser(u)
}

func (a *App) installDir() string   { return detect.DefaultInstallDir(a.env) }
func (a *App) t3InstallDir() string { return detect.DefaultT3InstallDir(a.env) }

// CheckReport is the startup check result.
type CheckReport struct {
	T3         detect.T3Result   `json:"t3"`
	Node       detect.NodeResult `json:"node"`
	Network    detect.NetResult  `json:"network"`
	Package    pkg.Info          `json:"package"`
	LocalZip   string            `json:"localZip"`
	InstallDir string            `json:"installDir"`
	Version    string            `json:"version"`
	// Blocking names the first step that must stop: "t3", "network" or "" (all good).
	Blocking string `json:"blocking"`
}

// Checks runs startup checks in order: T3 -> Node -> Network.
// When T3 is missing, it stops immediately at step 1 without waiting on network probes.
func (a *App) Checks() CheckReport {
	r := CheckReport{InstallDir: a.installDir(), Version: Version}
	r.T3 = detect.DetectT3(a.env)
	if !r.T3.OK {
		r.Blocking = "t3"
		r.Node.Message = "等待 T3 Code 检测通过后再检测 Node。"
		r.Network.Message = "等待 T3 Code 检测通过后再检测网络。"
		return r
	}
	r.Package = pkg.Inspect(r.InstallDir, a.windows)
	r.Node = detect.DetectNode(a.env, detect.NodeInputs{T3InstallDir: a.t3InstallDir(), InstallDir: r.InstallDir, Windows: a.windows})
	r.LocalZip = a.findLocalZip()
	ctx, cancel := context.WithTimeout(a.context(), 15*time.Second)
	defer cancel()
	r.Network = detect.CheckNetwork(ctx, nil, detect.DefaultNetTargets)
	if !r.Network.OK && r.LocalZip == "" && !r.Package.Installed {
		r.Blocking = "network"
	}
	return r
}

// InstallResult is returned by InstallPackage / ApplyUpdate.
type InstallResult struct {
	OK      bool              `json:"ok"`
	Source  string            `json:"source"`
	Package pkg.Info          `json:"package"`
	Node    detect.NodeResult `json:"node"`
	Message string            `json:"message"`
}

// InstallPackage extracts the portable package from a zip next to the exe, or downloads the latest release.
func (a *App) InstallPackage() InstallResult {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.stopLoginServer()
	src := a.findLocalZip()
	label := "本地压缩包"
	if src != "" {
		if sumBytes, err := os.ReadFile(src + ".sha256"); err == nil {
			if err := pkg.VerifySum(src, string(sumBytes)); err != nil {
				return InstallResult{Source: label, Message: "本地压缩包校验失败：" + err.Error()}
			}
		}
	} else {
		label = "GitHub Releases"
		p, err := a.downloadLatest()
		if err != nil {
			return InstallResult{Message: "下载便携包失败：" + err.Error()}
		}
		src = p
		defer os.Remove(p)
	}
	return a.installFrom(src, label)
}

func (a *App) installFrom(zip, label string) InstallResult {
	info, err := pkg.Install(zip, a.installDir(), a.windows)
	if err != nil {
		return InstallResult{Source: label, Message: err.Error()}
	}
	node := detect.DetectNode(a.env, detect.NodeInputs{T3InstallDir: a.t3InstallDir(), InstallDir: a.installDir(), Windows: a.windows})
	res := InstallResult{OK: true, Source: label, Package: info, Node: node, Message: "已安装到 " + info.Dir}
	if !node.OK {
		res.OK = false
		res.Message = node.Message
	}
	return res
}

func (a *App) downloadLatest() (string, error) {
	ctx, cancel := context.WithTimeout(a.context(), 20*time.Minute)
	defer cancel()
	rel, err := a.upd.Latest(ctx)
	if err != nil {
		return "", err
	}
	d := update.Decide("", rel, pkg.AssetName)
	if d.AssetURL == "" {
		return "", errors.New(d.Message)
	}
	if d.SumURL == "" {
		return "", errors.New("发布里缺少 .sha256 校验文件，拒绝安装")
	}
	sum, err := a.upd.FetchText(ctx, d.SumURL)
	if err != nil {
		return "", err
	}
	p, err := a.upd.Download(ctx, d.AssetURL, os.TempDir(), "cloud-acp-setup-"+fmt.Sprint(time.Now().UnixNano())+".zip")
	if err != nil {
		return "", err
	}
	if err := pkg.VerifySum(p, sum); err != nil {
		os.Remove(p)
		return "", err
	}
	return p, nil
}

// Providers lists login options.
func (a *App) Providers() []oauth.Provider { return oauth.Providers(os.Getenv) }

// LoginResult is returned by Login.
type LoginResult struct {
	OK      bool          `json:"ok"`
	Kind    oauth.Kind    `json:"kind"`
	Result  *oauth.Result `json:"result,omitempty"`
	Message string        `json:"message"`
}

func (a *App) secretsStore() (secrets.Store, error) {
	home, _ := os.UserHomeDir()
	dir := filepath.Join(secrets.ResolveHome(os.Getenv, home), "secrets")
	enc, err := secrets.Default()
	return secrets.Store{Dir: dir, Enc: enc}, err
}

// Login starts the chosen provider's login.
func (a *App) Login(id string) LoginResult {
	p, ok := oauth.Find(a.Providers(), id)
	if !ok {
		return LoginResult{Message: "未知的登录方式：" + id}
	}
	if !p.Enabled {
		return LoginResult{Kind: p.Kind, Message: p.Note}
	}
	if p.Kind == oauth.KindCloudACPCLI {
		return a.cliLogin(p)
	}
	store, err := a.secretsStore()
	if err != nil {
		return LoginResult{Kind: p.Kind, Message: err.Error()}
	}
	res, err := oauth.Flow{Provider: p, Secrets: store, OpenBrowser: a.openURL}.Run(a.context())
	if err != nil {
		return LoginResult{Kind: p.Kind, Message: err.Error()}
	}
	return LoginResult{OK: true, Kind: p.Kind, Result: &res, Message: "登录成功，令牌已加密保存到 " + res.SecretsDir}
}

// cliLogin launches cloud-acp's own login center for an allowlisted backend CLI.
func (a *App) cliLogin(p oauth.Provider) LoginResult {
	info := pkg.Inspect(a.installDir(), a.windows)
	if !info.Installed {
		return LoginResult{Kind: p.Kind, Message: "请先完成“安装文件”步骤。"}
	}
	node := detect.DetectNode(a.env, detect.NodeInputs{T3InstallDir: a.t3InstallDir(), InstallDir: a.installDir(), Windows: a.windows})
	if !node.OK {
		return LoginResult{Kind: p.Kind, Message: node.Message}
	}
	a.stopLoginServer()

	cmd := exec.Command(node.CommandPath, info.ScriptPath, "setup", "--vendor", p.Vendor)
	cmd.Env = os.Environ()
	for k, v := range node.Env {
		cmd.Env = append(cmd.Env, k+"="+v)
	}
	hideWindow(cmd)

	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return LoginResult{Kind: p.Kind, Message: "无法创建登录中心输出管道：" + err.Error()}
	}
	var stderrBuf bytes.Buffer
	cmd.Stderr = &stderrBuf

	if err := cmd.Start(); err != nil {
		return LoginResult{Kind: p.Kind, Message: "无法启动 cloud-acp 登录中心：" + err.Error()}
	}

	ready := make(chan struct{})
	go func() {
		defer io.Copy(io.Discard, stdout)
		sc := bufio.NewScanner(stdout)
		for sc.Scan() {
			if strings.Contains(sc.Text(), "登录中心已启动") {
				close(ready)
				return
			}
		}
	}()

	done := make(chan struct{})
	var waitErr error
	go func() {
		waitErr = cmd.Wait()
		close(done)
	}()

	select {
	case <-ready:
		a.loginMu.Lock()
		a.loginCmd = cmd
		a.loginDone = done
		a.loginMu.Unlock()
		return LoginResult{OK: true, Kind: p.Kind, Message: "已在浏览器打开 cloud-acp 登录中心（" + p.CLI + "）。完成授权后可点击“检测登录状态”或直接继续。"}
	case <-done:
		detail := strings.TrimSpace(stderrBuf.String())
		if detail == "" && waitErr != nil {
			detail = waitErr.Error()
		}
		if len(detail) > 200 {
			detail = detail[:200] + "…"
		}
		if detail != "" {
			return LoginResult{Kind: p.Kind, Message: "cloud-acp 登录中心未能启动：" + detail}
		}
		return LoginResult{Kind: p.Kind, Message: "cloud-acp 登录中心已提前退出，请重试。"}
	case <-time.After(4 * time.Second):
		a.loginMu.Lock()
		a.loginCmd = cmd
		a.loginDone = done
		a.loginMu.Unlock()
		return LoginResult{OK: true, Kind: p.Kind, Message: "已启动 cloud-acp 登录中心（" + p.CLI + "）。请在浏览器完成授权后继续。"}
	}
}

// VendorStatus reports one backend's readiness from `cloud-acp doctor`.
type VendorStatus struct {
	ID      string `json:"id"`
	Ready   bool   `json:"ready"`
	Details string `json:"details"`
}

// CLIStatusResult is returned by CheckCLIStatus.
type CLIStatusResult struct {
	OK      bool           `json:"ok"`
	Vendors []VendorStatus `json:"vendors,omitempty"`
	Message string         `json:"message"`
}

// CheckCLIStatus runs `cloud-acp doctor` against the installed package to report backend login readiness.
func (a *App) CheckCLIStatus() CLIStatusResult {
	info := pkg.Inspect(a.installDir(), a.windows)
	if !info.Installed {
		return CLIStatusResult{Message: "请先完成“安装文件”步骤。"}
	}
	node := detect.DetectNode(a.env, detect.NodeInputs{T3InstallDir: a.t3InstallDir(), InstallDir: a.installDir(), Windows: a.windows})
	if !node.OK {
		return CLIStatusResult{Message: node.Message}
	}
	ctx, cancel := context.WithTimeout(a.context(), 25*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, node.CommandPath, info.ScriptPath, "doctor")
	cmd.Env = os.Environ()
	for k, v := range node.Env {
		cmd.Env = append(cmd.Env, k+"="+v)
	}
	hideWindow(cmd)
	out, err := cmd.Output()
	if err != nil {
		return CLIStatusResult{Message: "检测登录状态失败：" + err.Error()}
	}
	allow := map[string]bool{"kiro-cloud": true, "antigravity-cloud": true, "codex-cloud": true}
	var list []VendorStatus
	var readyNames []string
	sc := bufio.NewScanner(bytes.NewReader(out))
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		var isReady bool
		var rest string
		switch {
		case strings.HasPrefix(line, "[OK]"):
			isReady = true
			rest = strings.TrimSpace(strings.TrimPrefix(line, "[OK]"))
		case strings.HasPrefix(line, "[MISS]"):
			isReady = false
			rest = strings.TrimSpace(strings.TrimPrefix(line, "[MISS]"))
		default:
			continue
		}
		fields := strings.Fields(rest)
		if len(fields) == 0 || !allow[fields[0]] {
			continue
		}
		id := fields[0]
		details := strings.TrimSpace(strings.TrimPrefix(rest, id))
		list = append(list, VendorStatus{ID: id, Ready: isReady, Details: details})
		if isReady {
			readyNames = append(readyNames, id)
		}
	}
	msg := "暂未检测到已就绪的 CLI 登录后端，可点击上方按钮完成授权。"
	if len(readyNames) > 0 {
		msg = "已就绪后端：" + strings.Join(readyNames, "、")
	}
	return CLIStatusResult{OK: true, Vendors: list, Message: msg}
}

// Plan previews the T3 entry.
type Plan struct {
	OK           bool              `json:"ok"`
	SettingsPath string            `json:"settingsPath"`
	EntryID      string            `json:"entryId"`
	Entry        json.RawMessage   `json:"entry"`
	Existing     json.RawMessage   `json:"existing,omitempty"`
	Same         bool              `json:"same"`
	Node         detect.NodeResult `json:"node"`
	Message      string            `json:"message"`
}

func (a *App) entry() (t3settings.Entry, detect.NodeResult, error) {
	info := pkg.Inspect(a.installDir(), a.windows)
	if !info.Installed {
		return t3settings.Entry{}, detect.NodeResult{}, errors.New("还没有安装 cloud-acp 便携包")
	}
	node := detect.DetectNode(a.env, detect.NodeInputs{T3InstallDir: a.t3InstallDir(), InstallDir: a.installDir(), Windows: a.windows})
	if !node.OK {
		return t3settings.Entry{}, node, errors.New(node.Message)
	}
	var env []t3settings.EnvVar
	for k, v := range node.Env {
		env = append(env, t3settings.EnvVar{Name: k, Value: v})
	}
	return t3settings.NewEntry(node.CommandPath, info.ScriptPath, "smart-router", env), node, nil
}

// PlanRegistration shows what would be written and whether the id already exists.
func (a *App) PlanRegistration() Plan {
	t3 := detect.DetectT3(a.env)
	p := Plan{SettingsPath: t3.SettingsPath, EntryID: t3settings.EntryID}
	if !t3.OK {
		p.Message = t3.Message
		return p
	}
	e, node, err := a.entry()
	p.Node = node
	if err != nil {
		p.Message = err.Error()
		return p
	}
	p.Entry, _ = json.MarshalIndent(e, "", "  ")
	raw, err := os.ReadFile(t3.SettingsPath)
	if err != nil {
		p.Message = err.Error()
		return p
	}
	ex, err := t3settings.Get(raw, t3settings.EntryID)
	if err != nil {
		p.Message = err.Error()
		return p
	}
	if ex != nil {
		p.Existing = ex
		want, _ := json.Marshal(e)
		p.Same = jsonSame(ex, want)
	}
	p.OK = true
	return p
}

func jsonSame(a, b []byte) bool {
	var x, y any
	_ = json.Unmarshal(a, &x)
	_ = json.Unmarshal(b, &y)
	xa, _ := json.Marshal(x)
	ya, _ := json.Marshal(y)
	return string(xa) == string(ya)
}

// WriteResult is returned by Register / Unregister.
type WriteResult struct {
	OK         bool            `json:"ok"`
	Conflict   bool            `json:"conflict"`
	Existing   json.RawMessage `json:"existing,omitempty"`
	Action     string          `json:"action"`
	BackupPath string          `json:"backupPath,omitempty"`
	Settings   string          `json:"settingsPath"`
	Message    string          `json:"message"`
}

// Register writes providerInstances.acpRegistry_cloud_acp_local. overwrite must be true to replace a different existing entry.
func (a *App) Register(overwrite bool) WriteResult {
	a.mu.Lock()
	defer a.mu.Unlock()
	t3 := detect.DetectT3(a.env)
	w := WriteResult{Settings: t3.SettingsPath}
	if !t3.OK {
		w.Message = t3.Message
		return w
	}
	e, _, err := a.entry()
	if err != nil {
		w.Message = err.Error()
		return w
	}
	res, err := t3settings.Store{Path: t3.SettingsPath}.Register(e, overwrite)
	var ce *t3settings.ConflictError
	switch {
	case errors.As(err, &ce):
		w.Conflict, w.Existing = true, ce.Existing
		w.Message = "T3 里已有同名条目 " + t3settings.EntryID + "，内容不同。确认后才会覆盖。"
		return w
	case err != nil:
		w.BackupPath = res.BackupPath
		w.Message = err.Error()
		return w
	}
	w.OK, w.Action, w.BackupPath = true, res.Action, res.BackupPath
	switch res.Action {
	case "unchanged":
		w.Message = "T3 中已是相同的条目，未改动文件。"
	default:
		w.Message = "已写入 T3（" + res.Action + "），T3 会自动重新加载设置。"
	}
	return w
}

// Unregister removes only this installer's entry; optionally deletes the extracted files.
func (a *App) Unregister(removeFiles bool) WriteResult {
	a.mu.Lock()
	defer a.mu.Unlock()
	t3 := detect.DetectT3(a.env)
	w := WriteResult{Settings: t3.SettingsPath}
	if t3.OK {
		res, err := t3settings.Store{Path: t3.SettingsPath}.Unregister()
		if err != nil {
			w.Message = err.Error()
			return w
		}
		w.Action, w.BackupPath = res.Action, res.BackupPath
	} else {
		w.Action = "no-t3"
	}
	msg := map[string]string{"removed": "已从 T3 删除 " + t3settings.EntryID + "。", "absent": "T3 中没有本程序的条目。", "no-t3": "未找到 T3，跳过注册删除。"}[w.Action]
	if removeFiles {
		a.stopLoginServer()
		dir := a.installDir()
		if pkg.Inspect(dir, a.windows).Ours {
			if err := pkg.Remove(dir); err != nil {
				w.Message = msg + " 删除文件失败：" + err.Error()
				return w
			}
			msg += " 已删除 " + dir + "。"
		} else {
			msg += " 安装目录不存在或不是本程序创建的，未删除文件。"
		}
	}
	w.OK, w.Message = true, msg
	return w
}

// CheckUpdate compares the installed package with GitHub's latest release.
func (a *App) CheckUpdate() update.Check {
	info := pkg.Inspect(a.installDir(), a.windows)
	ctx, cancel := context.WithTimeout(a.context(), 20*time.Second)
	defer cancel()
	rel, err := a.upd.Latest(ctx)
	if err != nil {
		if errors.Is(err, update.ErrNoRelease) {
			return update.Check{
				Current:   info.Version,
				NoRelease: true,
				PageURL:   "https://github.com/" + update.DefaultRepo + "/releases",
				Message:   "GitHub 仓库（" + update.DefaultRepo + "）当前尚未发布正式版本，暂无需更新。",
			}
		}
		return update.Check{Current: info.Version, Message: "检查更新失败：" + err.Error()}
	}
	return update.Decide(info.Version, rel, pkg.AssetName)
}

// ApplyUpdate downloads and installs the latest release.
func (a *App) ApplyUpdate() InstallResult {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.stopLoginServer()
	p, err := a.downloadLatest()
	if err != nil {
		return InstallResult{Message: "更新失败：" + err.Error()}
	}
	defer os.Remove(p)
	return a.installFrom(p, "GitHub Releases")
}

// OpenURL opens a link in the system browser (release page etc.).
func (a *App) OpenURL(u string) { _ = a.openURL(u) }
