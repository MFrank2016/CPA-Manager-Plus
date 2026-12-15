package middleware

import (
	"bufio"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"reflect"
	"strings"
	"testing"
)

func TestSetNoIndexHeaderAndNoIndexMiddleware(t *testing.T) {
	t.Run("SetNoIndexHeader overwrites duplicate or conflicting values", func(t *testing.T) {
		SetNoIndexHeader(nil)

		rec := httptest.NewRecorder()
		rec.Header().Add(RobotsTagHeader, "index, follow")
		rec.Header().Add(RobotsTagHeader, "archive")
		SetNoIndexHeader(rec)

		want := []string{NoIndexRobotsTag}
		if got := rec.Header().Values(RobotsTagHeader); !reflect.DeepEqual(got, want) {
			t.Fatalf("X-Robots-Tag values = %v, want %v", got, want)
		}
	})

	t.Run("NoIndex stamps explicit, implicit, and empty responses", func(t *testing.T) {
		cases := []struct {
			name    string
			handler http.Handler
			want    int
		}{
			{
				name: "explicit WriteHeader",
				handler: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
					w.Header().Add(RobotsTagHeader, "all")
					w.WriteHeader(http.StatusNotFound)
				}),
				want: http.StatusNotFound,
			},
			{
				name: "implicit Write",
				handler: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
					_, _ = w.Write([]byte("<html><body>ok</body></html>"))
				}),
				want: http.StatusOK,
			},
			{
				name:    "empty handler",
				handler: http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}),
				want:    http.StatusOK,
			},
			{
				name:    "nil inner defaults to 404",
				handler: nil,
				want:    http.StatusNotFound,
			},
		}

		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				rec := httptest.NewRecorder()
				req := httptest.NewRequest(http.MethodGet, "/", nil)
				NoIndex(tc.handler).ServeHTTP(rec, req)

				if rec.Code != tc.want {
					t.Fatalf("status = %d, want %d", rec.Code, tc.want)
				}
				want := []string{NoIndexRobotsTag}
				if got := rec.Header().Values(RobotsTagHeader); !reflect.DeepEqual(got, want) {
					t.Fatalf("X-Robots-Tag values = %v, want %v", got, want)
				}
			})
		}
	})

	t.Run("NoIndex deduplicates upstream ReverseProxy X-Robots-Tag", func(t *testing.T) {
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Add(RobotsTagHeader, "index, follow")
			w.Header().Add(RobotsTagHeader, NoIndexRobotsTag)
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("ok"))
		}))
		defer upstream.Close()

		target, err := url.Parse(upstream.URL)
		if err != nil {
			t.Fatal(err)
		}
		proxy := httputil.NewSingleHostReverseProxy(target)
		srv := httptest.NewServer(NoIndex(NoIndex(proxy)))
		defer srv.Close()

		resp, err := srv.Client().Get(srv.URL + "/test")
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()

		want := []string{NoIndexRobotsTag}
		if got := resp.Header.Values(RobotsTagHeader); !reflect.DeepEqual(got, want) {
			t.Fatalf("X-Robots-Tag values = %v, want %v", got, want)
		}
	})

	t.Run("NoIndex preserves Flush and Hijack without stamping 101", func(t *testing.T) {
		handler := NoIndex(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/stream" {
				w.Header().Set("Content-Type", "text/event-stream")
				_, _ = io.WriteString(w, "data: ok\n\n")
				if err := http.NewResponseController(w).Flush(); err != nil {
					t.Errorf("Flush error: %v", err)
				}
				return
			}
			hj, ok := w.(http.Hijacker)
			if !ok {
				t.Error("wrapped ResponseWriter lost http.Hijacker")
				w.WriteHeader(http.StatusInternalServerError)
				return
			}
			conn, rw, err := hj.Hijack()
			if err != nil {
				t.Errorf("Hijack failed: %v", err)
				return
			}
			defer conn.Close()
			_, _ = rw.WriteString("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")
			_ = rw.Flush()
		}))

		srv := httptest.NewServer(handler)
		defer srv.Close()

		streamResp, err := srv.Client().Get(srv.URL + "/stream")
		if err != nil {
			t.Fatal(err)
		}
		_ = streamResp.Body.Close()
		want := []string{NoIndexRobotsTag}
		if got := streamResp.Header.Values(RobotsTagHeader); !reflect.DeepEqual(got, want) {
			t.Fatalf("stream X-Robots-Tag values = %v, want %v", got, want)
		}

		addr := strings.TrimPrefix(srv.URL, "http://")
		conn, err := net.Dial("tcp", addr)
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close()
		_, _ = io.WriteString(conn, "GET /ws HTTP/1.1\r\nHost: "+addr+"\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")
		reader := bufio.NewReader(conn)
		statusLine, err := reader.ReadString('\n')
		if err != nil || !strings.Contains(statusLine, "101 Switching Protocols") {
			t.Fatalf("statusLine = %q, err = %v", statusLine, err)
		}
		for {
			line, err := reader.ReadString('\n')
			if err != nil {
				t.Fatal(err)
			}
			if line == "\r\n" {
				break
			}
			if strings.HasPrefix(strings.ToLower(line), strings.ToLower(RobotsTagHeader)+":") {
				t.Fatalf("unexpected X-Robots-Tag on 101 upgrade: %q", line)
			}
		}
	})
}
