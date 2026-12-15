package t3settings

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func entry() Entry {
	return NewEntry(`C:\Users\wz\AppData\Local\cloud-acp\node.exe`, `C:\Users\wz\AppData\Local\cloud-acp\dist\src\cli.js`, "smart-router", nil)
}

func fixture(t *testing.T, name string) Store {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("testdata", name))
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	p := filepath.Join(dir, "settings.json")
	if err := os.WriteFile(p, raw, 0o644); err != nil {
		t.Fatal(err)
	}
	n := 0
	return Store{Path: p, Now: func() time.Time { n++; return time.Date(2026, 12, 7, 8, 0, n, 0, time.Local) }}
}

func mustRead(t *testing.T, s Store) []byte {
	t.Helper()
	b, err := s.Read()
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestRegisterRealShapeKeepsEverythingElse(t *testing.T) {
	s := fixture(t, "real-shape.json")
	orig := mustRead(t, s)
	res, err := s.Register(entry(), false)
	if err != nil {
		t.Fatal(err)
	}
	if !res.Changed || res.Action != "inserted" || res.BackupPath == "" {
		t.Fatalf("unexpected result %+v", res)
	}
	if !strings.HasPrefix(filepath.Base(res.BackupPath), "settings.json.bak-cloud-acp-20261207-0800") {
		t.Fatalf("backup name %s", res.BackupPath)
	}
	bak, _ := os.ReadFile(res.BackupPath)
	if !bytes.Equal(bak, orig) {
		t.Fatal("backup differs from original")
	}
	after := mustRead(t, s)
	// original bytes before the insertion point must be byte-identical (CRLF or LF)
	idx := bytes.Index(after, []byte(`"acpRegistry_cloud_acp_local"`))
	if idx < 0 {
		t.Fatal("entry not written")
	}
	sep := "," + detectNewline(orig) + "    "
	if !bytes.HasPrefix(orig, after[:idx-len(sep)]) {
		t.Fatal("bytes before the inserted entry changed")
	}
	if !bytes.Contains(after, []byte(`"numbers": 12345678901234567890`)) || !bytes.Contains(after, []byte(`\ud83d\ude00`)) {
		t.Fatal("other raw content was re-serialized")
	}
	got, err := Get(after, EntryID)
	if err != nil || got == nil {
		t.Fatal("entry missing", err)
	}
	for _, other := range []string{"acpRegistry_cloud_acp", "acpRegistry_cloud_acp_zero_dep", "acpRegistry_deepseek_harness", "opencode_wesoft_gemini"} {
		a, _ := Get(orig, other)
		b, _ := Get(after, other)
		if !bytes.Equal(a, b) {
			t.Fatalf("%s changed", other)
		}
	}
	// no temp files left behind
	files, _ := filepath.Glob(filepath.Join(filepath.Dir(s.Path), "*.tmp"))
	if len(files) != 0 {
		t.Fatalf("temp files left: %v", files)
	}
}

func TestRegisterIsIdempotent(t *testing.T) {
	s := fixture(t, "real-shape.json")
	if _, err := s.Register(entry(), false); err != nil {
		t.Fatal(err)
	}
	first := mustRead(t, s)
	res, err := s.Register(entry(), false)
	if err != nil {
		t.Fatal(err)
	}
	if res.Changed || res.Action != "unchanged" {
		t.Fatalf("second run should be a no-op: %+v", res)
	}
	if !bytes.Equal(first, mustRead(t, s)) {
		t.Fatal("file changed on idempotent re-run")
	}
	baks, _ := s.Backups()
	if len(baks) != 1 {
		t.Fatalf("expected 1 backup, got %d", len(baks))
	}
}

func TestExistingDifferentEntryNeedsConfirmation(t *testing.T) {
	s := fixture(t, "real-shape.json")
	if _, err := s.Register(entry(), false); err != nil {
		t.Fatal(err)
	}
	before := mustRead(t, s)
	e2 := NewEntry(`D:\other\node.exe`, `D:\other\cli.js`, "kiro-cloud", nil)
	_, err := s.Register(e2, false)
	var ce *ConflictError
	if !errors.As(err, &ce) || !errors.Is(err, ErrExists) || !bytes.Contains(ce.Existing, []byte("cloud-acp")) {
		t.Fatalf("want ConflictError with existing entry, got %v", err)
	}
	if !bytes.Equal(before, mustRead(t, s)) {
		t.Fatal("file changed without confirmation")
	}
	res, err := s.Register(e2, true)
	if err != nil || res.Action != "replaced" {
		t.Fatalf("overwrite failed: %+v %v", res, err)
	}
	got, _ := Get(mustRead(t, s), EntryID)
	if !bytes.Contains(got, []byte("kiro-cloud")) {
		t.Fatal("overwrite not applied")
	}
}

func TestUnregisterRemovesOnlyOwnEntryAndRestores(t *testing.T) {
	s := fixture(t, "real-shape.json")
	orig := mustRead(t, s)
	if _, err := s.Register(entry(), false); err != nil {
		t.Fatal(err)
	}
	res, err := s.Unregister()
	if err != nil || res.Action != "removed" || res.BackupPath == "" {
		t.Fatalf("unregister: %+v %v", res, err)
	}
	after := mustRead(t, s)
	if !bytes.Equal(after, orig) {
		t.Fatalf("register+unregister should round-trip byte-for-byte\n--- orig\n%s\n--- after\n%s", orig, after)
	}
	res, err = s.Unregister()
	if err != nil || res.Action != "absent" || res.Changed {
		t.Fatalf("second unregister should be a no-op: %+v %v", res, err)
	}
	// restore the backup taken just before unregister (which contains the entry)
	baks, _ := s.Backups()
	if err := s.Restore(baks[len(baks)-1]); err != nil {
		t.Fatal(err)
	}
	if got, _ := Get(mustRead(t, s), EntryID); got == nil {
		t.Fatal("restore did not bring back the entry")
	}
	if err := s.Restore(filepath.Join(t.TempDir(), "evil.json")); err == nil {
		t.Fatal("restore accepted a foreign file")
	}
}

func TestUnregisterNeverTouchesSimilarIDs(t *testing.T) {
	s := fixture(t, "real-shape.json")
	orig := mustRead(t, s)
	res, err := s.Unregister()
	if err != nil || res.Action != "absent" {
		t.Fatalf("%+v %v", res, err)
	}
	if !bytes.Equal(orig, mustRead(t, s)) {
		t.Fatal("file changed although own entry was absent")
	}
	if baks, _ := s.Backups(); len(baks) != 0 {
		t.Fatal("backup created for a no-op")
	}
}

func TestLenientCRLFFile(t *testing.T) {
	s := fixture(t, "lenient-crlf.json")
	orig := mustRead(t, s)
	if _, err := s.Register(entry(), false); err != nil {
		t.Fatal(err)
	}
	after := mustRead(t, s)
	if !bytes.Contains(after, []byte("// user comment")) || !bytes.Contains(after, []byte("/* inline */")) {
		t.Fatal("comments lost")
	}
	if bytes.Contains(bytes.ReplaceAll(after, []byte("\r\n"), nil), []byte("\n")) {
		t.Fatal("mixed line endings introduced")
	}
	if _, err := Parse(after); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Unregister(); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(orig, mustRead(t, s)) {
		t.Fatalf("CRLF round-trip differs:\n%q\n%q", orig, mustRead(t, s))
	}
}

func TestBOMAndEmptyAndMissingProviders(t *testing.T) {
	for _, name := range []string{"bom-empty.json", "no-providers.json"} {
		t.Run(name, func(t *testing.T) {
			s := fixture(t, name)
			orig := mustRead(t, s)
			if _, err := s.Register(entry(), false); err != nil {
				t.Fatal(err)
			}
			after := mustRead(t, s)
			if bytes.HasPrefix(orig, []byte{0xEF, 0xBB, 0xBF}) != bytes.HasPrefix(after, []byte{0xEF, 0xBB, 0xBF}) {
				t.Fatal("BOM handling changed")
			}
			if got, _ := Get(after, EntryID); got == nil {
				t.Fatal("entry missing")
			}
			if _, err := s.Unregister(); err != nil {
				t.Fatal(err)
			}
			if got, _ := Get(mustRead(t, s), EntryID); got != nil {
				t.Fatal("entry still present")
			}
		})
	}
}

func TestMalformedFileIsLeftUntouched(t *testing.T) {
	for _, name := range []string{"malformed.json", "providers-array.json"} {
		t.Run(name, func(t *testing.T) {
			s := fixture(t, name)
			orig := mustRead(t, s)
			if _, err := s.Register(entry(), false); !errors.Is(err, ErrMalformed) {
				t.Fatalf("want ErrMalformed, got %v", err)
			}
			if _, err := s.Unregister(); !errors.Is(err, ErrMalformed) {
				t.Fatalf("want ErrMalformed, got %v", err)
			}
			if !bytes.Equal(orig, mustRead(t, s)) {
				t.Fatal("malformed file was modified")
			}
			entries, _ := os.ReadDir(filepath.Dir(s.Path))
			if len(entries) != 1 {
				t.Fatalf("extra files created: %v", entries)
			}
		})
	}
}

func TestAtomicWriteRejectsInvalidData(t *testing.T) {
	s := fixture(t, "real-shape.json")
	orig := mustRead(t, s)
	if err := s.AtomicWrite([]byte("{not json")); err == nil {
		t.Fatal("expected rejection")
	}
	if !bytes.Equal(orig, mustRead(t, s)) {
		t.Fatal("file changed")
	}
}

func TestDuplicateOwnKeysAllRemoved(t *testing.T) {
	raw := []byte("{\n  \"providerInstances\": {\n    \"a\": 1,\n    \"" + EntryID + "\": {\"x\": 1},\n    \"b\": 2,\n    \"" + EntryID + "\": {\"x\": 2}\n  }\n}\n")
	out, action, err := Remove(raw, EntryID)
	if err != nil || action != "removed" {
		t.Fatal(action, err)
	}
	if bytes.Contains(out, []byte(EntryID)) {
		t.Fatalf("duplicate left:\n%s", out)
	}
	doc, _ := Parse(out)
	pi := doc["providerInstances"].(map[string]any)
	if len(pi) != 2 {
		t.Fatalf("unexpected members: %v", pi)
	}
}

func TestEnvironmentOmittedWhenEmptyIncludedWhenSet(t *testing.T) {
	s := fixture(t, "real-shape.json")
	if _, err := s.Register(entry(), false); err != nil {
		t.Fatal(err)
	}
	got, _ := Get(mustRead(t, s), EntryID)
	if bytes.Contains(got, []byte(`"environment"`)) {
		t.Fatalf("expected environment omitted when empty, got: %s", got)
	}
	withEnv := NewEntry(`C:\t3code\T3 Code (Beta).exe`, `C:\cloud-acp\dist\src\cli.js`, "smart-router", []EnvVar{
		{Name: "ELECTRON_RUN_AS_NODE", Value: "1", Sensitive: false},
	})
	if _, err := s.Register(withEnv, true); err != nil {
		t.Fatal(err)
	}
	got, _ = Get(mustRead(t, s), EntryID)
	if !bytes.Contains(got, []byte(`"ELECTRON_RUN_AS_NODE"`)) {
		t.Fatalf("expected ELECTRON_RUN_AS_NODE in entry, got: %s", got)
	}
}
