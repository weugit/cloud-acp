package detect

import (
	"context"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"path"
	"strings"
	"testing"
	"time"
)

type fakeInfo struct{ dir bool }

func (f fakeInfo) Name() string { return "" }
func (f fakeInfo) Size() int64  { return 0 }
func (f fakeInfo) Mode() fs.FileMode {
	if f.dir {
		return fs.ModeDir
	}
	return 0
}
func (f fakeInfo) ModTime() time.Time { return time.Time{} }
func (f fakeInfo) IsDir() bool        { return f.dir }
func (f fakeInfo) Sys() any           { return nil }

// fakeEnv uses Windows-style paths on any OS.
type fakeEnv struct {
	vars  map[string]string
	home  string
	files map[string]bool // path -> isDir
}

func (e fakeEnv) Getenv(k string) string   { return e.vars[k] }
func (e fakeEnv) HomeDir() (string, error) { return e.home, nil }
func (e fakeEnv) Join(p ...string) string  { return strings.Join(p, `\`) }
func (e fakeEnv) Stat(p string) (fs.FileInfo, error) {
	if d, ok := e.files[p]; ok {
		return fakeInfo{dir: d}, nil
	}
	return nil, fs.ErrNotExist
}
func (e fakeEnv) Glob(pat string) ([]string, error) {
	var out []string
	for f := range e.files {
		ok, _ := path.Match(strings.ReplaceAll(pat, `\`, "/"), strings.ReplaceAll(f, `\`, "/"))
		if ok {
			out = append(out, f)
		}
	}
	return out, nil
}

func TestDetectT3(t *testing.T) {
	home := `C:\Users\wz`
	t.Run("env var set", func(t *testing.T) {
		e := fakeEnv{vars: map[string]string{"T3CODE_HOME": `D:\t3home`}, home: home,
			files: map[string]bool{`D:\t3home\userdata\settings.json`: false, `C:\Users\wz\.t3\userdata\settings.json`: false}}
		r := DetectT3(e)
		if !r.OK || r.Source != "T3CODE_HOME" || r.SettingsPath != `D:\t3home\userdata\settings.json` {
			t.Fatalf("%+v", r)
		}
	})
	t.Run("env var set but missing does not fall back", func(t *testing.T) {
		e := fakeEnv{vars: map[string]string{"T3CODE_HOME": `D:\nothing`}, home: home,
			files: map[string]bool{`C:\Users\wz\.t3\userdata\settings.json`: false}}
		r := DetectT3(e)
		if r.OK || !strings.Contains(r.Message, "T3CODE_HOME") {
			t.Fatalf("%+v", r)
		}
	})
	t.Run("fallback to home", func(t *testing.T) {
		e := fakeEnv{vars: map[string]string{}, home: home, files: map[string]bool{`C:\Users\wz\.t3\userdata\settings.json`: false}}
		r := DetectT3(e)
		if !r.OK || r.Source != "home" || r.Home != `C:\Users\wz\.t3` {
			t.Fatalf("%+v", r)
		}
	})
	t.Run("missing", func(t *testing.T) {
		e := fakeEnv{vars: map[string]string{}, home: home, files: map[string]bool{`C:\Users\wz\.t3`: true}}
		r := DetectT3(e)
		if r.OK || !strings.Contains(r.Message, "没有找到 T3") {
			t.Fatalf("%+v", r)
		}
	})
	t.Run("settings is a directory", func(t *testing.T) {
		e := fakeEnv{vars: map[string]string{}, home: home, files: map[string]bool{`C:\Users\wz\.t3\userdata\settings.json`: true}}
		if r := DetectT3(e); r.OK {
			t.Fatalf("%+v", r)
		}
	})
}

func TestDetectNode(t *testing.T) {
	t3 := `C:\Users\wz\AppData\Local\Programs\t3code`
	inst := `C:\Users\wz\AppData\Local\cloud-acp`
	in := NodeInputs{T3InstallDir: t3, InstallDir: inst, Windows: true}
	t3exe := t3 + `\T3 Code (Beta).exe`
	uninst := t3 + `\Uninstall T3 Code (Beta).exe`
	cases := []struct {
		name  string
		files map[string]bool
		path  string
		kind  NodeKind
		cmd   string
	}{
		{"t3 ships node", map[string]bool{t3 + `\resources\bin\node.exe`: false, inst + `\node.exe`: false, t3exe: false}, "", NodeT3Bundled, t3 + `\resources\bin\node.exe`},
		{"portable preferred over electron", map[string]bool{inst + `\node.exe`: false, t3exe: false, uninst: false}, "", NodePortable, inst + `\node.exe`},
		{"electron fallback skips uninstaller", map[string]bool{t3exe: false, uninst: false}, "", NodeT3Electron, t3exe},
		{"electron prefers GA over Beta", map[string]bool{t3 + `\T3 Code.exe`: false, t3exe: false, uninst: false}, "", NodeT3Electron, t3 + `\T3 Code.exe`},
		{"system node", map[string]bool{`C:\nodejs\node.exe`: false}, `C:\nodejs`, NodeSystem, `C:\nodejs\node.exe`},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			e := fakeEnv{vars: map[string]string{"PATH": c.path}, files: c.files}
			r := DetectNode(e, in)
			if !r.OK || r.Kind != c.kind || r.CommandPath != c.cmd {
				t.Fatalf("%+v", r)
			}
			if c.kind == NodeT3Electron && r.Env["ELECTRON_RUN_AS_NODE"] != "1" {
				t.Fatal("missing ELECTRON_RUN_AS_NODE")
			}
		})
	}
	t.Run("nothing", func(t *testing.T) {
		r := DetectNode(fakeEnv{vars: map[string]string{}, files: map[string]bool{}}, in)
		if r.OK || r.Message == "" {
			t.Fatalf("%+v", r)
		}
	})
}

func TestDefaultDirs(t *testing.T) {
	e := fakeEnv{vars: map[string]string{"LOCALAPPDATA": `C:\Users\wz\AppData\Local`}}
	if got := DefaultInstallDir(e); got != `C:\Users\wz\AppData\Local\cloud-acp` {
		t.Fatal(got)
	}
	if got := DefaultT3InstallDir(e); got != `C:\Users\wz\AppData\Local\Programs\t3code` {
		t.Fatal(got)
	}
}

func TestCheckNetwork(t *testing.T) {
	ok := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodHead {
			t.Errorf("method %s", r.Method)
		}
		w.WriteHeader(http.StatusForbidden) // rate limited still means reachable
	}))
	defer ok.Close()
	bad := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(503) }))
	defer bad.Close()

	r := CheckNetwork(context.Background(), ok.Client(), []NetTarget{{"a", ok.URL}, {"b", ok.URL}})
	if !r.OK || len(r.Probes) != 2 || r.Probes[0].Status != 403 {
		t.Fatalf("%+v", r)
	}
	r = CheckNetwork(context.Background(), ok.Client(), []NetTarget{{"a", ok.URL}, {"down", bad.URL}})
	if r.OK || !strings.Contains(r.Message, "无法访问") {
		t.Fatalf("%+v", r)
	}
	r = CheckNetwork(context.Background(), &http.Client{Timeout: time.Second}, []NetTarget{{"refused", "http://127.0.0.1:1/"}})
	if r.OK || r.Probes[0].Error == "" {
		t.Fatalf("%+v", r)
	}
	getOnly := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodHead {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer getOnly.Close()
	r = CheckNetwork(context.Background(), getOnly.Client(), []NetTarget{{"get-fallback", getOnly.URL}})
	if !r.OK || r.Probes[0].Status != http.StatusOK {
		t.Fatalf("expected HEAD->GET fallback on 405: %+v", r)
	}
}
