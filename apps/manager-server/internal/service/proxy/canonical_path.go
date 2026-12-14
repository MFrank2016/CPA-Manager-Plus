package proxy

import (
	"errors"
	"net/http"
	"net/url"
	"path"
	"strings"
)

var errNonCanonicalProxyRequestPath = errors.New("proxy request path must be canonical")

// IsCanonicalProxyRequest enforces the unified Proxy Path Canonicalization
// contract before route classification, auth/permission dispatch, body
// rewriting, mutation guards/fences, saved management-key injection, or
// upstream forwarding.
//
// A request is canonical only when:
//  1. r and r.URL are non-nil and r.URL.Path is a rooted, non-empty ASCII path
//     with no percent-escaped differences (RawPath == "" and EscapedPath() == Path).
//  2. The decoded path contains no repeated slashes ("//"), dot segments ("."
//     or ".."), backslashes, literal percent signs (left behind by double/multi
//     encoding such as "%252e"), query/fragment delimiters ("?"/"#"), matrix
//     parameters (";"), spaces, or ASCII control/non-ASCII bytes.
//  3. When r.RequestURI is populated by net/http or httptest, its wire path
//     prior to "?" matches r.URL.Path byte-for-byte (supporting both origin-form
//     "/path" and RFC 7230 / httptest absolute-form "scheme://host/path").
func IsCanonicalProxyRequest(r *http.Request) bool {
	if r == nil || r.URL == nil || !isCanonicalRequestPath(r.URL) {
		return false
	}
	if r.RequestURI != "" {
		if strings.Contains(r.RequestURI, "#") {
			return false
		}
		rawTarget, _, _ := strings.Cut(r.RequestURI, "?")
		if !matchesCanonicalRequestTarget(rawTarget, r.URL) {
			return false
		}
	}
	return true
}

func matchesCanonicalRequestTarget(rawTarget string, u *url.URL) bool {
	if u == nil || rawTarget == "" {
		return false
	}
	if rawTarget == u.Path {
		return true
	}
	if u.Scheme != "" && u.Host != "" {
		prefix := u.Scheme + "://" + u.Host
		if strings.HasPrefix(rawTarget, prefix) {
			return strings.TrimPrefix(rawTarget, prefix) == u.Path
		}
	}
	return false
}

func isCanonicalRequestPath(u *url.URL) bool {
	if u == nil || u.Path == "" || u.RawPath != "" || u.Opaque != "" || u.Fragment != "" {
		return false
	}
	if u.EscapedPath() != u.Path {
		return false
	}
	return isCanonicalDecodedProxyPath(u.Path)
}

// IsCanonicalControlWireRequest validates wire-level path canonicality for an
// outer Full Web / Upgrade Canonical request whose prefix may contain
// characters permitted by ValidControlBasePath (including ';') while forbidding
// percent-encoding differences, dot segments, repeated slashes, backslashes,
// query/fragment delimiters in Path, spaces, and control/non-ASCII bytes.
func IsCanonicalControlWireRequest(r *http.Request) bool {
	if r == nil || r.URL == nil || r.URL.Path == "" || r.URL.RawPath != "" || r.URL.Opaque != "" || r.URL.Fragment != "" {
		return false
	}
	if r.URL.EscapedPath() != r.URL.Path {
		return false
	}
	if r.RequestURI != "" {
		if strings.Contains(r.RequestURI, "#") {
			return false
		}
		rawTarget, _, _ := strings.Cut(r.RequestURI, "?")
		if !matchesCanonicalRequestTarget(rawTarget, r.URL) {
			return false
		}
	}
	p := r.URL.Path
	if !strings.HasPrefix(p, "/") || strings.Contains(p, "//") || strings.ContainsAny(p, "\\%?#") {
		return false
	}
	for i := range len(p) {
		if p[i] <= 0x20 || p[i] >= 0x7f {
			return false
		}
	}
	for _, segment := range strings.Split(p, "/") {
		if segment == "." || segment == ".." {
			return false
		}
	}
	return true
}

// IsCanonicalBridgedOuterRequest validates an outer Full Web / Upgrade
// `/<controlBasePath>/api/v2/<resource>` request before bridging into legacy
// controllers or proxy handlers: the outer request must satisfy wire
// canonicality (`IsCanonicalControlWireRequest`), and the post-prefix
// `<resource>` must satisfy strict proxy path canonicality (no `;`, `%`, `//`,
// `.`/`..`, `\`, `?`, `#`, spaces, or control bytes).
func IsCanonicalBridgedOuterRequest(r *http.Request, resource string) bool {
	if !IsCanonicalControlWireRequest(r) || resource == "" {
		return false
	}
	if !strings.HasSuffix(r.URL.Path, "/api/v2/"+resource) {
		return false
	}
	return isCanonicalDecodedProxyPath("/" + resource)
}

func rejectNonCanonicalRequest(w http.ResponseWriter, writeError func(http.ResponseWriter, int, error), err error) {
	if w != nil {
		w.Header().Set("Cache-Control", "no-store")
	}
	writeError(w, http.StatusNotFound, err)
}

func isCanonicalDecodedProxyPath(p string) bool {
	if p == "" || !strings.HasPrefix(p, "/") {
		return false
	}
	if strings.Contains(p, "//") || strings.ContainsAny(p, "\\%?#;") {
		return false
	}
	for i := range len(p) {
		if p[i] <= 0x20 || p[i] >= 0x7f {
			return false
		}
	}
	for _, segment := range strings.Split(p, "/") {
		if segment == "." || segment == ".." {
			return false
		}
	}
	return true
}

// IsNonCanonicalProxyNamespaceRequest reports whether r is non-canonical while
// addressing or traversing any CPAMP-proxied CPA namespace (/v0/management,
// /v0/resource, /v8/management, /v1/models, /models), including trailing-slash
// variants on exact-match v8 routes. Router middleware uses this predicate to
// fail closed with 404 before http.ServeMux can emit 301/307 clean-path
// redirects or dispatch non-canonical paths.
func IsNonCanonicalProxyNamespaceRequest(r *http.Request) bool {
	if r == nil || r.URL == nil {
		return false
	}
	if IsNonCanonicalV8APIKeysConfigRequest(r) ||
		IsNonCanonicalV8ModelsRefreshRequest(r) ||
		IsNonCanonicalV8CredentialsRequest(r) ||
		IsNonCanonicalV8OAuthRequest(r) ||
		IsNonCanonicalV8PluginQuotaRequest(r) {
		return true
	}
	if IsCanonicalProxyRequest(r) {
		return strings.HasPrefix(r.URL.Path, "/v8/management/") && strings.HasSuffix(r.URL.Path, "/")
	}
	for _, raw := range rawProxyRequestCandidates(r) {
		if candidateTouchesProxiedNamespace(raw) {
			return true
		}
	}
	return false
}

func rawProxyRequestCandidates(r *http.Request) []string {
	out := make([]string, 0, 4)
	if r.URL != nil {
		if r.URL.Path != "" {
			out = append(out, r.URL.Path)
		}
		if r.URL.RawPath != "" {
			out = append(out, r.URL.RawPath)
		}
		if esc := r.URL.EscapedPath(); esc != "" {
			out = append(out, esc)
		}
	}
	if r.RequestURI != "" {
		rawTarget, _, _ := strings.Cut(r.RequestURI, "?")
		if rawTarget != "" {
			if r.URL != nil && r.URL.Scheme != "" && r.URL.Host != "" {
				prefix := r.URL.Scheme + "://" + r.URL.Host
				if strings.HasPrefix(rawTarget, prefix) {
					rawTarget = strings.TrimPrefix(rawTarget, prefix)
				}
			}
			out = append(out, rawTarget)
		}
	}
	return out
}

func candidateTouchesProxiedNamespace(raw string) bool {
	if raw == "" {
		return false
	}
	const maxUnescapePasses = 8
	current := raw
	converged := false
	for range maxUnescapePasses + 1 {
		normalized := strings.ReplaceAll(current, "\\", "/")
		if !strings.HasPrefix(normalized, "/") {
			normalized = "/" + normalized
		}
		for _, variant := range []string{normalized, stripMatrixParameters(normalized)} {
			if matchesProxiedNamespacePrefix(variant) || matchesProxiedNamespacePrefix(path.Clean(variant)) {
				return true
			}
		}
		decoded, err := url.PathUnescape(current)
		if err != nil {
			return true
		}
		if decoded == current {
			converged = true
			break
		}
		current = decoded
	}
	return !converged
}

func stripMatrixParameters(p string) string {
	if !strings.Contains(p, ";") {
		return p
	}
	segments := strings.Split(p, "/")
	for i, seg := range segments {
		if idx := strings.IndexByte(seg, ';'); idx >= 0 {
			segments[i] = seg[:idx]
		}
	}
	return strings.Join(segments, "/")
}

func matchesProxiedNamespacePrefix(p string) bool {
	return hasBoundaryPrefix(p, "/v0/management") ||
		hasBoundaryPrefix(p, "/v0/resource") ||
		hasBoundaryPrefix(p, "/v8/management") ||
		hasBoundaryPrefix(p, "/v1/models") ||
		hasBoundaryPrefix(p, "/models")
}

func hasBoundaryPrefix(p, prefix string) bool {
	if p == prefix {
		return true
	}
	if !strings.HasPrefix(p, prefix) || len(p) <= len(prefix) {
		return false
	}
	return strings.ContainsRune("/%?#;", rune(p[len(prefix)]))
}
