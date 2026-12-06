package update

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
)

func TestCompare(t *testing.T) {
	cases := []struct {
		a, b string
		want int
	}{
		{"0.1.1", "v0.1.1", 0}, {"0.1.1", "v0.1.2", -1}, {"0.1.10", "0.1.9", 1},
		{"1.0.0-beta.1", "1.0.0", -1}, {"1.0.0", "1.0.0-rc.1", 1}, {"v2", "1.9.9", 1},
	}
	for _, c := range cases {
		if got := Compare(c.a, c.b); got != c.want {
			t.Errorf("Compare(%s,%s)=%d want %d", c.a, c.b, got, c.want)
		}
	}
}

func TestLatestAndDecideAndDownload(t *testing.T) {
	var srvURL string
	mux := http.NewServeMux()
	mux.HandleFunc("/repos/weugit/cloud-acp/releases/latest", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("User-Agent") == "" {
			w.WriteHeader(403)
			return
		}
		w.Write([]byte(`{"tag_name":"v0.2.0","html_url":"https://github.com/weugit/cloud-acp/releases/tag/v0.2.0","assets":[
		 {"name":"cloud-acp-windows-x86_64.zip","browser_download_url":"` + srvURL + `/dl/zip","size":4},
		 {"name":"cloud-acp-windows-x86_64.zip.sha256","browser_download_url":"` + srvURL + `/dl/sum","size":10}]}`))
	})
	mux.HandleFunc("/repos/none/none/releases/latest", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(404) })
	mux.HandleFunc("/dl/zip", func(w http.ResponseWriter, r *http.Request) { w.Write([]byte("data")) })
	mux.HandleFunc("/dl/sum", func(w http.ResponseWriter, r *http.Request) { w.Write([]byte("abc  cloud-acp-windows-x86_64.zip\n")) })
	srv := httptest.NewServer(mux)
	defer srv.Close()
	srvURL = srv.URL

	c := Client{API: srv.URL}
	r, err := c.Latest(context.Background())
	if err != nil || r.Tag != "v0.2.0" {
		t.Fatal(r, err)
	}
	d := Decide("0.1.1", r, "cloud-acp-windows-x86_64.zip")
	if !d.Available || d.AssetURL == "" || d.SumURL == "" {
		t.Fatalf("%+v", d)
	}
	if d := Decide("0.2.0", r, "cloud-acp-windows-x86_64.zip"); d.Available {
		t.Fatalf("%+v", d)
	}
	if d := Decide("0.1.0", r, "missing.zip"); d.Available {
		t.Fatalf("%+v", d)
	}
	p, err := c.Download(context.Background(), d.AssetURL, t.TempDir(), "x.zip")
	if err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(p); string(b) != "data" {
		t.Fatal("bad download")
	}
	if s, err := c.FetchText(context.Background(), d.SumURL); err != nil || s == "" {
		t.Fatal(err)
	}
	if _, err := (Client{API: srv.URL, Repo: "none/none"}).Latest(context.Background()); !errors.Is(err, ErrNoRelease) {
		t.Fatal(err)
	}
}
