package proxy

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"path"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/seakee/cpa-manager-plus/apps/manager-server/internal/adapters/cpaidentityinventory"
	"github.com/seakee/cpa-manager-plus/apps/manager-server/internal/application/identitymutation"
	"github.com/seakee/cpa-manager-plus/apps/manager-server/internal/config"
	ports "github.com/seakee/cpa-manager-plus/apps/manager-server/internal/ports/identitystore"
	"github.com/seakee/cpa-manager-plus/apps/manager-server/internal/service/managerconfig"
	"github.com/seakee/cpa-manager-plus/apps/manager-server/internal/store"
)

type failOnReadBody struct {
	reads atomic.Int64
}

func (b *failOnReadBody) Read(_ []byte) (int, error) {
	b.reads.Add(1)
	return 0, io.EOF
}

func (b *failOnReadBody) Close() error {
	return nil
}

func newNormalizingUpstreamProxy(t *testing.T, cpaTarget string, proxyHits *atomic.Int64, seenMgmtKey *atomic.Int64, savedMgmtKey string) *httptest.Server {
	t.Helper()
	parsed, err := url.Parse(cpaTarget)
	if err != nil {
		t.Fatalf("parse cpa target: %v", err)
	}
	rp := httputil.NewSingleHostReverseProxy(parsed)
	origDirector := rp.Director
	rp.Director = func(req *http.Request) {
		origDirector(req)
		req.URL.Path = path.Clean("/" + strings.ReplaceAll(req.URL.Path, "\\", "/"))
		req.URL.RawPath = ""
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if proxyHits != nil {
			proxyHits.Add(1)
		}
		if seenMgmtKey != nil && r.Header.Get("Authorization") == "Bearer "+savedMgmtKey {
			seenMgmtKey.Add(1)
		}
		rp.ServeHTTP(w, r)
	}))
	t.Cleanup(srv.Close)
	return srv
}

func TestV2ProxyEntrypointsRejectNonCanonicalPathsWithoutKeyInjectionOrSideEffects(t *testing.T) {
	const savedMgmtKey = "synth-v2-saved-cpa-mgmt-key"
	var cpaHits atomic.Int64
	var proxyHits atomic.Int64
	var injectedKeys atomic.Int64

	cpaUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cpaHits.Add(1)
		if r.Header.Get("Authorization") == "Bearer "+savedMgmtKey {
			injectedKeys.Add(1)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	t.Cleanup(cpaUpstream.Close)

	normProxy := newNormalizingUpstreamProxy(t, cpaUpstream.URL, &proxyHits, &injectedKeys, savedMgmtKey)

	dbPath := filepath.Join(t.TempDir(), "v2-proxy-canonical.sqlite")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	ctx := context.Background()
	if err := st.SaveSetup(ctx, store.Setup{
		CPAUpstreamURL: normProxy.URL,
		ManagementKey:  savedMgmtKey,
	}); err != nil {
		t.Fatalf("save setup: %v", err)
	}
	if err := st.UpsertCodexInspectionDisableOwnership(ctx, store.CodexInspectionDisableOwnership{
		FileName:        "codex-seed.json",
		Provider:        "codex",
		AuthIndex:       "auth-seed",
		AccountID:       "acct-seed",
		AccountSnapshot: "seed@example.com",
	}); err != nil {
		t.Fatalf("seed ownership: %v", err)
	}

	svc := New(managerconfig.New(config.Config{}, st, nil), st)
	writeErr := func(w http.ResponseWriter, status int, err error) {
		http.Error(w, err.Error(), status)
	}
	methodNotAllowed := func(w http.ResponseWriter) {
		w.WriteHeader(http.StatusMethodNotAllowed)
	}

	entrypoints := []struct {
		name   string
		invoke func(w http.ResponseWriter, r *http.Request)
	}{
		{"ProxyManagement", func(w http.ResponseWriter, r *http.Request) { svc.ProxyManagement(w, r, writeErr) }},
		{"ProxyPluginManagement", func(w http.ResponseWriter, r *http.Request) { svc.ProxyPluginManagement(w, r, writeErr) }},
		{"ProxyPluginManagementWithCallerAuth", func(w http.ResponseWriter, r *http.Request) { svc.ProxyPluginManagementWithCallerAuth(w, r, writeErr) }},
		{"ProxyPluginResource", func(w http.ResponseWriter, r *http.Request) { svc.ProxyPluginResource(w, r, writeErr) }},
		{"ProxyPluginResourceWithCallerAuth", func(w http.ResponseWriter, r *http.Request) { svc.ProxyPluginResourceWithCallerAuth(w, r, writeErr) }},
		{"proxyWithSavedManagementKey", func(w http.ResponseWriter, r *http.Request) { svc.proxyWithSavedManagementKey(w, r, writeErr) }},
		{"proxyToSavedSetup", func(w http.ResponseWriter, r *http.Request) { svc.proxyToSavedSetup(w, r, writeErr, true, true) }},
		{"proxyWithResponseHook", func(w http.ResponseWriter, r *http.Request) {
			svc.proxyWithResponseHook(w, r, writeErr, true, true, false, nil)
		}},
		{"ProxyModelList", func(w http.ResponseWriter, r *http.Request) { svc.ProxyModelList(w, r, writeErr, methodNotAllowed) }},
		{"ProxyV8APIKeysConfig", func(w http.ResponseWriter, r *http.Request) { svc.ProxyV8APIKeysConfig(w, r, writeErr, methodNotAllowed) }},
		{"ProxyV8ModelsRefresh", func(w http.ResponseWriter, r *http.Request) { svc.ProxyV8ModelsRefresh(w, r, writeErr, methodNotAllowed) }},
		{"ProxyV8Credentials", func(w http.ResponseWriter, r *http.Request) { svc.ProxyV8Credentials(w, r, writeErr, methodNotAllowed) }},
		{"ProxyV8OAuth", func(w http.ResponseWriter, r *http.Request) { svc.ProxyV8OAuth(w, r, writeErr, methodNotAllowed) }},
		{"ProxyV8PluginQuota", func(w http.ResponseWriter, r *http.Request) { svc.ProxyV8PluginQuota(w, r, writeErr, methodNotAllowed) }},
	}

	nonCanonicalTargets := []struct {
		name   string
		method string
		target string
	}{
		{"plugin_resource_pct_dot_to_auth_files", http.MethodDelete, "/v0/resource/plugins/demo/%2e%2e/%2e%2e/%2e%2e/v0/management/auth-files?all=true"},
		{"plugin_resource_double_pct_dot", http.MethodGet, "/v0/resource/plugins/demo/%252e%252e/index.html"},
		{"plugin_resource_pct_slash", http.MethodGet, "/v0/resource/plugins/demo%2f..%2f..%2fmanagement%2fconfig"},
		{"plugin_resource_matrix_param", http.MethodGet, "/v0/resource/plugins/demo;x=1/index.html"},
		{"plugin_mgmt_pct_dot_to_auth_files", http.MethodDelete, "/v0/management/codex-invite/%2e%2e/auth-files?all=true"},
		{"plugin_mgmt_pct_dot_to_v8_apikeys", http.MethodPut, "/v0/management/codex-invite/%2e%2e/%2e%2e/%2e%2e/v8/management/config/api-keys"},
		{"mgmt_head_pct_dot", http.MethodGet, "/v0/management/%2e%2e/%2e%2e/v1/models"},
		{"mgmt_single_pct_dot_auth_files", http.MethodDelete, "/v0/management/%2e/auth-files?all=true"},
		{"mgmt_pct_char_api_keys", http.MethodPut, "/v0/management/%61pi-keys"},
		{"mgmt_pct_slash_subpath", http.MethodPatch, "/v0/management/auth-files%2fstatus"},
		{"mgmt_double_slash_auth_files", http.MethodDelete, "/v0/management//auth-files?all=true"},
		{"mgmt_matrix_param_auth_files", http.MethodDelete, "/v0/management/auth-files;bypass=1?all=true"},
		{"mgmt_backslash_escape", http.MethodGet, "/v0/management/codex-invite/%5c..%5cauth-files"},
		{"mgmt_control_newline", http.MethodGet, "/v0/management/config%0afake"},
		{"models_pct_char", http.MethodPost, "/v1/%6dodels"},
		{"opaque_synthetic_url", http.MethodGet, "/v0/management/%63onfig"},
	}

	for _, ep := range entrypoints {
		for _, tc := range nonCanonicalTargets {
			t.Run(ep.name+"/"+tc.name, func(t *testing.T) {
				body := &failOnReadBody{}
				baseReq := httptest.NewRequest(tc.method, tc.target, body)
				markedCtx, mark := WithSavedKeyMark(baseReq.Context())
				req := baseReq.WithContext(markedCtx)
				req.Header.Set("Content-Type", "application/json")
				req.Header.Set("Origin", "http://manager.local:8317")
				rec := httptest.NewRecorder()

				ep.invoke(rec, req)

				if rec.Code != http.StatusNotFound {
					t.Fatalf("status = %d, want 404 (body=%q)", rec.Code, rec.Body.String())
				}
				if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
					t.Fatalf("Cache-Control = %q, want no-store", cc)
				}
				if loc := rec.Header().Get("Location"); loc != "" {
					t.Fatalf("unexpected Location = %q", loc)
				}
				if mark.Attached() {
					t.Fatalf("SavedKeyMark reported saved management key attached on rejected non-canonical request")
				}
				if body.reads.Load() != 0 {
					t.Fatalf("request body read %d times before canonical rejection", body.reads.Load())
				}
				if proxyHits.Load() != 0 || cpaHits.Load() != 0 || injectedKeys.Load() != 0 {
					t.Fatalf("upstream/key side effect: proxy=%d cpa=%d keys=%d", proxyHits.Load(), cpaHits.Load(), injectedKeys.Load())
				}
			})
		}
	}

	// AcquireRequestAuthFileMutation must also fail closed on non-canonical targets before reading body.
	nonCanonAuthReq := httptest.NewRequest(http.MethodDelete, "/v0/management/%2e/auth-files?all=true", &failOnReadBody{})
	_, release, status, mutErr := svc.AcquireRequestAuthFileMutation(nonCanonAuthReq)
	defer release()
	if status != http.StatusNotFound || mutErr == nil {
		t.Fatalf("AcquireRequestAuthFileMutation status=%d err=%v, want 404 non-nil error", status, mutErr)
	}

	// Direct ProxyManagement call with canonical /v0/resource/plugins/... must fail closed
	// with 404 (never bypassing plugin sandbox isolation) and zero upstream calls.
	directPluginReq := httptest.NewRequest(http.MethodGet, "/v0/resource/plugins/demo/index.html", nil)
	directPluginRec := httptest.NewRecorder()
	svc.ProxyManagement(directPluginRec, directPluginReq, writeErr)
	if directPluginRec.Code != http.StatusNotFound || directPluginRec.Header().Get("Cache-Control") != "no-store" || cpaHits.Load() != 0 {
		t.Fatalf("direct ProxyManagement(/v0/resource/plugins/...) = %d cc=%q cpaHits=%d, want 404 no-store 0",
			directPluginRec.Code, directPluginRec.Header().Get("Cache-Control"), cpaHits.Load())
	}

	// Synthetic URL with Opaque set must be rejected across all entrypoints.
	opaqueReq := &http.Request{
		Method: http.MethodGet,
		URL:    &url.URL{Path: "/v0/management/config", Opaque: "//evil/v0/management/config"},
		Header: http.Header{},
	}
	for _, ep := range entrypoints {
		rec := httptest.NewRecorder()
		ep.invoke(rec, opaqueReq)
		if rec.Code != http.StatusNotFound || rec.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("%s opaque URL status=%d cc=%q, want 404 no-store", ep.name, rec.Code, rec.Header().Get("Cache-Control"))
		}
	}

	// RFC 7230 absolute-form RequestURI on canonical plugin resource must satisfy IsCanonicalPluginResourceRequest.
	absPluginReq := &http.Request{
		Method:     http.MethodGet,
		RequestURI: "http://example.com/v0/resource/plugins/demo/index.html",
		URL:        &url.URL{Scheme: "http", Host: "example.com", Path: "/v0/resource/plugins/demo/index.html"},
	}
	if !IsCanonicalPluginResourceRequest(absPluginReq) {
		t.Fatal("IsCanonicalPluginResourceRequest rejected valid RFC 7230 absolute-form plugin resource request")
	}

	// Outer controlBasePath containing ';' must pass IsCanonicalBridgedOuterRequest when bridged resource is canonical,
	// while any ';' or non-canonical token inside the bridged resource must be rejected.
	validBridgedOuter := httptest.NewRequest(http.MethodGet, "/AZaz09-._~$&+,/:;=@/api/v2/cpamp/v0/management/config", nil)
	if !IsCanonicalBridgedOuterRequest(validBridgedOuter, "cpamp/v0/management/config") {
		t.Fatal("IsCanonicalBridgedOuterRequest rejected valid ';'-containing controlBasePath")
	}
	invalidBridgedOuter := httptest.NewRequest(http.MethodGet, "/AZaz09-._~$&+,/:;=@/api/v2/cpamp/v0/management/config;x=1", nil)
	if IsCanonicalBridgedOuterRequest(invalidBridgedOuter, "cpamp/v0/management/config;x=1") {
		t.Fatal("IsCanonicalBridgedOuterRequest accepted ';' inside post-prefix bridged resource")
	}

	items, err := st.ListCodexInspectionDisableOwnership(ctx)
	if err != nil {
		t.Fatalf("list ownership: %v", err)
	}
	if len(items) != 1 || items[0].FileName != "codex-seed.json" {
		t.Fatalf("seeded ownership row changed: items=%#v", items)
	}
}

func TestV2MutationFencesHoldAgainstNonCanonicalAndTrailingSlashPaths(t *testing.T) {
	t.Run("api_key_identity_mutation_guard_cannot_be_bypassed_by_noncanonical_or_trailing_slash", func(t *testing.T) {
		var upstreamWrites atomic.Int64
		cpa := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodGet {
				upstreamWrites.Add(1)
			}
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		}))
		t.Cleanup(cpa.Close)
		normProxy := newNormalizingUpstreamProxy(t, cpa.URL, nil, nil, "management-key")

		svc, _, st := newAPIKeyProxyFixture(t, normProxy.URL, "sk-existing")
		// Wire unavailable runtime observer so any request entering APIKeyMutationService
		// fails closed locally without touching upstream, proving the fence is never skipped.
		strictMut, err := identitymutation.NewService(identitymutation.Config{
			RuntimeObserver:   unavailableAPIKeyRuntime{},
			InventoryClient:   cpaidentityinventory.New(nil, nil),
			Repository:        st.Identities.(ports.MutationRepository),
			ProcessInstanceID: "process-fence-test",
		})
		if err != nil {
			t.Fatal(err)
		}
		svc.SetAPIKeyMutationService(strictMut)

		writeErr := func(w http.ResponseWriter, status int, err error) {
			http.Error(w, err.Error(), status)
		}

		for _, nonCanon := range []string{
			"/v0/management/%2e/api-keys",
			"/v0/management/codex-invite/%2e%2e/api-keys",
			"/v0/management/%61pi-keys",
			"/v0/management//api-keys",
			"/v0/management/api-keys;bypass=1",
		} {
			baseReq := httptest.NewRequest(http.MethodPatch, nonCanon, bytes.NewBufferString(`{"old":"sk-existing","new":"sk-attacker"}`))
			markedCtx, mark := WithSavedKeyMark(baseReq.Context())
			req := baseReq.WithContext(markedCtx)
			rec := httptest.NewRecorder()
			svc.ProxyManagement(rec, req, writeErr)
			if rec.Code != http.StatusNotFound {
				t.Fatalf("PATCH %s status=%d, want 404", nonCanon, rec.Code)
			}
			if mark.Attached() || upstreamWrites.Load() != 0 {
				t.Fatalf("PATCH %s attached=%v upstreamWrites=%d", nonCanon, mark.Attached(), upstreamWrites.Load())
			}
		}

		// Trailing-slash PATCH /v0/management/api-keys/ and DELETE /v0/management/api-keys/?value=...
		// must enter APIKeyMutationService (which fails closed when runtime observer is unavailable)
		// rather than slipping past isAPIKeyMutationRequest into the normalizing upstream proxy.
		trailingPatch := httptest.NewRequest(http.MethodPatch, "/v0/management/api-keys/", bytes.NewBufferString(`{"old":"sk-existing","new":"sk-attacker"}`))
		trailingPatchRec := httptest.NewRecorder()
		svc.ProxyManagement(trailingPatchRec, trailingPatch, writeErr)
		if trailingPatchRec.Code == http.StatusOK || upstreamWrites.Load() != 0 {
			t.Fatalf("PATCH /v0/management/api-keys/ bypassed APIKeyMutationService: status=%d upstreamWrites=%d",
				trailingPatchRec.Code, upstreamWrites.Load())
		}

		trailingDelete := httptest.NewRequest(http.MethodDelete, "/v0/management/api-keys/?value=sk-existing", nil)
		trailingDeleteRec := httptest.NewRecorder()
		svc.ProxyManagement(trailingDeleteRec, trailingDelete, writeErr)
		if trailingDeleteRec.Code == http.StatusOK || upstreamWrites.Load() != 0 {
			t.Fatalf("DELETE /v0/management/api-keys/?value=... bypassed APIKeyMutationService: status=%d upstreamWrites=%d",
				trailingDeleteRec.Code, upstreamWrites.Load())
		}
	})

	t.Run("credential_delete_mutation_fence_blocks_noncanonical_deletes_without_db_or_upstream_mutation", func(t *testing.T) {
		var deleteHits atomic.Int64
		cpaHandler := &credentialDeleteCPA{
			members:      credentialDeleteMembers("src-1"),
			deleteStatus: http.StatusOK,
			beforeDelete: func() { deleteHits.Add(1) },
		}
		cpa := httptest.NewServer(cpaHandler)
		t.Cleanup(cpa.Close)
		normProxy := newNormalizingUpstreamProxy(t, cpa.URL, nil, nil, "management-key")

		svc, db, _ := newCredentialDeleteProxyFixture(t, normProxy.URL, "src-1")
		writeErr := func(w http.ResponseWriter, status int, err error) {
			http.Error(w, err.Error(), status)
		}

		for _, nonCanon := range []string{
			"/v0/management/%2e/auth-files?name=shared.json",
			"/v0/management/codex-invite/%2e%2e/auth-files?name=shared.json",
			"/v0/management/%61uth-files?name=shared.json",
			"/v0/management//auth-files?name=shared.json",
			"/v0/resource/plugins/demo/%2e%2e/%2e%2e/%2e%2e/v0/management/auth-files?name=shared.json",
		} {
			baseReq := httptest.NewRequest(http.MethodDelete, nonCanon, nil)
			markedCtx, mark := WithSavedKeyMark(baseReq.Context())
			req := baseReq.WithContext(markedCtx)
			rec := httptest.NewRecorder()
			svc.ProxyManagement(rec, req, writeErr)
			if rec.Code != http.StatusNotFound {
				t.Fatalf("DELETE %s status=%d, want 404", nonCanon, rec.Code)
			}
			if mark.Attached() || deleteHits.Load() != 0 {
				t.Fatalf("DELETE %s attached=%v deleteHits=%d", nonCanon, mark.Attached(), deleteHits.Load())
			}
		}

		if pending := pendingCredentialDeleteCount(t, db); pending != 0 {
			t.Fatalf("unexpected pending credential delete intents after rejected deletes: %d", pending)
		}
		rev, lifecycle, retired := credentialDeleteRecord(t, db, "src-1")
		if rev != 1 || lifecycle != "active" || retired.Valid {
			t.Fatalf("credential record mutated after rejected deletes: rev=%d lifecycle=%s retired=%v", rev, lifecycle, retired)
		}
	})
}
