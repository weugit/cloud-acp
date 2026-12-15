// Package oauth implements the installer's login step.
//
// Two kinds of providers exist:
//   - KindCloudACPCLI: cloud-acp's own allowlisted CLI logins (codex-cloud, kiro-cloud,
//     antigravity-cloud, see src/setup/cli-login.ts). The installer launches cloud-acp's
//     login center (`node cli.js setup --vendor <id>`), which runs the backend's official
//     CLI and its browser OAuth. Those CLIs keep their own tokens.
//   - KindPKCE: a generic browser OAuth 2.0 authorization-code flow with PKCE (S256) and a
//     127.0.0.1 loopback callback. Tokens are stored encrypted with secrets.Store.
//     No real client IDs ship with cloud-acp, so these providers are disabled until a client
//     ID is configured through environment variables.
package oauth

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/weugit/cloud-acp/installer/internal/secrets"
)

type Kind string

const (
	KindCloudACPCLI Kind = "cloud-acp-cli"
	KindPKCE        Kind = "oauth-pkce"
)

// Provider describes one login option.
type Provider struct {
	ID           string   `json:"id"`
	Name         string   `json:"name"`
	Kind         Kind     `json:"kind"`
	Vendor       string   `json:"vendor,omitempty"` // cloud-acp vendor id for CLI logins
	CLI          string   `json:"cli,omitempty"`
	AuthURL      string   `json:"authUrl,omitempty"`
	TokenURL     string   `json:"tokenUrl,omitempty"`
	ClientID     string   `json:"-"`
	ClientSecret string   `json:"-"` // public "desktop" secret some IdPs require; never a real secret
	Scopes       []string `json:"scopes,omitempty"`
	Enabled      bool     `json:"enabled"`
	Note         string   `json:"note"`
	Tested       string   `json:"tested"`
}

// Providers returns the login options. getenv supplies optional client IDs:
// CLOUD_ACP_OAUTH_<ID>_CLIENT_ID / _CLIENT_SECRET / _AUTH_URL / _TOKEN_URL.
func Providers(getenv func(string) string) []Provider {
	list := []Provider{
		{ID: "kiro-cloud", Name: "Kiro（Google / GitHub 登录）", Kind: KindCloudACPCLI, Vendor: "kiro-cloud", CLI: "kiro-cli login",
			Note: "打开 cloud-acp 登录中心，调用 Kiro 官方 CLI 在系统浏览器完成授权。", Tested: "复用本机 kiro-cli 授权态"},
		{ID: "antigravity-cloud", Name: "Antigravity（Google 登录）", Kind: KindCloudACPCLI, Vendor: "antigravity-cloud", CLI: "agy acp (oauth-personal)",
			Note: "打开 cloud-acp 登录中心，通过 ACP 触发 Google 浏览器授权。", Tested: "复用本机 agy CLI 授权态"},
		{ID: "codex-cloud", Name: "Codex Cloud（ChatGPT 登录）", Kind: KindCloudACPCLI, Vendor: "codex-cloud", CLI: "codex login",
			Note: "打开 cloud-acp 登录中心，调用 Codex 官方 CLI 登录 ChatGPT。", Tested: "复用本机 codex CLI 授权态"},
		{ID: "github", Name: "GitHub OAuth（PKCE）", Kind: KindPKCE,
			AuthURL: "https://github.com/login/oauth/authorize", TokenURL: "https://github.com/login/oauth/access_token",
			Scopes: []string{"read:user"}, Tested: "需配置 OAuth Client ID"},
		{ID: "google", Name: "Google OAuth（PKCE）", Kind: KindPKCE,
			AuthURL: "https://accounts.google.com/o/oauth2/v2/auth", TokenURL: "https://oauth2.googleapis.com/token",
			Scopes: []string{"openid", "email"}, Tested: "需配置 OAuth Client ID"},
	}
	for i := range list {
		p := &list[i]
		if p.Kind == KindCloudACPCLI {
			p.Enabled = true
			continue
		}
		pre := "CLOUD_ACP_OAUTH_" + strings.ToUpper(strings.ReplaceAll(p.ID, "-", "_")) + "_"
		p.ClientID = getenv(pre + "CLIENT_ID")
		p.ClientSecret = getenv(pre + "CLIENT_SECRET")
		if v := getenv(pre + "AUTH_URL"); v != "" {
			p.AuthURL = v
		}
		if v := getenv(pre + "TOKEN_URL"); v != "" {
			p.TokenURL = v
		}
		p.Enabled = p.ClientID != ""
		if p.Enabled {
			p.Note = "系统浏览器打开授权页，本机 127.0.0.1 回调接收授权码（state + PKCE 校验），令牌用 DPAPI 加密保存。"
		} else {
			p.Note = "尚未配置 OAuth client id（环境变量 " + pre + "CLIENT_ID），暂不可用。"
		}
	}
	return list
}

// Find returns a provider by id.
func Find(list []Provider, id string) (Provider, bool) {
	for _, p := range list {
		if p.ID == id {
			return p, true
		}
	}
	return Provider{}, false
}

var (
	ErrStateMismatch = errors.New("回调的 state 不匹配，已拒绝（可能是伪造的回调）")
	ErrDenied        = errors.New("授权被拒绝或取消")
	ErrTimeout       = errors.New("等待浏览器授权超时")
)

// Token is what the token endpoint returned.
type Token struct {
	AccessToken  string `json:"access_token"`
	RefreshToken string `json:"refresh_token,omitempty"`
	TokenType    string `json:"token_type,omitempty"`
	ExpiresIn    int64  `json:"expires_in,omitempty"`
	Scope        string `json:"scope,omitempty"`
	Error        string `json:"error,omitempty"`
	ErrorDesc    string `json:"error_description,omitempty"`
}

// Result is returned to the UI (no secret values).
type Result struct {
	Provider    string   `json:"provider"`
	StoredNames []string `json:"storedNames"`
	SecretsDir  string   `json:"secretsDir"`
	ExpiresAt   string   `json:"expiresAt,omitempty"`
}

// Flow runs one PKCE login.
type Flow struct {
	Provider    Provider
	Secrets     secrets.Store
	OpenBrowser func(string) error
	HTTP        *http.Client
	Timeout     time.Duration
	ListenAddr  string // default 127.0.0.1:0
	Now         func() time.Time
}

func randomString(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return base64.RawURLEncoding.EncodeToString(b)
}

// Challenge returns the S256 PKCE challenge for a verifier.
func Challenge(verifier string) string {
	sum := sha256.Sum256([]byte(verifier))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

type callback struct {
	code string
	err  error
}

// Run performs the full flow and stores the tokens encrypted.
func (f Flow) Run(ctx context.Context) (Result, error) {
	p := f.Provider
	if p.Kind != KindPKCE || !p.Enabled || p.ClientID == "" {
		return Result{}, fmt.Errorf("提供方 %s 未配置 client id", p.ID)
	}
	if f.Timeout == 0 {
		f.Timeout = 5 * time.Minute
	}
	addr := f.ListenAddr
	if addr == "" {
		addr = "127.0.0.1:0"
	}
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return Result{}, fmt.Errorf("无法启动本地回调端口：%w", err)
	}
	defer ln.Close()
	port := ln.Addr().(*net.TCPAddr).Port
	redirect := fmt.Sprintf("http://127.0.0.1:%d/callback", port)
	state := randomString(32)
	verifier := randomString(48) // 64 chars, within RFC 7636's 43..128

	results := make(chan callback, 1)
	deliver := func(c callback) {
		select {
		case results <- c:
		default:
		}
	}
	srv := &http.Server{ReadHeaderTimeout: 10 * time.Second, Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/callback" || r.Method != http.MethodGet {
			http.NotFound(w, r)
			return
		}
		if h := r.Host; h != fmt.Sprintf("127.0.0.1:%d", port) && h != fmt.Sprintf("localhost:%d", port) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		q := r.URL.Query()
		got := q.Get("state")
		if subtle.ConstantTimeCompare([]byte(got), []byte(state)) != 1 {
			writePage(w, http.StatusBadRequest, "登录失败", "state 校验未通过，已拒绝此回调。请回到安装程序重试。")
			deliver(callback{err: ErrStateMismatch})
			return
		}
		if e := q.Get("error"); e != "" {
			detail := e
			if desc := q.Get("error_description"); desc != "" {
				detail += "（" + desc + "）"
			}
			writePage(w, http.StatusOK, "登录已取消", "授权未完成："+detail)
			deliver(callback{err: fmt.Errorf("%w：%s", ErrDenied, detail)})
			return
		}
		code := q.Get("code")
		if code == "" {
			writePage(w, http.StatusBadRequest, "登录失败", "回调里没有授权码。")
			deliver(callback{err: errors.New("回调缺少 code")})
			return
		}
		writePage(w, http.StatusOK, "登录成功", "可以关闭此页面，回到 cloud-acp 安装程序。")
		deliver(callback{code: code})
	})}
	go srv.Serve(ln)
	defer func() {
		shutCtx, shutCancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
		defer shutCancel()
		_ = srv.Shutdown(shutCtx)
	}()

	q := url.Values{}
	q.Set("response_type", "code")
	q.Set("client_id", p.ClientID)
	q.Set("redirect_uri", redirect)
	q.Set("scope", strings.Join(p.Scopes, " "))
	q.Set("state", state)
	q.Set("code_challenge", Challenge(verifier))
	q.Set("code_challenge_method", "S256")
	sep := "?"
	if strings.Contains(p.AuthURL, "?") {
		sep = "&"
	}
	authURL := p.AuthURL + sep + q.Encode()
	if f.OpenBrowser == nil {
		return Result{}, errors.New("没有可用的浏览器启动方式")
	}
	if err := f.OpenBrowser(authURL); err != nil {
		return Result{}, fmt.Errorf("无法打开系统浏览器：%w", err)
	}

	ctx, cancel := context.WithTimeout(ctx, f.Timeout)
	defer cancel()
	var cb callback
	select {
	case cb = <-results:
	case <-ctx.Done():
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return Result{}, ErrTimeout
		}
		return Result{}, ctx.Err()
	}
	if cb.err != nil {
		return Result{}, cb.err
	}
	tok, err := f.exchange(ctx, cb.code, redirect, verifier)
	if err != nil {
		return Result{}, err
	}
	return f.store(tok)
}

func (f Flow) exchange(ctx context.Context, code, redirect, verifier string) (Token, error) {
	p := f.Provider
	form := url.Values{}
	form.Set("grant_type", "authorization_code")
	form.Set("code", code)
	form.Set("redirect_uri", redirect)
	form.Set("client_id", p.ClientID)
	form.Set("code_verifier", verifier)
	if p.ClientSecret != "" {
		form.Set("client_secret", p.ClientSecret)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, p.TokenURL, strings.NewReader(form.Encode()))
	if err != nil {
		return Token{}, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Accept", "application/json")
	client := f.HTTP
	if client == nil {
		client = &http.Client{Timeout: 30 * time.Second}
	}
	resp, err := client.Do(req)
	if err != nil {
		return Token{}, fmt.Errorf("换取令牌失败：%w", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	var tok Token
	if err := json.Unmarshal(body, &tok); err != nil {
		vals, perr := url.ParseQuery(string(body)) // GitHub may answer form-encoded
		if perr != nil {
			return Token{}, fmt.Errorf("令牌响应无法解析（HTTP %d）", resp.StatusCode)
		}
		tok = Token{AccessToken: vals.Get("access_token"), RefreshToken: vals.Get("refresh_token"), TokenType: vals.Get("token_type"), Error: vals.Get("error")}
	}
	if tok.Error != "" {
		return Token{}, fmt.Errorf("令牌接口返回错误：%s %s", tok.Error, tok.ErrorDesc)
	}
	if resp.StatusCode/100 != 2 || tok.AccessToken == "" {
		return Token{}, fmt.Errorf("令牌接口没有返回 access_token（HTTP %d）", resp.StatusCode)
	}
	return tok, nil
}

func (f Flow) store(tok Token) (Result, error) {
	id := f.Provider.ID
	r := Result{Provider: id, SecretsDir: f.Secrets.Dir}
	put := func(name, v string) error {
		if v == "" {
			return nil
		}
		if err := f.Secrets.Put(name, []byte(v)); err != nil {
			return fmt.Errorf("加密保存失败：%w", err)
		}
		r.StoredNames = append(r.StoredNames, name)
		return nil
	}
	if err := put("oauth-"+id+"-access_token", tok.AccessToken); err != nil {
		return Result{}, err
	}
	if err := put("oauth-"+id+"-refresh_token", tok.RefreshToken); err != nil {
		return Result{}, err
	}
	if tok.ExpiresIn > 0 {
		now := time.Now
		if f.Now != nil {
			now = f.Now
		}
		r.ExpiresAt = now().Add(time.Duration(tok.ExpiresIn) * time.Second).Format(time.RFC3339)
	}
	return r, nil
}

func writePage(w http.ResponseWriter, status int, title, msg string) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.WriteHeader(status)
	fmt.Fprintf(w, `<!doctype html><meta charset="utf-8"><title>%s</title><body style="font-family:sans-serif;padding:40px"><h2>%s</h2><p>%s</p></body>`,
		html.EscapeString(title), html.EscapeString(title), html.EscapeString(msg))
}
