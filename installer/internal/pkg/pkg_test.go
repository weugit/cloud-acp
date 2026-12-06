package pkg

import (
	"archive/zip"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func makeZip(t *testing.T, files map[string]string) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), AssetName)
	f, _ := os.Create(p)
	w := zip.NewWriter(f)
	for name, body := range files {
		e, _ := w.Create(name)
		e.Write([]byte(body))
	}
	w.Close()
	f.Close()
	return p
}

var good = map[string]string{
	"node.exe":            "MZfake",
	"dist/src/cli.js":     "console.log(1)",
	"package.json":        `{"name":"@weugit/cloud-acp","version":"0.1.1"}`,
	"node_modules/x/a.js": "",
}

func TestInstallInspectUpdateRemove(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "cloud-acp")
	info, err := Install(makeZip(t, good), dir, true)
	if err != nil {
		t.Fatal(err)
	}
	if !info.Installed || !info.Ours || info.Version != "0.1.1" || info.ScriptPath != filepath.Join(dir, "dist", "src", "cli.js") {
		t.Fatalf("%+v", info)
	}
	v2 := map[string]string{}
	for k, v := range good {
		v2[k] = v
	}
	v2["package.json"] = `{"version":"0.2.0"}`
	info, err = Install(makeZip(t, v2), dir, true)
	if err != nil || info.Version != "0.2.0" {
		t.Fatalf("update: %+v %v", info, err)
	}
	left, _ := filepath.Glob(dir + ".*")
	if len(left) != 0 {
		t.Fatalf("staging/old dirs left: %v", left)
	}
	if err := Remove(dir); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatal("not removed")
	}
}

func TestRefusesForeignDirAndBadZips(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "cloud-acp")
	os.MkdirAll(dir, 0o755)
	os.WriteFile(filepath.Join(dir, "user-file.txt"), []byte("keep"), 0o644)
	if _, err := Install(makeZip(t, good), dir, true); err == nil {
		t.Fatal("overwrote a foreign dir")
	}
	if err := Remove(dir); err == nil {
		t.Fatal("removed a foreign dir")
	}
	if _, err := os.Stat(filepath.Join(dir, "user-file.txt")); err != nil {
		t.Fatal("user file lost")
	}
	empty := filepath.Join(t.TempDir(), "x")
	if _, err := Install(makeZip(t, map[string]string{"../evil.txt": "x", "node.exe": "", "dist/src/cli.js": ""}), empty, true); err == nil || !strings.Contains(err.Error(), "越界") {
		t.Fatalf("zip slip not rejected: %v", err)
	}
	if _, err := Install(makeZip(t, map[string]string{"readme.txt": "x"}), empty, true); err == nil {
		t.Fatal("accepted zip without node/cli.js")
	}
}

func TestVerifySum(t *testing.T) {
	z := makeZip(t, good)
	sum, _ := SHA256File(z)
	if err := VerifySum(z, sum+"  "+AssetName+"\n"); err != nil {
		t.Fatal(err)
	}
	if err := VerifySum(z, strings.Repeat("0", 64)+"  x"); err == nil {
		t.Fatal("mismatch accepted")
	}
	if err := VerifySum(z, "garbage"); err == nil {
		t.Fatal("garbage accepted")
	}
}
