package proxy

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"mime/multipart"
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
	t.Run("api_key_identity_mutation_guard_rejects_noncanonical_and_trailing_slash_without_intents", func(t *testing.T) {
		var upstreamWrites atomic.Int64
		cpa := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodGet {
				upstreamWrites.Add(1)
			}
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		}))
		t.Cleanup(cpa.Close)
		normProxy := newNormalizingUpstreamProxy(t, cpa.URL, nil, nil, "management-key")

		svc, db, st := newAPIKeyProxyFixture(t, normProxy.URL, "sk-existing")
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

		for _, target := range []string{
			"/v0/management/%2e/api-keys",
			"/v0/management/codex-invite/%2e%2e/api-keys",
			"/v0/management/%61pi-keys",
			"/v0/management//api-keys",
			"/v0/management/api-keys;param=1",
			"/v0/management/api-keys/",
		} {
			baseReq := httptest.NewRequest(http.MethodPatch, target, bytes.NewBufferString(`{"old":"sk-existing","new":"sk-next"}`))
			markedCtx, mark := WithSavedKeyMark(baseReq.Context())
			req := baseReq.WithContext(markedCtx)
			rec := httptest.NewRecorder()
			svc.ProxyManagement(rec, req, writeErr)
			if rec.Code != http.StatusNotFound {
				t.Fatalf("PATCH %s status=%d, want 404", target, rec.Code)
			}
			if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
				t.Fatalf("PATCH %s Cache-Control=%q, want no-store", target, cc)
			}
			if mark.Attached() || upstreamWrites.Load() != 0 {
				t.Fatalf("PATCH %s attached=%v upstreamWrites=%d", target, mark.Attached(), upstreamWrites.Load())
			}
		}

		trailingDelete := httptest.NewRequest(http.MethodDelete, "/v0/management/api-keys/?value=sk-existing", nil)
		markedCtx, mark := WithSavedKeyMark(trailingDelete.Context())
		trailingDeleteRec := httptest.NewRecorder()
		svc.ProxyManagement(trailingDeleteRec, trailingDelete.WithContext(markedCtx), writeErr)
		if trailingDeleteRec.Code != http.StatusNotFound || trailingDeleteRec.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("DELETE /v0/management/api-keys/?value=... status=%d cc=%q, want 404 no-store",
				trailingDeleteRec.Code, trailingDeleteRec.Header().Get("Cache-Control"))
		}
		if mark.Attached() || upstreamWrites.Load() != 0 {
			t.Fatalf("DELETE /v0/management/api-keys/ side effect: attached=%v upstreamWrites=%d", mark.Attached(), upstreamWrites.Load())
		}

		var intentCount int
		if err := db.QueryRow(`select count(*) from gateway_api_key_mutation_intents`).Scan(&intentCount); err != nil {
			t.Fatalf("count api-key intents: %v", err)
		}
		if intentCount != 0 {
			t.Fatalf("unexpected api-key mutation intents: %d", intentCount)
		}
	})

	t.Run("credential_delete_mutation_fence_blocks_noncanonical_and_trailing_slash_deletes_without_db_or_upstream_mutation", func(t *testing.T) {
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

		for _, target := range []string{
			"/v0/management/%2e/auth-files?name=shared.json",
			"/v0/management/codex-invite/%2e%2e/auth-files?name=shared.json",
			"/v0/management/%61uth-files?name=shared.json",
			"/v0/management//auth-files?name=shared.json",
			"/v0/resource/plugins/demo/%2e%2e/%2e%2e/%2e%2e/v0/management/auth-files?name=shared.json",
			"/v0/management/auth-files/?name=shared.json",
			"/v0/management/auth-files/status/",
			"/v0/management/auth-files/fields/",
			"/v0/management/auth-files/download/?name=shared.json",
			"/v0/management/auth-files/models/?name=shared.json",
			"/v0/management/auth-files/refresh/",
		} {
			baseReq := httptest.NewRequest(http.MethodDelete, target, nil)
			markedCtx, mark := WithSavedKeyMark(baseReq.Context())
			req := baseReq.WithContext(markedCtx)
			rec := httptest.NewRecorder()
			svc.ProxyManagement(rec, req, writeErr)
			if rec.Code != http.StatusNotFound {
				t.Fatalf("DELETE %s status=%d, want 404", target, rec.Code)
			}
			if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
				t.Fatalf("DELETE %s Cache-Control=%q, want no-store", target, cc)
			}
			if mark.Attached() || deleteHits.Load() != 0 {
				t.Fatalf("DELETE %s attached=%v deleteHits=%d", target, mark.Attached(), deleteHits.Load())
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

	t.Run("trailing_slash_fenced_predicate_preserves_allowed_trailing_slash_routes", func(t *testing.T) {
		for _, fenced := range []string{
			"/v0/management/api-keys/",
			"/v0/management/auth-files/",
			"/v0/management/auth-files/status/",
			"/v0/management/auth-files/fields/",
			"/v0/management/auth-files/download/",
			"/v0/management/auth-files/models/",
			"/v0/management/auth-files/refresh/",
		} {
			req := httptest.NewRequest(http.MethodGet, fenced, nil)
			if IsCanonicalProxyRequest(req) {
				t.Fatalf("IsCanonicalProxyRequest(%q) = true, want false", fenced)
			}
			if !IsNonCanonicalProxyNamespaceRequest(req) {
				t.Fatalf("IsNonCanonicalProxyNamespaceRequest(%q) = false, want true", fenced)
			}
		}
		for _, allowed := range []string{
			"/v0/management/api-call/",
			"/v1/models/",
			"/models/",
		} {
			req := httptest.NewRequest(http.MethodGet, allowed, nil)
			if !IsCanonicalProxyRequest(req) {
				t.Fatalf("IsCanonicalProxyRequest(%q) = false, want true", allowed)
			}
			if IsNonCanonicalProxyNamespaceRequest(req) {
				t.Fatalf("IsNonCanonicalProxyNamespaceRequest(%q) = true, want false", allowed)
			}
		}
	})
}

func TestV2AuthFileMutationQueryArrayAndJSONArrayEnforceFences(t *testing.T) {
	writeErr := func(w http.ResponseWriter, status int, err error) {
		http.Error(w, err.Error(), status)
	}

	t.Run("pending_credential_delete_blocks_repeated_query_and_json_array_mutations", func(t *testing.T) {
		var upstreamHits atomic.Int64
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			upstreamHits.Add(1)
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		}))
		t.Cleanup(upstream.Close)

		svc, _, st := newCredentialDeleteProxyFixture(t, upstream.URL, "src-1")
		repo := st.Identities.(ports.CredentialDeleteRepository)
		if _, err := repo.PrepareCredentialDelete(context.Background(), ports.PrepareCredentialDeleteParams{
			RuntimeIdentity:           "runtime-1",
			ObservedRuntimeGeneration: 1,
			PhysicalName:              "shared.json",
			SourceAuthIDs:             []string{"src-1"},
			OwnerInstance:             "process-pending",
			NowMS:                     2000,
		}); err != nil {
			t.Fatalf("prepare pending delete: %v", err)
		}

		for _, tc := range []struct {
			name        string
			method      string
			target      string
			contentType string
			body        string
		}{
			{"delete_repeated_empty_then_name", http.MethodDelete, "/v0/management/auth-files?name=&name=shared.json", "", ""},
			{"delete_json_array_body", http.MethodDelete, "/v0/management/auth-files", "application/json", `["shared.json"]`},
			{"delete_all_one", http.MethodDelete, "/v0/management/auth-files?all=1", "", ""},
			{"delete_all_star", http.MethodDelete, "/v0/management/auth-files?all=*", "", ""},
			{"post_single_name_raw_upload", http.MethodPost, "/v0/management/auth-files?name=shared.json", "application/json", `{}`},
		} {
			t.Run(tc.name, func(t *testing.T) {
				req := httptest.NewRequest(tc.method, tc.target, strings.NewReader(tc.body))
				if tc.contentType != "" {
					req.Header.Set("Content-Type", tc.contentType)
				}
				rec := httptest.NewRecorder()
				svc.ProxyManagement(rec, req, writeErr)
				if rec.Code != http.StatusConflict {
					t.Fatalf("status=%d body=%q, want 409", rec.Code, rec.Body.String())
				}
				if upstreamHits.Load() != 0 {
					t.Fatalf("upstream received %d requests while pending delete conflicted", upstreamHits.Load())
				}
			})
		}
	})

	t.Run("embedded_mutation_fence_unavailable_fails_closed_for_query_array_and_json_array", func(t *testing.T) {
		var upstreamHits atomic.Int64
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			upstreamHits.Add(1)
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		}))
		t.Cleanup(upstream.Close)

		st, err := store.Open(filepath.Join(t.TempDir(), "fence-unavailable.sqlite"))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = st.Close() })
		if err := st.SaveSetup(context.Background(), store.Setup{
			CPAUpstreamURL: upstream.URL,
			ManagementKey:  "management-key",
		}); err != nil {
			t.Fatal(err)
		}
		svc := New(managerconfig.New(config.Config{}, st, nil), st)
		svc.SetEmbeddedMutationsEnabled(func(context.Context) (bool, error) { return true, nil })

		for _, tc := range []struct {
			name   string
			method string
			target string
			body   string
		}{
			{"delete_query_array", http.MethodDelete, "/v0/management/auth-files?name=&name=shared.json", ""},
			{"delete_json_array", http.MethodDelete, "/v0/management/auth-files", `["shared.json"]`},
			{"delete_all_one", http.MethodDelete, "/v0/management/auth-files?all=1", ""},
			{"delete_all_star", http.MethodDelete, "/v0/management/auth-files?all=*", ""},
			{"post_single_name_raw_upload", http.MethodPost, "/v0/management/auth-files?name=shared.json", `{}`},
		} {
			t.Run(tc.name, func(t *testing.T) {
				req := httptest.NewRequest(tc.method, tc.target, strings.NewReader(tc.body))
				rec := httptest.NewRecorder()
				svc.ProxyManagement(rec, req, writeErr)
				if rec.Code != http.StatusServiceUnavailable {
					t.Fatalf("status=%d body=%q, want 503", rec.Code, rec.Body.String())
				}
				if upstreamHits.Load() != 0 {
					t.Fatalf("upstream received %d requests when embedded fence unavailable", upstreamHits.Load())
				}
			})
		}
	})

	t.Run("query_array_and_json_array_deletes_revoke_inspection_ownership_and_preserve_body", func(t *testing.T) {
		for _, tc := range []struct {
			name     string
			target   string
			body     string
			wantBody string
		}{
			{"query_array", "/v0/management/auth-files?name=&name=shared.json", "", ""},
			{"json_array", "/v0/management/auth-files", `["shared.json"]`, `["shared.json"]`},
		} {
			t.Run(tc.name, func(t *testing.T) {
				var seenBody string
				upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					raw, _ := io.ReadAll(r.Body)
					seenBody = string(raw)
					w.Header().Set("Content-Type", "application/json")
					_, _ = w.Write([]byte(`{"status":"ok"}`))
				}))
				t.Cleanup(upstream.Close)

				st, err := store.Open(filepath.Join(t.TempDir(), "revoke-ownership.sqlite"))
				if err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { _ = st.Close() })
				ctx := context.Background()
				if err := st.SaveSetup(ctx, store.Setup{
					CPAUpstreamURL: upstream.URL,
					ManagementKey:  "management-key",
				}); err != nil {
					t.Fatal(err)
				}
				if err := st.UpsertCodexInspectionDisableOwnership(ctx, store.CodexInspectionDisableOwnership{
					FileName:        "shared.json",
					Provider:        "codex",
					AuthIndex:       "auth-1",
					AccountID:       "acct-1",
					AccountSnapshot: "owner@example.com",
				}); err != nil {
					t.Fatal(err)
				}

				svc := New(managerconfig.New(config.Config{}, st, nil), st)
				req := httptest.NewRequest(http.MethodDelete, tc.target, strings.NewReader(tc.body))
				req.Header.Set("Content-Type", "application/json")
				rec := httptest.NewRecorder()
				svc.ProxyManagement(rec, req, writeErr)
				if rec.Code != http.StatusOK {
					t.Fatalf("status=%d body=%q, want 200", rec.Code, rec.Body.String())
				}
				if seenBody != tc.wantBody {
					t.Fatalf("upstream body=%q, want %q", seenBody, tc.wantBody)
				}
				owners, err := st.ListCodexInspectionDisableOwnership(ctx)
				if err != nil {
					t.Fatal(err)
				}
				if len(owners) != 0 {
					t.Fatalf("expected shared.json ownership to be revoked, remaining=%#v", owners)
				}
			})
		}
	})

	t.Run("malformed_json_and_ambiguous_delete_inputs_return_400_without_upstream_calls", func(t *testing.T) {
		var upstreamHits atomic.Int64
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			upstreamHits.Add(1)
			w.WriteHeader(http.StatusOK)
		}))
		t.Cleanup(upstream.Close)

		st, err := store.Open(filepath.Join(t.TempDir(), "bad-requests.sqlite"))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = st.Close() })
		if err := st.SaveSetup(context.Background(), store.Setup{
			CPAUpstreamURL: upstream.URL,
			ManagementKey:  "management-key",
		}); err != nil {
			t.Fatal(err)
		}
		svc := New(managerconfig.New(config.Config{}, st, nil), st)

		badRequests := []struct {
			name    string
			build   func() *http.Request
		}{
			{
				name: "delete_malformed_json",
				build: func() *http.Request {
					return httptest.NewRequest(http.MethodDelete, "/v0/management/auth-files", strings.NewReader(`{invalid`))
				},
			},
			{
				name: "delete_non_string_json_array",
				build: func() *http.Request {
					return httptest.NewRequest(http.MethodDelete, "/v0/management/auth-files", strings.NewReader(`[123]`))
				},
			},
			{
				name: "delete_trailing_json_token",
				build: func() *http.Request {
					return httptest.NewRequest(http.MethodDelete, "/v0/management/auth-files", strings.NewReader(`["shared.json"] {"extra":1}`))
				},
			},
			{
				name: "delete_json_null_body",
				build: func() *http.Request {
					return httptest.NewRequest(http.MethodDelete, "/v0/management/auth-files", strings.NewReader(`null`))
				},
			},
			{
				name: "patch_status_json_array",
				build: func() *http.Request {
					return httptest.NewRequest(http.MethodPatch, "/v0/management/auth-files/status", strings.NewReader(`["shared.json"]`))
				},
			},
			{
				name: "patch_status_trailing_json_object",
				build: func() *http.Request {
					return httptest.NewRequest(http.MethodPatch, "/v0/management/auth-files/status", strings.NewReader(`{"name":"a.json"}{"name":"b.json"}`))
				},
			},
			{
				name: "delete_invalid_query_escape",
				build: func() *http.Request {
					return httptest.NewRequest(http.MethodDelete, "/v0/management/auth-files?name=%ZZ", nil)
				},
			},
			{
				name: "post_invalid_query_escape",
				build: func() *http.Request {
					return httptest.NewRequest(http.MethodPost, "/v0/management/auth-files?name=%ZZ", strings.NewReader(`{}`))
				},
			},
			{
				name: "delete_physical_header_with_multiple_query_names",
				build: func() *http.Request {
					req := httptest.NewRequest(http.MethodDelete, "/v0/management/auth-files?name=first.json&name=second.json", nil)
					req.Header.Set(authFilePhysicalNameHeader, "first.json")
					return req
				},
			},
			{
				name: "delete_multiple_physical_name_headers",
				build: func() *http.Request {
					req := httptest.NewRequest(http.MethodDelete, "/v0/management/auth-files?name=first.json", nil)
					req.Header.Add(authFilePhysicalNameHeader, "first.json")
					req.Header.Add(authFilePhysicalNameHeader, "second.json")
					return req
				},
			},
			{
				name: "delete_physical_header_without_query_with_json_body",
				build: func() *http.Request {
					req := httptest.NewRequest(http.MethodDelete, "/v0/management/auth-files", strings.NewReader(`["shared.json"]`))
					req.Header.Set(authFilePhysicalNameHeader, "decoy.json")
					return req
				},
			},
			{
				name: "delete_verified_identities_with_non_empty_body",
				build: func() *http.Request {
					req := credentialDeleteRequest(t, "src-1")
					req.Body = io.NopCloser(strings.NewReader(`["other.json"]`))
					return req
				},
			},
			{
				name: "delete_repeated_all_empty_then_true",
				build: func() *http.Request {
					return httptest.NewRequest(http.MethodDelete, "/v0/management/auth-files?all=&all=true", nil)
				},
			},
			{
				name: "delete_repeated_all_zero_then_one",
				build: func() *http.Request {
					return httptest.NewRequest(http.MethodDelete, "/v0/management/auth-files?all=0&all=1", nil)
				},
			},
			{
				name: "delete_uppercase_all_true",
				build: func() *http.Request {
					return httptest.NewRequest(http.MethodDelete, "/v0/management/auth-files?all=TRUE", nil)
				},
			},
			{
				name: "delete_padded_all_true",
				build: func() *http.Request {
					return httptest.NewRequest(http.MethodDelete, "/v0/management/auth-files?all=%20true", nil)
				},
			},
			{
				name: "delete_physical_header_without_query_selector",
				build: func() *http.Request {
					req := httptest.NewRequest(http.MethodDelete, "/v0/management/auth-files", nil)
					req.Header.Set(authFilePhysicalNameHeader, "decoy.json")
					return req
				},
			},
			{
				name: "delete_unverified_physical_header_with_non_empty_body",
				build: func() *http.Request {
					req := httptest.NewRequest(http.MethodDelete, "/v0/management/auth-files?name=shared.json", strings.NewReader(`["other.json"]`))
					req.Header.Set(authFilePhysicalNameHeader, "shared.json")
					return req
				},
			},
			{
				name: "post_repeated_empty_then_name",
				build: func() *http.Request {
					req := httptest.NewRequest(http.MethodPost, "/v0/management/auth-files?name=&name=shared.json", strings.NewReader(`{}`))
					req.Header.Set("Content-Type", "application/json")
					return req
				},
			},
			{
				name: "post_unsafe_name_path_separator",
				build: func() *http.Request {
					req := httptest.NewRequest(http.MethodPost, "/v0/management/auth-files?name=../shared.json", strings.NewReader(`{}`))
					req.Header.Set("Content-Type", "application/json")
					return req
				},
			},
			{
				name: "post_unsafe_name_backslash",
				build: func() *http.Request {
					req := httptest.NewRequest(http.MethodPost, "/v0/management/auth-files?name=dir%5cshared.json", strings.NewReader(`{}`))
					req.Header.Set("Content-Type", "application/json")
					return req
				},
			},
			{
				name: "post_unsafe_name_dotdot",
				build: func() *http.Request {
					req := httptest.NewRequest(http.MethodPost, "/v0/management/auth-files?name=..", strings.NewReader(`{}`))
					req.Header.Set("Content-Type", "application/json")
					return req
				},
			},
			{
				name: "post_mixed_case_multipart_content_type_with_query_name",
				build: func() *http.Request {
					req := httptest.NewRequest(http.MethodPost, "/v0/management/auth-files?name=shared.json", strings.NewReader(`{}`))
					req.Header.Set("Content-Type", "Multipart/Form-Data; boundary=x")
					return req
				},
			},
			{
				name: "post_leading_space_multipart_content_type_with_query_name",
				build: func() *http.Request {
					req := httptest.NewRequest(http.MethodPost, "/v0/management/auth-files?name=shared.json", strings.NewReader(`{}`))
					req.Header.Set("Content-Type", " multipart/form-data; boundary=x")
					return req
				},
			},
			{
				name: "post_json_content_type_with_boundary_param",
				build: func() *http.Request {
					req := httptest.NewRequest(http.MethodPost, "/v0/management/auth-files?name=shared.json", strings.NewReader(`{}`))
					req.Header.Set("Content-Type", "application/json; boundary=x")
					return req
				},
			},
			{
				name: "post_duplicate_content_type_headers",
				build: func() *http.Request {
					req := httptest.NewRequest(http.MethodPost, "/v0/management/auth-files?name=shared.json", strings.NewReader(`{}`))
					req.Header.Add("Content-Type", "application/json")
					req.Header.Add("Content-Type", "multipart/form-data; boundary=x")
					return req
				},
			},
			{
				name: "post_multipart_zero_files_with_query_name",
				build: func() *http.Request {
					var body bytes.Buffer
					writer := multipart.NewWriter(&body)
					if err := writer.WriteField("note", "no-file-part"); err != nil {
						t.Fatalf("write multipart field: %v", err)
					}
					if err := writer.Close(); err != nil {
						t.Fatalf("close multipart writer: %v", err)
					}
					req := httptest.NewRequest(http.MethodPost, "/v0/management/auth-files?name=shared.json", bytes.NewReader(body.Bytes()))
					req.Header.Set("Content-Type", writer.FormDataContentType())
					return req
				},
			},
		}

		for _, tc := range badRequests {
			t.Run(tc.name, func(t *testing.T) {
				rec := httptest.NewRecorder()
				svc.ProxyManagement(rec, tc.build(), writeErr)
				if rec.Code != http.StatusBadRequest {
					t.Fatalf("status=%d body=%q, want 400", rec.Code, rec.Body.String())
				}
				if upstreamHits.Load() != 0 {
					t.Fatalf("upstream received %d requests for invalid input", upstreamHits.Load())
				}
			})
		}
	})

	t.Run("unverified_physical_name_header_uses_global_lock_and_verifies_cpa_inventory", func(t *testing.T) {
		t.Run("pending_credential_delete_blocks_mismatched_physical_header", func(t *testing.T) {
			var upstreamHits atomic.Int64
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				upstreamHits.Add(1)
				w.WriteHeader(http.StatusOK)
			}))
			t.Cleanup(upstream.Close)

			svc, _, st := newCredentialDeleteProxyFixture(t, upstream.URL, "src-1")
			repo := st.Identities.(ports.CredentialDeleteRepository)
			if _, err := repo.PrepareCredentialDelete(context.Background(), ports.PrepareCredentialDeleteParams{
				RuntimeIdentity:           "runtime-1",
				ObservedRuntimeGeneration: 1,
				PhysicalName:              "shared.json",
				SourceAuthIDs:             []string{"src-1"},
				OwnerInstance:             "process-pending",
				NowMS:                     2000,
			}); err != nil {
				t.Fatalf("prepare pending delete: %v", err)
			}

			req := httptest.NewRequest(http.MethodDelete, "/v0/management/auth-files?name=shared.json", nil)
			req.Header.Set(authFilePhysicalNameHeader, "decoy.json")
			mutation, err := inspectAuthFileOwnershipMutation(req)
			if err != nil {
				t.Fatalf("inspect mutation: %v", err)
			}
			if keys, all := authFileMutationLockTargets(mutation); !all || len(keys) != 0 {
				t.Fatalf("unverified physical header lock targets = %v all=%t, want global lock", keys, all)
			}

			rec := httptest.NewRecorder()
			svc.ProxyManagement(rec, req, writeErr)
			if rec.Code != http.StatusConflict {
				t.Fatalf("status=%d body=%q, want 409", rec.Code, rec.Body.String())
			}
			if upstreamHits.Load() != 0 {
				t.Fatalf("upstream received %d requests while pending delete conflicted", upstreamHits.Load())
			}
		})

		t.Run("mismatched_physical_header_rejected_against_cpa_inventory_preserving_ownership", func(t *testing.T) {
			var getHits atomic.Int64
			var deleteHits atomic.Int64
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/v0/management/auth-files" {
					http.NotFound(w, r)
					return
				}
				switch r.Method {
				case http.MethodGet:
					getHits.Add(1)
					_ = json.NewEncoder(w).Encode([]map[string]any{{
						"id":         "runtime-1",
						"name":       "shared.json",
						"auth_index": "auth-1",
						"provider":   "codex",
						"account_id": "acct-1",
					}})
				case http.MethodDelete:
					deleteHits.Add(1)
					w.WriteHeader(http.StatusOK)
				default:
					http.NotFound(w, r)
				}
			}))
			t.Cleanup(upstream.Close)

			svc, _, st := newCredentialDeleteProxyFixture(t, upstream.URL, "runtime-1")
			ctx := context.Background()
			if err := st.UpsertCodexInspectionDisableOwnership(ctx, store.CodexInspectionDisableOwnership{
				FileName:        "shared.json",
				Provider:        "codex",
				AuthIndex:       "auth-1",
				AccountID:       "acct-1",
				AccountSnapshot: "owner@example.com",
			}); err != nil {
				t.Fatalf("seed ownership: %v", err)
			}

			req := httptest.NewRequest(http.MethodDelete, "/v0/management/auth-files?name=shared.json", nil)
			req.Header.Set(authFilePhysicalNameHeader, "decoy.json")
			rec := httptest.NewRecorder()
			svc.ProxyManagement(rec, req, writeErr)
			if rec.Code != http.StatusConflict {
				t.Fatalf("status=%d body=%q, want 409", rec.Code, rec.Body.String())
			}
			if getHits.Load() == 0 {
				t.Fatal("expected CPA inventory GET before rejecting mismatched physical header")
			}
			if deleteHits.Load() != 0 {
				t.Fatalf("upstream received %d DELETE calls for mismatched physical header, want 0", deleteHits.Load())
			}
			owners, err := st.ListCodexInspectionDisableOwnership(ctx)
			if err != nil {
				t.Fatalf("list ownership: %v", err)
			}
			if len(owners) != 1 || owners[0].FileName != "shared.json" {
				t.Fatalf("expected shared.json ownership preserved, got %#v", owners)
			}
		})

		t.Run("matching_unverified_physical_header_for_runtime_selector_resolves_and_revokes_ownership", func(t *testing.T) {
			var getHits atomic.Int64
			var deleteHits atomic.Int64
			var seenDeleteQuery string
			var seenPhysicalHeader string
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/v0/management/auth-files" {
					http.NotFound(w, r)
					return
				}
				switch r.Method {
				case http.MethodGet:
					getHits.Add(1)
					_ = json.NewEncoder(w).Encode([]map[string]any{{
						"id":         "runtime-1",
						"name":       "shared.json",
						"auth_index": "auth-1",
						"provider":   "codex",
						"account_id": "acct-1",
					}})
				case http.MethodDelete:
					deleteHits.Add(1)
					seenDeleteQuery = r.URL.Query().Get("name")
					seenPhysicalHeader = r.Header.Get(authFilePhysicalNameHeader)
					w.Header().Set("Content-Type", "application/json")
					_, _ = w.Write([]byte(`{"status":"ok"}`))
				default:
					http.NotFound(w, r)
				}
			}))
			t.Cleanup(upstream.Close)

			svc, _, st := newCredentialDeleteProxyFixture(t, upstream.URL, "runtime-1")
			ctx := context.Background()
			if err := st.UpsertCodexInspectionDisableOwnership(ctx, store.CodexInspectionDisableOwnership{
				FileName:        "shared.json",
				Provider:        "codex",
				AuthIndex:       "auth-1",
				AccountID:       "acct-1",
				AccountSnapshot: "owner@example.com",
			}); err != nil {
				t.Fatalf("seed ownership: %v", err)
			}

			req := httptest.NewRequest(http.MethodDelete, "/v0/management/auth-files?name=runtime-1", nil)
			req.Header.Set(authFilePhysicalNameHeader, "shared.json")
			rec := httptest.NewRecorder()
			svc.ProxyManagement(rec, req, writeErr)
			if rec.Code != http.StatusOK {
				t.Fatalf("status=%d body=%q, want 200", rec.Code, rec.Body.String())
			}
			if getHits.Load() == 0 || deleteHits.Load() != 1 {
				t.Fatalf("upstream calls get=%d delete=%d, want >=1 get and 1 delete", getHits.Load(), deleteHits.Load())
			}
			if seenDeleteQuery != "runtime-1" || seenPhysicalHeader != "" {
				t.Fatalf("forwarded delete query=%q physicalHeader=%q, want runtime-1 and empty", seenDeleteQuery, seenPhysicalHeader)
			}
			owners, err := st.ListCodexInspectionDisableOwnership(ctx)
			if err != nil {
				t.Fatalf("list ownership: %v", err)
			}
			if len(owners) != 0 {
				t.Fatalf("expected shared.json ownership revoked, remaining=%#v", owners)
			}
		})
	})
}

func TestV2ReverseProxySanitizesHopByHopAndManagementKeyHeaders(t *testing.T) {
	const savedMgmtKey = "synth-v2-hop-saved-mgmt-key"
	type observedHeaders struct {
		authorization           string
		managementKey           string
		codexInviteOrigin       string
		codexInviteOriginValues []string
		connection              string
		proxyConnection         string
		hopCustom               string
		cookie                  string
		cookie2                 string
	}
	var lastObserved atomic.Value
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		lastObserved.Store(observedHeaders{
			authorization:           r.Header.Get("Authorization"),
			managementKey:           r.Header.Get("X-Management-Key"),
			codexInviteOrigin:       r.Header.Get(codexInviteOriginHeader),
			codexInviteOriginValues: append([]string(nil), r.Header.Values(codexInviteOriginHeader)...),
			connection:              r.Header.Get("Connection"),
			proxyConnection:         r.Header.Get("Proxy-Connection"),
			hopCustom:               r.Header.Get("X-Hop-Custom"),
			cookie:                  r.Header.Get("Cookie"),
			cookie2:                 r.Header.Get("Cookie2"),
		})
		if r.URL.Path != "/v1/models" && r.Header.Get("Authorization") != "Bearer "+savedMgmtKey {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	t.Cleanup(upstream.Close)

	st, err := store.Open(filepath.Join(t.TempDir(), "hop-by-hop.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	if err := st.SaveSetup(context.Background(), store.Setup{
		CPAUpstreamURL: upstream.URL,
		ManagementKey:  savedMgmtKey,
	}); err != nil {
		t.Fatal(err)
	}

	svc := New(managerconfig.New(config.Config{}, st, nil), st)
	writeErr := func(w http.ResponseWriter, status int, err error) {
		http.Error(w, err.Error(), status)
	}

	t.Run("management_preserves_saved_auth_and_strips_x_management_key", func(t *testing.T) {
		baseReq := httptest.NewRequest(http.MethodGet, "/v0/management/config", nil)
		baseReq.Header.Set("Connection", "Authorization, X-Codex-Invite-Origin, X-Hop-Custom")
		baseReq.Header.Set("Proxy-Connection", "keep-alive")
		baseReq.Header.Set("X-Management-Key", "spoofed")
		baseReq.Header.Set("X-Hop-Custom", "drop-me")
		markedCtx, mark := WithSavedKeyMark(baseReq.Context())
		rec := httptest.NewRecorder()
		svc.ProxyManagement(rec, baseReq.WithContext(markedCtx), writeErr)

		if rec.Code != http.StatusOK {
			t.Fatalf("status=%d body=%q, want 200 (saved Authorization must not be stripped)", rec.Code, rec.Body.String())
		}
		if !mark.Attached() {
			t.Fatal("expected SavedKeyMark to be attached")
		}
		got := lastObserved.Load().(observedHeaders)
		if got.authorization != "Bearer "+savedMgmtKey {
			t.Fatalf("upstream Authorization=%q, want %q", got.authorization, "Bearer "+savedMgmtKey)
		}
		if got.managementKey != "" || got.connection != "" || got.proxyConnection != "" || got.hopCustom != "" {
			t.Fatalf("unexpected leaked headers upstream: %#v", got)
		}
	})

	t.Run("plugin_management_preserves_saved_auth_and_rewritten_codex_invite_origin", func(t *testing.T) {
		baseReq := httptest.NewRequest(http.MethodPost, "/v0/management/codex-invite/invite", strings.NewReader(`{"refresh":true}`))
		baseReq.Header.Set("Content-Type", "application/json")
		baseReq.Header.Set("Connection", "Authorization, X-Codex-Invite-Origin, X-Hop-Custom")
		baseReq.Header.Set("X-Codex-Invite-Origin", "http://manager.local:18317")
		baseReq.Header.Set("X-Management-Key", "spoofed")
		baseReq.Header.Set("X-Hop-Custom", "drop-me")
		markedCtx, mark := WithSavedKeyMark(baseReq.Context())
		rec := httptest.NewRecorder()
		svc.ProxyPluginManagement(rec, baseReq.WithContext(markedCtx), writeErr)

		if rec.Code != http.StatusOK {
			t.Fatalf("status=%d body=%q, want 200", rec.Code, rec.Body.String())
		}
		if !mark.Attached() {
			t.Fatal("expected SavedKeyMark to be attached")
		}
		got := lastObserved.Load().(observedHeaders)
		if got.authorization != "Bearer "+savedMgmtKey {
			t.Fatalf("upstream Authorization=%q, want %q", got.authorization, "Bearer "+savedMgmtKey)
		}
		if got.codexInviteOrigin != upstream.URL {
			t.Fatalf("upstream %s=%q, want %q", codexInviteOriginHeader, got.codexInviteOrigin, upstream.URL)
		}
		if got.managementKey != "" || got.connection != "" || got.hopCustom != "" {
			t.Fatalf("unexpected leaked headers upstream: %#v", got)
		}
	})

	t.Run("plugin_management_rewrites_multivalue_codex_invite_origin_with_empty_first_entry", func(t *testing.T) {
		for _, tc := range []struct {
			name           string
			withConnection bool
		}{
			{"with_connection_nomination", true},
			{"without_connection_nomination", false},
		} {
			t.Run(tc.name, func(t *testing.T) {
				baseReq := httptest.NewRequest(http.MethodPost, "/v0/management/codex-invite/invite", strings.NewReader(`{"refresh":true}`))
				baseReq.Header.Set("Content-Type", "application/json")
				if tc.withConnection {
					baseReq.Header.Set("Connection", "X-Codex-Invite-Origin")
				}
				baseReq.Header.Add(codexInviteOriginHeader, "")
				baseReq.Header.Add(codexInviteOriginHeader, "https://caller.example")
				rec := httptest.NewRecorder()
				svc.ProxyPluginManagement(rec, baseReq, writeErr)

				if rec.Code != http.StatusOK {
					t.Fatalf("status=%d body=%q, want 200", rec.Code, rec.Body.String())
				}
				got := lastObserved.Load().(observedHeaders)
				if len(got.codexInviteOriginValues) != 1 || got.codexInviteOriginValues[0] != upstream.URL {
					t.Fatalf("upstream %s values=%#v, want [%q]", codexInviteOriginHeader, got.codexInviteOriginValues, upstream.URL)
				}
			})
		}
	})

	t.Run("plugin_management_drops_empty_only_codex_invite_origin_values", func(t *testing.T) {
		baseReq := httptest.NewRequest(http.MethodPost, "/v0/management/codex-invite/invite", strings.NewReader(`{"refresh":true}`))
		baseReq.Header.Set("Content-Type", "application/json")
		baseReq.Header.Add(codexInviteOriginHeader, "")
		baseReq.Header.Add(codexInviteOriginHeader, "   ")
		rec := httptest.NewRecorder()
		svc.ProxyPluginManagement(rec, baseReq, writeErr)

		if rec.Code != http.StatusOK {
			t.Fatalf("status=%d body=%q, want 200", rec.Code, rec.Body.String())
		}
		got := lastObserved.Load().(observedHeaders)
		if len(got.codexInviteOriginValues) != 0 {
			t.Fatalf("upstream %s values=%#v, want empty", codexInviteOriginHeader, got.codexInviteOriginValues)
		}
	})

	t.Run("model_list_strips_hop_by_hop_connection_and_cookie_headers", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/v1/models", nil)
		req.Header.Set("Connection", "X-Hop-Custom")
		req.Header.Set("Proxy-Connection", "keep-alive")
		req.Header.Set("X-Hop-Custom", "drop-me")
		req.Header.Set("Cookie", "session=drop-me")
		req.Header.Set("Cookie2", "$Version=1; session2=drop-me")
		rec := httptest.NewRecorder()
		svc.ProxyModelList(rec, req, writeErr, func(w http.ResponseWriter) {
			w.WriteHeader(http.StatusMethodNotAllowed)
		})
		if rec.Code != http.StatusOK {
			t.Fatalf("status=%d body=%q, want 200", rec.Code, rec.Body.String())
		}
		got := lastObserved.Load().(observedHeaders)
		if got.connection != "" || got.proxyConnection != "" || got.hopCustom != "" || got.cookie != "" || got.cookie2 != "" {
			t.Fatalf("unexpected leaked headers on /v1/models: %#v", got)
		}
	})
}

func TestV2PluginManagementPathRejectsCaseVariantBuiltinHeadsAndBridgedTraversal(t *testing.T) {
	for _, builtin := range []string{
		"/v0/management/API-KEYS",
		"/v0/management/OAUTH-CALLBACK",
		"/v0/management/CODEX-AUTH-URL",
		"/v0/management/Auth-Files/status",
		"/v0/management/Kimi-AI-Auth-URL/",
	} {
		if IsCPAPluginManagementPath(builtin) {
			t.Fatalf("IsCPAPluginManagementPath(%q) = true, want false", builtin)
		}
	}
	for _, plugin := range []string{
		"/v0/management/codex-invite/accounts",
		"/v0/management/custom-auth-url/action",
	} {
		if !IsCPAPluginManagementPath(plugin) {
			t.Fatalf("IsCPAPluginManagementPath(%q) = false, want true", plugin)
		}
	}

	for _, tc := range []struct {
		prefix string
		target string
	}{
		{"/admin", "/other/../admin/api/v2/cpamp/v0/management/api-keys"},
		{"/models;blue", "/other/../models;blue/api/v2/cpamp/v0/management/usage"},
	} {
		req := httptest.NewRequest(http.MethodGet, tc.target, nil)
		if !IsNonCanonicalBridgedControlRequest(req, tc.prefix) {
			t.Fatalf("IsNonCanonicalBridgedControlRequest(%q, %q) = false, want true", tc.target, tc.prefix)
		}
	}
}

func TestV2RawUploadStemAppendsJSONAndSanitizerPreservesUpgrade(t *testing.T) {
	rawReq := httptest.NewRequest(http.MethodPost, "/v0/management/auth-files?name=shared", strings.NewReader(`{"type":"codex"}`))
	rawReq.Header.Set("Content-Type", "application/json")
	rawMut, err := inspectAuthFileOwnershipMutation(rawReq)
	if err != nil {
		t.Fatalf("inspect raw stem upload: %v", err)
	}
	if len(rawMut.fileNames) != 1 || rawMut.fileNames[0] != "shared.json" {
		t.Fatalf("raw stem upload fileNames = %#v, want [\"shared.json\"]", rawMut.fileNames)
	}

	hdr := make(http.Header)
	hdr.Set("Connection", "Upgrade, Authorization")
	hdr.Set("Upgrade", "websocket")
	hdr.Set("Authorization", "Bearer caller")
	sanitizeUpstreamProxyHeaders(hdr, true)
	if hdr.Get("Connection") != "Upgrade" || hdr.Get("Upgrade") != "websocket" || hdr.Get("Authorization") != "" {
		t.Fatalf("sanitized upgrade headers = %#v, want Connection=Upgrade & Upgrade=websocket", hdr)
	}
}
