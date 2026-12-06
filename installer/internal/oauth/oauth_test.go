package oauth

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/weugit/cloud-acp/installer/internal/secrets"
)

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

// mockIdP is a minimal OAuth server: /authorize redirects back with a code, /token checks PKCE.
type mockIdP struct {
	mu         sync.Mutex
	challenges map[string]string // code -> challenge
	tamper     func(url.Values)  // modifies the redirect query (e.g. wrong state)
	tokenCalls int
}

func (m *mockIdP) handler(t *testing.T) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/authorize", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		if q.Get("code_challenge_method") != "S256" || q.Get("client_id") != "test-client" || q.Get("response_type") != "code" {
			http.Error(w, "bad request", 400)
			return
		}
		if !strings.HasPrefix(q.Get("redirect_uri"), "http://127.0.0.1:") {
			http.Error(w, "bad redirect", 400)
			return
		}
		code := "code-" + q.Get("state")[:6]
		m.mu.Lock()
		m.challenges[code] = q.Get("code_challenge")
		m.mu.Unlock()
		back := url.Values{"code": {code}, "state": {q.Get("state")}}
		if m.tamper != nil {
			m.tamper(back)
		}
		http.Redirect(w, r, q.Get("redirect_uri")+"?"+back.Encode(), http.StatusFound)
	})
	mux.HandleFunc("/token", func(w http.ResponseWriter, r *http.Request) {
		m.mu.Lock()
		m.tokenCalls++
		m.mu.Unlock()
		_ = r.ParseForm()
		m.mu.Lock()
		ch, ok := m.challenges[r.PostForm.Get("code")]
		m.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		if !ok || Challenge(r.PostForm.Get("code_verifier")) != ch || r.PostForm.Get("grant_type") != "authorization_code" {
			w.WriteHeader(400)
			w.Write([]byte(`{"error":"invalid_grant"}`))
			return
		}
		w.Write([]byte(`{"access_token":"at-SECRET-123456","refresh_token":"rt-SECRET-654321","token_type":"bearer","expires_in":3600}`))
	})
	return mux
}

func setup(t *testing.T, tamper func(url.Values)) (*mockIdP, Flow) {
	idp := &mockIdP{challenges: map[string]string{}, tamper: tamper}
	srv := httptest.NewServer(idp.handler(t))
	t.Cleanup(srv.Close)
	env := map[string]string{
		"CLOUD_ACP_OAUTH_GITHUB_CLIENT_ID": "test-client",
		"CLOUD_ACP_OAUTH_GITHUB_AUTH_URL":  srv.URL + "/authorize",
		"CLOUD_ACP_OAUTH_GITHUB_TOKEN_URL": srv.URL + "/token",
	}
	p, _ := Find(Providers(func(k string) string { return env[k] }), "github")
	f := Flow{
		Provider: p,
		Secrets:  secrets.Store{Dir: filepath.Join(t.TempDir(), "secrets"), Enc: fakeEnc{}},
		Timeout:  5 * time.Second,
		// the "system browser": follows the IdP redirect to our loopback callback
		OpenBrowser: func(u string) error {
			go func() {
				resp, err := http.Get(u)
				if err == nil {
					resp.Body.Close()
				}
			}()
			return nil
		},
	}
	return idp, f
}

func TestProvidersDisabledWithoutClientID(t *testing.T) {
	for _, p := range Providers(func(string) string { return "" }) {
		if p.Kind == KindPKCE && p.Enabled {
			t.Fatalf("%s enabled without client id", p.ID)
		}
		if p.Kind == KindCloudACPCLI && (!p.Enabled || p.Vendor == "") {
			t.Fatalf("%s should be enabled CLI login", p.ID)
		}
	}
	_, err := Flow{Provider: Providers(func(string) string { return "" })[3]}.Run(context.Background())
	if err == nil {
		t.Fatal("ran without client id")
	}
}

func TestPKCEFlowStoresEncryptedToken(t *testing.T) {
	idp, f := setup(t, nil)
	res, err := f.Run(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(res.StoredNames) != 2 || res.ExpiresAt == "" {
		t.Fatalf("%+v", res)
	}
	for _, n := range res.StoredNames {
		raw, _ := os.ReadFile(filepath.Join(f.Secrets.Dir, n+".bin"))
		if bytes.Contains(raw, []byte("-SECRET-")) {
			t.Fatal("token stored in plaintext")
		}
	}
	got, err := f.Secrets.Get("oauth-github-access_token")
	if err != nil || string(got) != "at-SECRET-123456" {
		t.Fatalf("%q %v", got, err)
	}
	if idp.tokenCalls != 1 {
		t.Fatal("token endpoint not called once")
	}
}

func TestStateMismatchRejected(t *testing.T) {
	idp, f := setup(t, func(v url.Values) { v.Set("state", "forged-state-value") })
	_, err := f.Run(context.Background())
	if !errors.Is(err, ErrStateMismatch) {
		t.Fatalf("want state mismatch, got %v", err)
	}
	if idp.tokenCalls != 0 {
		t.Fatal("token exchanged despite bad state")
	}
	if len(f.Secrets.List()) != 0 {
		t.Fatal("something stored")
	}
}

func TestDeniedAndBadVerifier(t *testing.T) {
	_, f := setup(t, func(v url.Values) { v.Del("code"); v.Set("error", "access_denied") })
	if _, err := f.Run(context.Background()); !errors.Is(err, ErrDenied) {
		t.Fatalf("want denied, got %v", err)
	}
	// code from a different session -> PKCE check fails at token endpoint
	_, f = setup(t, func(v url.Values) { v.Set("code", "code-unknown") })
	if _, err := f.Run(context.Background()); err == nil || !strings.Contains(err.Error(), "invalid_grant") {
		t.Fatalf("want invalid_grant, got %v", err)
	}
	if len(f.Secrets.List()) != 0 {
		t.Fatal("stored after failure")
	}
}

func TestTimeout(t *testing.T) {
	_, f := setup(t, nil)
	f.OpenBrowser = func(string) error { return nil } // user never completes login
	f.Timeout = 200 * time.Millisecond
	if _, err := f.Run(context.Background()); !errors.Is(err, ErrTimeout) {
		t.Fatalf("want timeout, got %v", err)
	}
}
