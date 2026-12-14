package main

import (
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"github.com/seakee/cpa-manager-plus/apps/manager-server/internal/config"
	"github.com/seakee/cpa-manager-plus/apps/manager-server/internal/domain/bootstrap"
	"github.com/seakee/cpa-manager-plus/apps/manager-server/internal/model"
	"github.com/seakee/cpa-manager-plus/apps/manager-server/internal/repository/freshstore"
	"github.com/seakee/cpa-manager-plus/apps/manager-server/internal/service/cpa"
	"github.com/seakee/cpa-manager-plus/apps/manager-server/internal/service/fresh"
	"github.com/seakee/cpa-manager-plus/apps/manager-server/internal/service/freshkeyapply"
	"github.com/seakee/cpa-manager-plus/apps/manager-server/internal/service/legacypreflight"
)

func TestFreshExternalLegacyGateRejectsNonCanonicalServiceAndWritePathsBeforeClassification(t *testing.T) {
	upstream := newGateUpstream(t, externalAuthorityManagement)
	app := newExternalApp(t, upstream.server.URL, externalAuthorityManagement)

	// Even if the credential gate is held or the Fresh store is broken, non-canonical
	// legacy proxy/service/write targets must fail closed immediately with 404 (no-store)
	// before externalLegacyDecision loads the store, acquires the gate, probes CPA,
	// or classifies replaced writes as 409.
	origStore := app.store
	app.store = failingStore{Store: origStore}
	t.Cleanup(func() { app.store = origStore })

	cases := []struct {
		method string
		target string
	}{
		{http.MethodPost, "/v0/management/codex-inspection/%72un"},
		{http.MethodPost, "/v0/management/model-prices/%73ync"},
		{http.MethodPut, "/v0/management/%61pi-keys"},
		{http.MethodPut, "/v0/management/%63onfig.yaml"},
		{http.MethodGet, "/v0/resource/plugins/demo/%2e%2e/index.html"},
	}

	for _, tc := range cases {
		rec := gateRequest(t, app, tc.method, tc.target, gateAdmin)
		if rec.Code != http.StatusNotFound {
			t.Fatalf("%s %s status=%d body=%q, want 404", tc.method, tc.target, rec.Code, rec.Body.String())
		}
		if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
			t.Fatalf("%s %s Cache-Control=%q, want no-store", tc.method, tc.target, cc)
		}
	}
	if upstream.requests.Load() != 0 {
		t.Fatalf("upstream received %d requests on rejected non-canonical paths", upstream.requests.Load())
	}
}

func TestFreshApplicationSemicolonControlBasePathBridgesCanonicalAndRejectsSemicolonSubpath(t *testing.T) {
	var apiKeyHits atomic.Int32
	upstream := newGateUpstream(t, externalAuthorityManagement)
	upstream.handle.Store(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/v0/management/api-keys") {
			apiKeyHits.Add(1)
		}
		if r.Header.Get("Authorization") != "Bearer "+externalAuthorityManagement {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{}`))
	})
	const semicolonPrefix = "/AZaz09-._~$&+,/:;=@"
	paths := legacypreflight.DefaultPaths(filepath.Join(t.TempDir(), "manager.sqlite"))
	paths.Config = filepath.Join(filepath.Dir(paths.Database), "config.json")
	opened, err := fresh.Open(t.Context(), paths, fresh.OpenOptions{Initialize: true, AdminKey: strategyTestAdmin})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = opened.Close() })
	app := newFreshApplication(opened, config.Config{}, nil)
	baseURL, err := cpa.NormalizeV8BaseURL(upstream.server.URL)
	if err != nil {
		t.Fatal(err)
	}
	protected, err := app.protector.ProtectString(externalAuthorityManagement)
	if err != nil {
		t.Fatal(err)
	}
	op := opened.Record.Operation
	if _, err := app.store.Update(t.Context(), op.Identity, op.Revision, func(r *freshstore.Record) error {
		r.Operation.Routing.OperationID = op.Identity.OperationID
		r.Operation.Routing.Revision = 1
		r.Operation.Routing.Target = semicolonPrefix
		r.Operation.Routing.Stage = bootstrap.PrefixCommitted
		r.Operation.Routing.Committed = true
		r.Operation.Strategy = bootstrap.FreshStrategyCheckpoint{
			Strategy:         bootstrap.ConnectExternal,
			Stage:            "committed",
			TargetIdentity:   freshkeyapply.ExternalIdentity(baseURL),
			TargetGeneration: 1,
		}
		r.Operation.ProductComplete = true
		r.Connection = &model.ManagerCPAConnectionConfig{CPABaseURL: baseURL, ManagementKey: protected}
		return nil
	}); err != nil {
		t.Fatalf("commit semicolon prefix: %v", err)
	}
	app.externalSource = externalInstallSource(app.store, app.protector)
	app.keyApply = freshkeyapply.NewExternal(app.keyRepo, app.keys, app.externalSource)

	// 1. Non-canonical ';' inside the post-prefix bridged subpath fails closed (404 no-store) with 0 api-keys upstream calls.
	badReq := httptest.NewRequest(http.MethodGet, semicolonPrefix+"/api/v2/cpamp/v0/management/api-keys;x=1", nil)
	badReq.Header.Set("Authorization", gateAdmin)
	badRes := httptest.NewRecorder()
	app.ServeHTTP(badRes, badReq)
	if badRes.Code != http.StatusNotFound || badRes.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("non-canonical ';' in bridged subpath = %d cc=%q, want 404 no-store",
			badRes.Code, badRes.Header().Get("Cache-Control"))
	}
	if apiKeyHits.Load() != 0 {
		t.Fatalf("non-canonical ';' bridged subpath reached upstream api-keys: %d", apiKeyHits.Load())
	}

	// 2. Direct non-canonical /v0/resource/plugins/... request to freshApplication returns 404 with Cache-Control: no-store.
	nonCanonPluginReq := httptest.NewRequest(http.MethodGet, "/v0/resource/plugins/demo/%2e%2e/index.html", nil)
	nonCanonPluginRes := httptest.NewRecorder()
	app.ServeHTTP(nonCanonPluginRes, nonCanonPluginReq)
	if nonCanonPluginRes.Code != http.StatusNotFound || nonCanonPluginRes.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("non-canonical plugin resource via freshApplication = %d cc=%q, want 404 no-store",
			nonCanonPluginRes.Code, nonCanonPluginRes.Header().Get("Cache-Control"))
	}

	// 3. Valid ';'-containing controlBasePath with canonical bridged subpath succeeds (200) and reaches upstream once.
	okReq := httptest.NewRequest(http.MethodGet, semicolonPrefix+"/api/v2/cpamp/v0/management/api-keys", nil)
	okReq.Header.Set("Authorization", gateAdmin)
	okRes := httptest.NewRecorder()
	app.ServeHTTP(okRes, okReq)
	if okRes.Code != http.StatusOK || apiKeyHits.Load() != 1 {
		t.Fatalf("canonical bridged read under ';' controlBasePath = %d hits=%d body=%s, want 200 hits=1",
			okRes.Code, apiKeyHits.Load(), okRes.Body.String())
	}
}
