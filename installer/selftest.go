package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/weugit/cloud-acp/installer/internal/detect"
	"github.com/weugit/cloud-acp/installer/internal/secrets"
	"github.com/weugit/cloud-acp/installer/internal/t3settings"
)

// overrideEnv forces T3CODE_HOME to a sandbox dir.
type overrideEnv struct {
	detect.OSEnv
	vars map[string]string
}

func (e overrideEnv) Getenv(k string) string {
	if v, ok := e.vars[k]; ok {
		return v
	}
	return os.Getenv(k)
}

type step struct {
	Name   string `json:"name"`
	OK     bool   `json:"ok"`
	Detail string `json:"detail"`
}

type selftestReport struct {
	Version string `json:"version"`
	OS      string `json:"os"`
	T3Home  string `json:"t3Home"`
	Steps   []step `json:"steps"`
	Passed  int    `json:"passed"`
	Failed  int    `json:"failed"`
}

// runSelftest exercises detection, settings edits and DPAPI against a sandbox T3 home only.
func runSelftest(args []string) int {
	var t3Home, out string
	for i := 0; i < len(args); i++ {
		switch args[i] {
		case "--t3-home":
			if i+1 < len(args) {
				t3Home = args[i+1]
				i++
			}
		case "--out":
			if i+1 < len(args) {
				out = args[i+1]
				i++
			}
		}
	}
	rep := selftestReport{Version: Version, OS: runtime.GOOS + "/" + runtime.GOARCH, T3Home: t3Home}
	add := func(name string, ok bool, detail string, a ...any) {
		rep.Steps = append(rep.Steps, step{Name: name, OK: ok, Detail: fmt.Sprintf(detail, a...)})
	}
	finish := func() int {
		for _, s := range rep.Steps {
			if s.OK {
				rep.Passed++
			} else {
				rep.Failed++
			}
		}
		b, _ := json.MarshalIndent(rep, "", "  ")
		if out != "" {
			_ = os.WriteFile(out, b, 0o644)
		}
		fmt.Println(string(b))
		if rep.Failed > 0 {
			return 1
		}
		return 0
	}

	if err := guardSandbox(t3Home); err != nil {
		add("sandbox-guard", false, "%v", err)
		return finish()
	}
	add("sandbox-guard", true, "T3 home is a sandbox: %s", t3Home)
	env := overrideEnv{vars: map[string]string{"T3CODE_HOME": t3Home}}

	t3 := detect.DetectT3(env)
	add("detect-t3", t3.OK && t3.Source == "T3CODE_HOME", "%s via %s: %s", t3.SettingsPath, t3.Source, t3.Message)
	if !t3.OK {
		return finish()
	}
	missing := detect.DetectT3(overrideEnv{vars: map[string]string{"T3CODE_HOME": filepath.Join(t3Home, "does-not-exist")}})
	add("detect-t3-missing", !missing.OK, "%s", missing.Message)

	installDir := detect.DefaultInstallDir(env)
	node := detect.DetectNode(env, detect.NodeInputs{T3InstallDir: detect.DefaultT3InstallDir(env), InstallDir: installDir, Windows: runtime.GOOS == "windows"})
	add("detect-node", node.OK, "kind=%s commandPath=%s env=%v reason=%s %s", node.Kind, node.CommandPath, node.Env, node.Reason, node.Message)

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	net := detect.CheckNetwork(ctx, nil, detect.DefaultNetTargets)
	cancel()
	var probes []string
	for _, p := range net.Probes {
		probes = append(probes, fmt.Sprintf("%s=%d%s(%dms)", p.Name, p.Status, p.Error, p.Millis))
	}
	add("network", net.OK, "%s", strings.Join(probes, " "))

	store := t3settings.Store{Path: t3.SettingsPath}
	orig, err := store.Read()
	if err != nil {
		add("read-settings", false, "%v", err)
		return finish()
	}
	before, err := t3settings.Parse(orig)
	add("parse-settings", err == nil, "providers=%d err=%v", countProviders(before), err)
	if err != nil {
		return finish()
	}
	cmdPath := node.CommandPath
	if cmdPath == "" {
		cmdPath = filepath.Join(installDir, "node.exe")
	}
	var envs []t3settings.EnvVar
	for k, v := range node.Env {
		envs = append(envs, t3settings.EnvVar{Name: k, Value: v})
	}
	entry := t3settings.NewEntry(cmdPath, filepath.Join(installDir, "dist", "src", "cli.js"), "smart-router", envs)

	res, err := store.Register(entry, false)
	add("register", err == nil && res.Changed, "action=%s backup=%s err=%v", res.Action, filepath.Base(res.BackupPath), err)
	if err == nil {
		bak, _ := os.ReadFile(res.BackupPath)
		add("backup-identical", bytes.Equal(bak, orig), "backup bytes == original: %v", bytes.Equal(bak, orig))
		after, _ := store.Read()
		doc, perr := t3settings.Parse(after)
		got, _ := t3settings.Get(after, t3settings.EntryID)
		add("register-verify", perr == nil && got != nil && countProviders(doc) == countProviders(before)+1, "providers %d -> %d; entry=%s", countProviders(before), countProviders(doc), got)
		tmps, _ := filepath.Glob(filepath.Join(filepath.Dir(t3.SettingsPath), "*.tmp"))
		add("no-temp-files", len(tmps) == 0, "temp files left: %d", len(tmps))
	}
	res, err = store.Register(entry, false)
	add("idempotent", err == nil && res.Action == "unchanged", "action=%s err=%v", res.Action, err)

	cur, _ := store.Read()
	other := t3settings.NewEntry(`C:\elsewhere\node.exe`, `C:\elsewhere\cli.js`, "kiro-cloud", nil)
	_, err = store.Register(other, false)
	var ce *t3settings.ConflictError
	now, _ := store.Read()
	add("conflict-needs-confirm", errors.As(err, &ce) && bytes.Equal(cur, now), "err=%v unchanged=%v", err, bytes.Equal(cur, now))

	res, err = store.Unregister()
	final, _ := store.Read()
	add("unregister-roundtrip", err == nil && res.Action == "removed" && bytes.Equal(final, orig), "action=%s byte-identical-to-original=%v err=%v", res.Action, bytes.Equal(final, orig), err)

	malDir, _ := os.MkdirTemp(filepath.Dir(t3.SettingsPath), "malformed-")
	malPath := filepath.Join(malDir, "settings.json")
	malBytes := []byte(`{"providerInstances": {"x": 1,,}}`)
	_ = os.WriteFile(malPath, malBytes, 0o644)
	_, err = t3settings.Store{Path: malPath}.Register(entry, false)
	mal, _ := os.ReadFile(malPath)
	add("malformed-refused", errors.Is(err, t3settings.ErrMalformed) && bytes.Equal(mal, malBytes), "err=%v untouched=%v", err, bytes.Equal(mal, malBytes))
	_ = os.RemoveAll(malDir)

	enc, err := secrets.Default()
	if err != nil {
		add("dpapi", false, "%v", err)
	} else {
		dir, _ := os.MkdirTemp(t3Home, "secrets-")
		s := secrets.Store{Dir: dir, Enc: enc}
		secret := []byte("selftest-secret-" + fmt.Sprint(time.Now().UnixNano()))
		perr := s.Put("selftest", secret)
		raw, _ := os.ReadFile(filepath.Join(dir, "selftest.bin"))
		got, gerr := s.Get("selftest")
		ok := perr == nil && gerr == nil && bytes.Equal(got, secret) && !bytes.Contains(raw, secret)
		add("dpapi", ok, "encrypter=%s fileBytes=%d plaintextOnDisk=%v put=%v get=%v", enc.Name(), len(raw), bytes.Contains(raw, secret), perr, gerr)
		_ = os.RemoveAll(dir)
	}
	return finish()
}

func countProviders(doc map[string]any) int {
	pi, _ := doc["providerInstances"].(map[string]any)
	return len(pi)
}

// guardSandbox refuses to run against the real T3 home.
func guardSandbox(home string) error {
	if home == "" {
		return errors.New("--selftest 需要 --t3-home <沙箱目录>")
	}
	abs, err := filepath.Abs(home)
	if err != nil {
		return err
	}
	if userHome, err := os.UserHomeDir(); err == nil {
		real := filepath.Join(userHome, ".t3")
		if strings.EqualFold(filepath.Clean(abs), filepath.Clean(real)) {
			return fmt.Errorf("拒绝在真实的 T3 目录上自检：%s", abs)
		}
	}
	if env := os.Getenv("T3CODE_HOME"); env != "" && strings.EqualFold(filepath.Clean(env), filepath.Clean(abs)) {
		return fmt.Errorf("拒绝在当前 T3CODE_HOME 上自检：%s", abs)
	}
	if _, err := os.Stat(filepath.Join(abs, "userdata", "settings.json")); errors.Is(err, fs.ErrNotExist) {
		return fmt.Errorf("沙箱里没有 userdata\\settings.json：%s", abs)
	}
	return nil
}
