// Character 调试台：单页应用 + 本机反代。
//
// 反代存在的唯一理由：浏览器直连 LLM 网关会被 CORS 拦（实测 Magpie 不处理
// OPTIONS 预检、响应无 Access-Control-Allow-*），页面脚本无法跨域 fetch。
// 本服务与页面同源，把 /api/* 转发到上游，页面从此零跨域，且可指向任意
// OpenAI 兼容端点。
package main

import (
	_ "embed"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

//go:embed app.html
var appHTML []byte

const defaultUpstream = "http://127.0.0.1:3425"

func main() {
	port := flag.Int("port", 6320, "监听端口")
	noOpen := flag.Bool("no-open", false, "不自动打开浏览器")
	flag.Parse()

	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", *port))
	if err != nil {
		log.Fatalf("监听失败: %v", err)
	}
	addr := fmt.Sprintf("http://127.0.0.1:%d", ln.Addr().(*net.TCPAddr).Port)
	log.Printf("Character 调试台: %s（上游默认 %s）", addr, defaultUpstream)

	if !*noOpen {
		exec.Command("cmd", "/c", "start", "", addr).Start()
	}
	log.Fatal(http.Serve(ln, routes()))
}

func routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Write(appHTML)
	})
	mux.HandleFunc("/assets/", serveAsset)
	mux.HandleFunc("/api/models", proxy)
	mux.HandleFunc("/api/chat", proxy)
	return mux
}

// 共享主题资产（docs/assets）由页面按 /assets/<name> 引用。go:embed 不能引用
// 上级目录，所以运行时从可执行文件所在的 tools/character 向上两级找 docs/assets，
// 保持 docs/assets 为唯一真源。
var assetFiles = map[string]struct{ file, ctype string }{
	"/assets/tokens.css":  {"tokens.css", "text/css; charset=utf-8"},
	"/assets/theme.css":   {"theme.css", "text/css; charset=utf-8"},
	"/assets/theme.js":    {"theme.js", "text/javascript; charset=utf-8"},
	"/assets/favicon.svg": {"favicon.svg", "image/svg+xml"},
}

func assetDir() string {
	candidates := []string{filepath.Join("..", "..", "docs", "assets")}
	if exe, err := os.Executable(); err == nil {
		candidates = append(
			[]string{filepath.Join(filepath.Dir(exe), "..", "..", "docs", "assets")},
			candidates...,
		)
	}
	for _, d := range candidates {
		if st, err := os.Stat(filepath.Join(d, "tokens.css")); err == nil && !st.IsDir() {
			return d
		}
	}
	return ""
}

func serveAsset(w http.ResponseWriter, r *http.Request) {
	a, ok := assetFiles[r.URL.Path]
	if !ok {
		http.NotFound(w, r)
		return
	}
	dir := assetDir()
	if dir == "" {
		http.Error(w, "找不到 docs/assets（请在仓库内运行 character.exe）", http.StatusNotFound)
		return
	}
	data, err := os.ReadFile(filepath.Join(dir, a.file))
	if err != nil {
		http.Error(w, err.Error(), http.StatusNotFound)
		return
	}
	w.Header().Set("Content-Type", a.ctype)
	w.Header().Set("Cache-Control", "no-store")
	w.Write(data)
}

// proxy 把请求转发到 X-Upstream 指定的上游（缺省 defaultUpstream）。
//
//	GET  /api/models → {upstream}/v1/models
//	POST /api/chat   → {upstream}/v1/chat/completions（SSE 逐块透传）
//
// 请求体原样转发；X-Api-Key 转为上游的 Authorization。
func proxy(w http.ResponseWriter, r *http.Request) {
	up := strings.TrimSpace(r.Header.Get("X-Upstream"))
	if up == "" {
		up = defaultUpstream
	}
	u, err := url.Parse(strings.TrimRight(up, "/"))
	if err != nil || u.Scheme == "" || u.Host == "" {
		http.Error(w, "X-Upstream 不是合法 URL", http.StatusBadRequest)
		return
	}
	base := strings.TrimRight(up, "/")
	if !strings.HasSuffix(base, "/v1") {
		base += "/v1"
	}
	path := base + "/models"
	if strings.HasSuffix(r.URL.Path, "/chat") {
		path = base + "/chat/completions"
	}

	req, err := http.NewRequestWithContext(r.Context(), r.Method, path, r.Body)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}
	req.Header.Set("Content-Type", "application/json")
	if key := r.Header.Get("X-Api-Key"); key != "" {
		req.Header.Set("Authorization", "Bearer "+key)
	}

	resp, err := (&http.Client{Timeout: 10 * time.Minute}).Do(req)
	if err != nil {
		http.Error(w, "上游请求失败: "+err.Error(), http.StatusBadGateway)
		return
	}
	defer resp.Body.Close()

	for k, vv := range resp.Header {
		if strings.EqualFold(k, "Content-Length") {
			continue // 流式响应长度未知，丢弃上游长度
		}
		for _, v := range vv {
			w.Header().Add(k, v)
		}
	}
	w.WriteHeader(resp.StatusCode)

	fl, _ := w.(http.Flusher)
	buf := make([]byte, 8192)
	for {
		n, err := resp.Body.Read(buf)
		if n > 0 {
			if _, werr := w.Write(buf[:n]); werr != nil {
				return
			}
			if fl != nil {
				fl.Flush()
			}
		}
		if err != nil {
			return // io.EOF 或上游中断
		}
	}
}
