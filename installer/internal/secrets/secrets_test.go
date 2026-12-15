package secrets

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
)

// fakeEnc XORs with a key and prefixes a tag; good enough to prove nothing is stored in plaintext.
type fakeEnc struct{}

func (fakeEnc) Name() string { return "fake" }
func (fakeEnc) Encrypt(p []byte) ([]byte, error) {
	out := []byte("enc:")
	for _, b := range p {
		out = append(out, b^0x5a)
	}
	return out, nil
}
func (fakeEnc) Decrypt(b []byte) ([]byte, error) {
	b = bytes.TrimPrefix(b, []byte("enc:"))
	out := make([]byte, len(b))
	for i, c := range b {
		out[i] = c ^ 0x5a
	}
	return out, nil
}

type plainEnc struct{ fakeEnc }

func (plainEnc) Encrypt(p []byte) ([]byte, error) { return p, nil }

func TestStoreRoundTrip(t *testing.T) {
	s := Store{Dir: filepath.Join(t.TempDir(), "secrets"), Enc: fakeEnc{}}
	secret := []byte("gho_supersecrettoken123")
	if err := s.Put("oauth-github-access_token", secret); err != nil {
		t.Fatal(err)
	}
	raw, _ := os.ReadFile(filepath.Join(s.Dir, "oauth-github-access_token.bin"))
	if bytes.Contains(raw, secret) {
		t.Fatal("plaintext on disk")
	}
	got, err := s.Get("oauth-github-access_token")
	if err != nil || !bytes.Equal(got, secret) {
		t.Fatalf("%s %v", got, err)
	}
	if l := s.List(); len(l) != 1 || l[0] != "oauth-github-access_token" {
		t.Fatal(l)
	}
	if err := s.Delete("oauth-github-access_token"); err != nil {
		t.Fatal(err)
	}
	if err := s.Delete("oauth-github-access_token"); err != nil {
		t.Fatal("delete of missing should be ok")
	}
}

func TestStoreRejectsBadNamesAndPlaintextEncrypter(t *testing.T) {
	s := Store{Dir: t.TempDir(), Enc: fakeEnc{}}
	for _, n := range []string{"../x", "a/b", "", "a\\b"} {
		if err := s.Put(n, []byte("v")); err == nil {
			t.Fatalf("accepted %q", n)
		}
	}
	if err := (Store{Dir: t.TempDir(), Enc: plainEnc{}}).Put("x", []byte("secretvalue")); err == nil {
		t.Fatal("accepted plaintext encrypter")
	}
	if err := (Store{Dir: t.TempDir()}).Put("x", []byte("v")); err != ErrUnsupported {
		t.Fatal(err)
	}
}

func TestResolveHome(t *testing.T) {
	env := func(m map[string]string) func(string) string { return func(k string) string { return m[k] } }
	base := t.TempDir()
	custom := filepath.Join(t.TempDir(), "custom-cloud-acp")
	if got := ResolveHome(env(nil), base); got != filepath.Join(base, ".cloud-acp") {
		t.Fatalf("got %q want %q", got, filepath.Join(base, ".cloud-acp"))
	}
	if got := ResolveHome(env(map[string]string{"CLOUD_ACP_HOME": custom}), base); got != custom {
		t.Fatalf("got %q want %q", got, custom)
	}
	if got := ResolveHome(env(map[string]string{"CLOUD_ACP_HOME": "~/x"}), base); got != filepath.Join(base, "x") {
		t.Fatalf("got %q want %q", got, filepath.Join(base, "x"))
	}
}
