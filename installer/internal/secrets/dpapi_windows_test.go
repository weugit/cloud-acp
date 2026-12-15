//go:build windows

package secrets

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
)

func TestWindowsDPAPIRoundTrip(t *testing.T) {
	enc, err := Default()
	if err != nil {
		t.Fatalf("Default DPAPI: %v", err)
	}
	if enc.Name() != "dpapi-user" {
		t.Fatalf("unexpected encrypter name: %s", enc.Name())
	}
	s := Store{Dir: filepath.Join(t.TempDir(), "secrets"), Enc: enc}
	plain := []byte("gho_real_dpapi_windows_secret_987654")
	if err := s.Put("oauth-github-access_token", plain); err != nil {
		t.Fatalf("Put: %v", err)
	}
	raw, err := os.ReadFile(filepath.Join(s.Dir, "oauth-github-access_token.bin"))
	if err != nil {
		t.Fatalf("ReadFile: %v", err)
	}
	if bytes.Contains(raw, plain) {
		t.Fatal("DPAPI output contains plaintext token")
	}
	got, err := s.Get("oauth-github-access_token")
	if err != nil {
		t.Fatalf("Get: %v", err)
	}
	if !bytes.Equal(got, plain) {
		t.Fatalf("round-trip mismatch: got %q want %q", got, plain)
	}
}
