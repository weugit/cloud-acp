// Package update checks GitHub Releases (weugit/cloud-acp releases/latest) for a newer package.
package update

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

const (
	DefaultAPI  = "https://api.github.com"
	DefaultRepo = "weugit/cloud-acp"
)

// Asset is a release asset.
type Asset struct {
	Name string `json:"name"`
	URL  string `json:"browser_download_url"`
	Size int64  `json:"size"`
}

// Release is the subset of the GitHub API response we use.
type Release struct {
	Tag     string  `json:"tag_name"`
	Name    string  `json:"name"`
	HTMLURL string  `json:"html_url"`
	Assets  []Asset `json:"assets"`
}

// ErrNoRelease means the repo has no published release yet (HTTP 404).
var ErrNoRelease = errors.New("GitHub 上还没有发布版本")

// Client talks to the GitHub API.
type Client struct {
	HTTP *http.Client
	API  string
	Repo string
}

func (c Client) http() *http.Client {
	if c.HTTP != nil {
		return c.HTTP
	}
	return &http.Client{Timeout: 30 * time.Second}
}

// Latest fetches releases/latest.
func (c Client) Latest(ctx context.Context) (Release, error) {
	api, repo := c.API, c.Repo
	if api == "" {
		api = DefaultAPI
	}
	if repo == "" {
		repo = DefaultRepo
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(api, "/")+"/repos/"+repo+"/releases/latest", nil)
	if err != nil {
		return Release{}, err
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("User-Agent", "cloud-acp-setup")
	resp, err := c.http().Do(req)
	if err != nil {
		return Release{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return Release{}, ErrNoRelease
	}
	if resp.StatusCode != http.StatusOK {
		return Release{}, fmt.Errorf("GitHub API 返回 HTTP %d", resp.StatusCode)
	}
	var r Release
	if err := json.NewDecoder(io.LimitReader(resp.Body, 4<<20)).Decode(&r); err != nil {
		return Release{}, err
	}
	return r, nil
}

// Find returns the asset with the given name.
func (r Release) Find(name string) (Asset, bool) {
	for _, a := range r.Assets {
		if a.Name == name {
			return a, true
		}
	}
	return Asset{}, false
}

// Compare compares two versions like v0.1.2 / 0.1.10 / 1.0.0-beta.1. Returns -1, 0, 1.
func Compare(a, b string) int {
	pa, prea := split(a)
	pb, preb := split(b)
	for i := 0; i < 3; i++ {
		if pa[i] != pb[i] {
			if pa[i] < pb[i] {
				return -1
			}
			return 1
		}
	}
	switch {
	case prea == preb:
		return 0
	case prea == "": // release > prerelease
		return 1
	case preb == "":
		return -1
	case prea < preb:
		return -1
	default:
		return 1
	}
}

func split(v string) ([3]int, string) {
	v = strings.TrimPrefix(strings.TrimSpace(v), "v")
	v, _, _ = strings.Cut(v, "+")
	core, pre, _ := strings.Cut(v, "-")
	var out [3]int
	for i, s := range strings.SplitN(core, ".", 3) {
		n, _ := strconv.Atoi(s)
		out[i] = n
	}
	return out, pre
}

// Check describes an update decision.
type Check struct {
	Current   string `json:"current"`
	Latest    string `json:"latest"`
	Available bool   `json:"available"`
	NoRelease bool   `json:"noRelease,omitempty"`
	AssetURL  string `json:"assetUrl,omitempty"`
	SumURL    string `json:"sumUrl,omitempty"`
	PageURL   string `json:"pageUrl,omitempty"`
	Message   string `json:"message"`
}

// Decide compares the installed version with a release.
func Decide(current string, r Release, assetName string) Check {
	c := Check{Current: current, Latest: strings.TrimPrefix(r.Tag, "v"), PageURL: r.HTMLURL}
	a, ok := r.Find(assetName)
	if ok {
		c.AssetURL = a.URL
	}
	if s, ok := r.Find(assetName + ".sha256"); ok {
		c.SumURL = s.URL
	}
	switch {
	case !ok:
		c.Message = "最新版本 " + r.Tag + " 没有 Windows 便携包（" + assetName + "）。"
	case current == "":
		c.Available = true
		c.Message = "可以安装 " + r.Tag + "。"
	case Compare(current, r.Tag) < 0:
		c.Available = true
		c.Message = "发现新版本 " + r.Tag + "（当前 " + current + "）。"
	default:
		c.Message = "已是最新版本（" + current + "）。"
	}
	return c
}

// Download saves url to dir/name and returns the path. It writes to a .part file first.
func (c Client) Download(ctx context.Context, url, dir, name string) (string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("User-Agent", "cloud-acp-setup")
	client := c.http()
	if c.HTTP == nil {
		client = &http.Client{Timeout: 15 * time.Minute}
	}
	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("下载失败：HTTP %d %s", resp.StatusCode, url)
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", err
	}
	dest := filepath.Join(dir, name)
	part := dest + ".part"
	f, err := os.Create(part)
	if err != nil {
		return "", err
	}
	if _, err := io.Copy(f, io.LimitReader(resp.Body, 1<<30)); err != nil {
		f.Close()
		os.Remove(part)
		return "", err
	}
	if err := f.Close(); err != nil {
		return "", err
	}
	return dest, os.Rename(part, dest)
}

// FetchText downloads a small text file (the .sha256).
func (c Client) FetchText(ctx context.Context, url string) (string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("User-Agent", "cloud-acp-setup")
	resp, err := c.http().Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	b, err := io.ReadAll(io.LimitReader(resp.Body, 4096))
	return string(b), err
}
