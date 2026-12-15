package middleware

import (
	"bufio"
	"net"
	"net/http"
	"sync"
)

const (
	RobotsTagHeader  = "X-Robots-Tag"
	NoIndexRobotsTag = "noindex, nofollow, noarchive, nosnippet"
)

func SetNoIndexHeader(w http.ResponseWriter) {
	if w == nil {
		return
	}
	w.Header().Set(RobotsTagHeader, NoIndexRobotsTag)
}

// NoIndex ensures every non-101 HTTP response carries a single exact
// X-Robots-Tag header without duplicating values copied by reverse proxies.
func NoIndex(next http.Handler) http.Handler {
	if next == nil {
		next = http.NotFoundHandler()
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if w == nil {
			next.ServeHTTP(nil, r)
			return
		}
		if _, alreadyWrapped := w.(*noIndexResponseWriter); alreadyWrapped {
			next.ServeHTTP(w, r)
			return
		}
		nw := &noIndexResponseWriter{ResponseWriter: w}
		next.ServeHTTP(nw, r)
		if nw.markCommittedIfUnwritten() {
			SetNoIndexHeader(w)
		}
	})
}

type noIndexResponseWriter struct {
	http.ResponseWriter
	mu        sync.Mutex
	committed bool
}

func (w *noIndexResponseWriter) WriteHeader(statusCode int) {
	if statusCode >= 100 && statusCode < http.StatusOK && statusCode != http.StatusSwitchingProtocols {
		w.ResponseWriter.WriteHeader(statusCode)
		return
	}
	w.mu.Lock()
	if w.committed {
		w.mu.Unlock()
		return
	}
	w.committed = true
	w.mu.Unlock()

	if statusCode != http.StatusSwitchingProtocols {
		SetNoIndexHeader(w.ResponseWriter)
	}
	w.ResponseWriter.WriteHeader(statusCode)
}

func (w *noIndexResponseWriter) Write(body []byte) (int, error) {
	w.mu.Lock()
	if !w.committed {
		w.committed = true
		w.mu.Unlock()
		SetNoIndexHeader(w.ResponseWriter)
	} else {
		w.mu.Unlock()
	}
	return w.ResponseWriter.Write(body)
}

func (w *noIndexResponseWriter) Unwrap() http.ResponseWriter {
	return w.ResponseWriter
}

func (w *noIndexResponseWriter) Flush() {
	_ = w.FlushError()
}

func (w *noIndexResponseWriter) FlushError() error {
	if !supportsNoIndexFlush(w.ResponseWriter) {
		return http.NewResponseController(w.ResponseWriter).Flush()
	}
	w.mu.Lock()
	if !w.committed {
		w.committed = true
		w.mu.Unlock()
		SetNoIndexHeader(w.ResponseWriter)
	} else {
		w.mu.Unlock()
	}
	return http.NewResponseController(w.ResponseWriter).Flush()
}

func (w *noIndexResponseWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	conn, rw, err := http.NewResponseController(w.ResponseWriter).Hijack()
	if err == nil {
		w.mu.Lock()
		w.committed = true
		w.mu.Unlock()
	}
	return conn, rw, err
}

func (w *noIndexResponseWriter) markCommittedIfUnwritten() bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.committed {
		return false
	}
	w.committed = true
	return true
}

func supportsNoIndexFlush(w http.ResponseWriter) bool {
	type flushErrorer interface {
		FlushError() error
	}
	type unwrapper interface {
		Unwrap() http.ResponseWriter
	}
	for w != nil {
		if _, ok := w.(flushErrorer); ok {
			return true
		}
		if _, ok := w.(http.Flusher); ok {
			return true
		}
		u, ok := w.(unwrapper)
		if !ok {
			return false
		}
		next := u.Unwrap()
		if next == nil || next == w {
			return false
		}
		w = next
	}
	return false
}
