package main

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"

	"github.com/weugit/cloud-acp/installer/internal/pkg"
	"github.com/weugit/cloud-acp/installer/internal/t3settings"
)

// TestAppRegisterUnregister drives the real bound methods against a sandbox T3 home and install dir.
func TestAppRegisterUnregister(t *testing.T) {
	base := t.TempDir()
	t3home := filepath.Join(base, "t3")
	settings := filepath.Join(t3home, "userdata", "settings.json")
	os.MkdirAll(filepath.Dir(settings), 0o755)
	orig, _ := os.ReadFile("internal/t3settings/testdata/real-shape.json")
	os.WriteFile(settings, orig, 0o644)
	inst := filepath.Join(base, "cloud-acp")
	os.MkdirAll(filepath.Join(inst, "dist", "src"), 0o755)
	os.WriteFile(filepath.Join(inst, "node"), []byte("bin"), 0o755)
	os.WriteFile(filepath.Join(inst, "dist", "src", "cli.js"), []byte(""), 0o644)
	os.WriteFile(filepath.Join(inst, "package.json"), []byte(`{"version":"0.1.1"}`), 0o644)
	os.WriteFile(filepath.Join(inst, pkg.Marker), []byte("{}"), 0o644)
	t.Setenv("T3CODE_HOME", t3home)
	t.Setenv("CLOUD_ACP_INSTALL_DIR", inst)
	t.Setenv("CLOUD_ACP_T3_INSTALL_DIR", filepath.Join(base, "no-t3-install"))
	t.Setenv("PATH", "")

	a := NewApp()
	a.windows = false
	plan := a.PlanRegistration()
	if !plan.OK || plan.Existing != nil || plan.Node.Kind != "portable" {
		t.Fatalf("plan: %+v", plan)
	}
	w := a.Register(false)
	if !w.OK || w.Action != "inserted" || w.BackupPath == "" {
		t.Fatalf("register: %+v", w)
	}
	got, _ := t3settings.Get(mustRead(t, settings), t3settings.EntryID)
	if !bytes.Contains(got, []byte(filepath.Join(inst, "dist", "src", "cli.js"))) || !bytes.Contains(got, []byte(`"smart-router"`)) {
		t.Fatalf("entry: %s", got)
	}
	if w := a.Register(false); !w.OK || w.Action != "unchanged" {
		t.Fatalf("re-register: %+v", w)
	}
	if p := a.PlanRegistration(); !p.Same {
		t.Fatalf("plan after register should be same: %+v", p)
	}
	w = a.Unregister(true)
	if !w.OK || w.Action != "removed" {
		t.Fatalf("unregister: %+v", w)
	}
	if !bytes.Equal(mustRead(t, settings), orig) {
		t.Fatal("settings not restored byte-for-byte")
	}
	if _, err := os.Stat(inst); !os.IsNotExist(err) {
		t.Fatal("install dir not removed")
	}
	// missing T3 blocks registration and leaves nothing behind
	t.Setenv("T3CODE_HOME", filepath.Join(base, "nope"))
	if w := a.Register(false); w.OK {
		t.Fatalf("registered without T3: %+v", w)
	}
}

func mustRead(t *testing.T, p string) []byte {
	t.Helper()
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	return b
}
