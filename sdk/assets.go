// Package sdk embeds the versioned external application SDK releases.
package sdk

import (
	"embed"
	"io/fs"
	"net/http"
	"strings"
)

//go:embed assets guide.md
var files embed.FS

// Handler serves SDK assets independently of the dashboard's deployment mode.
func Handler() http.Handler {
	assets, err := fs.Sub(files, "assets")
	if err != nil {
		panic(err)
	}
	server := http.FileServer(http.FS(assets))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Cache-Control", "no-cache")
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.Header().Set("Allow", "GET, HEAD")
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		path := strings.TrimPrefix(r.URL.Path, "/sdk/")
		if path == "" || path == "guide.md" {
			guide, _ := files.ReadFile("guide.md")
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			if r.Method != http.MethodHead {
				_, _ = w.Write(guide)
			}
			return
		}
		if path == "manifest.json" {
			if _, err := fs.Stat(assets, path); err != nil {
				http.Error(w, "SDK releases are not built; run bun run --cwd sdk build before building new-api", http.StatusServiceUnavailable)
				return
			}
		} else if !strings.HasPrefix(path, "releases/") {
			http.NotFound(w, r)
			return
		}
		if !fs.ValidPath(path) {
			http.NotFound(w, r)
			return
		}
		info, err := fs.Stat(assets, path)
		if err != nil || info.IsDir() {
			http.NotFound(w, r)
			return
		}
		if strings.HasPrefix(path, "releases/") {
			w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
		}
		if strings.HasSuffix(path, ".js") {
			w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
		}
		copy := r.Clone(r.Context())
		copy.URL.Path = "/" + path
		server.ServeHTTP(w, copy)
	})
}
